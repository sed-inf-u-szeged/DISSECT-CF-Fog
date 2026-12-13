package hu.u_szeged.inf.fog.simulator.executor.dao;

import hu.u_szeged.inf.fog.simulator.executor.dao.model.SimulatorJobDataObject;
import hu.u_szeged.inf.fog.simulator.executor.model.SimulatorJob;
import hu.u_szeged.inf.fog.simulator.executor.model.SimulatorJobStatus;
import hu.u_szeged.inf.fog.simulator.executor.model.filetype.ResultFileType;
import hu.u_szeged.inf.fog.simulator.util.result.SimulatorJobResult;
import java.io.File;
import java.time.Instant;
import java.util.Date;
import java.util.HashMap;
import java.util.Optional;
import java.util.concurrent.TimeUnit;
import org.bson.Document;
import org.bson.types.ObjectId;
import lombok.NonNull;
import lombok.RequiredArgsConstructor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.data.domain.Sort;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.FindAndModifyOptions;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.stereotype.Component;

import static com.mongodb.client.model.Filters.and;
import static com.mongodb.client.model.Filters.eq;
import static com.mongodb.client.model.Updates.combine;
import static com.mongodb.client.model.Updates.inc;
import static com.mongodb.client.model.Updates.set;


@Component
@RequiredArgsConstructor(onConstructor = @__(@Autowired))
public class SimulatorJobDao {
    private static final Sort JOB_SORTING = Sort.by(Sort.Order.asc("createdDate")); // TODO: check the ordering!
    private static final String JOB_STATUS_FIELD_NAME = "simulatorJobStatus";
    private static final String ID_FIELD_NAME = "_id";

    @NonNull
    private final MongoTemplate mongoTemplate;
    @NonNull
    private final SimulatorJobRetrieverGridFsDao retrieverGridFsDao;
    @NonNull
    private final SimulatorJobSaverGridFsDao saverGridFsDao;

    /**
     * Atomically claims the first non-running job using MongoDB findAndModify (get-and-set).
     * Queries for status QUEUED and sets it to RUNNING in one atomic operation.
     */
    public SimulatorJob retrieveNextAvailableJob() {
        var queuedCriteria = Criteria.where(JOB_STATUS_FIELD_NAME).is(SimulatorJobStatus.QUEUED);
        var query = Query.query(queuedCriteria).with(JOB_SORTING);

        var update = new Update().set(JOB_STATUS_FIELD_NAME, SimulatorJobStatus.RUNNING);

        var options = FindAndModifyOptions.options().returnNew(true).upsert(false);

        var simulatorJobDo = mongoTemplate.findAndModify(query, update, options, SimulatorJobDataObject.class);

        if (simulatorJobDo != null) {
            logJobEvent(simulatorJobDo.getId(), simulatorJobDo.getUser(), SimulatorJobStatus.RUNNING, "executor");
        }

        return convertJobDataObjectToDomain(simulatorJobDo).orElse(null);
    }

    public Optional<SimulatorJob> findJobById(String id) {
        var simulatorJobDo = mongoTemplate.findById(id, SimulatorJobDataObject.class);
        return convertJobDataObjectToDomain(simulatorJobDo);
    }

    public void saveSimulatorJobTimedOut(@NonNull String id) {
        finishUnsuccessfulJob(id, SimulatorJobStatus.TIMEOUT);
    }

    public void saveSimulatorJobCancelled(@NonNull String id) {
        var query = Query.query(runningJob(id).and("cancelRequested").is(true));
        var update = new Update()
                .set(JOB_STATUS_FIELD_NAME, SimulatorJobStatus.CANCELLED)
                .set("cancelRequested", false);
        var previousJob = mongoTemplate.findAndModify(query, update, SimulatorJobDataObject.class);
        if (previousJob != null) {
            logJobEvent(id, previousJob.getUser(), SimulatorJobStatus.CANCELLED, "executor");
        }
    }

    private Criteria runningJob(String id) {
        return Criteria.where(ID_FIELD_NAME).is(id).and(JOB_STATUS_FIELD_NAME).is(SimulatorJobStatus.RUNNING);
    }

    private Query runningJobWithoutCancellation(String id) {
        return Query.query(runningJob(id).and("cancelRequested").ne(true));
    }

    public void saveSimulatorJobResult(@NonNull SimulatorJob job, @NonNull HashMap<ResultFileType, File> resultFiles,
            @NonNull SimulatorJobResult simulatorJobResult) {
        var savedDbFiles = saverGridFsDao.saveFiles(resultFiles);
        var update = Update.update("results", savedDbFiles).set("simulatorJobResult", simulatorJobResult)
                .set(JOB_STATUS_FIELD_NAME, SimulatorJobStatus.DONE)
                .set("cancelRequested", false);
        var jobUpdate = mongoTemplate.updateFirst(runningJobWithoutCancellation(job.getId()), update, SimulatorJobDataObject.class);
        if (jobUpdate.getMatchedCount() == 0) {
            try {
                saveSimulatorJobCancelled(job.getId());
            } finally {
                saverGridFsDao.deleteFiles(savedDbFiles.values());
            }
            return;
        }

        logJobEvent(job.getId(), job.getUser(), SimulatorJobStatus.DONE, "executor");


        if (accountUserQuota(job.getUser(), simulatorJobResult.getRuntime())) {
            var completedJob = Query.query(Criteria.where(ID_FIELD_NAME).is(job.getId())
                    .and(JOB_STATUS_FIELD_NAME).is(SimulatorJobStatus.DONE));
            mongoTemplate.updateFirst(completedJob, Update.update("quotaAccountedAt", new Date()), SimulatorJobDataObject.class);
        }
    }

    private boolean accountUserQuota(String owner, long runtimeSeconds) {
        if (owner == null || !ObjectId.isValid(owner)) {
            return false;
        }

        // Use the raw collection so Mongo preserves the difference between BSON ObjectId and string IDs.
        var users = mongoTemplate.getCollection("users");
        var objectId = new ObjectId(owner);
        var user = users.find(eq(ID_FIELD_NAME, objectId)).first();
        if (user == null) {
            user = users.find(eq(ID_FIELD_NAME, owner)).first();
        }
        if (user == null && !owner.equals(objectId.toHexString())) {
            user = users.find(eq(ID_FIELD_NAME, objectId.toHexString())).first();
        }
        if (user == null) {
            return false;
        }

        var userId = eq(ID_FIELD_NAME, user.get(ID_FIELD_NAME));
        var storedLastReset = user.get("lastReset");
        long lastReset = numberOrDefault(user, "lastReset", 0);
        long now = System.currentTimeMillis();
        long resetPeriod = TimeUnit.DAYS.toMillis(numberOrDefault(user, "resetPeriod", 30));
        if (now - lastReset > resetPeriod) {
            // Do not wipe activity if a concurrent submission/completion already reset this window.
            users.updateOne(and(userId, eq("lastReset", storedLastReset)),
                    combine(set("totalRuntime", 0), set("simulationsRun", 0), set("lastReset", now)));
        }

        var change = users.updateOne(userId, combine(inc("simulationsRun", 1), inc("totalRuntime", runtimeSeconds)));
        return change.getMatchedCount() == 1;
    }

    private long numberOrDefault(Document document, String field, long fallback) {
        var value = document.get(field);
        return value instanceof Number ? ((Number) value).longValue() : fallback;
    }

    // TODO: refactor this method!
    public void saveSimulatorJobError(@NonNull String id, long numberOfCalculation) {
        finishUnsuccessfulJob(id, SimulatorJobStatus.FAILED);
    }

    private void finishUnsuccessfulJob(String id, SimulatorJobStatus status) {
        var update = new Update().set(JOB_STATUS_FIELD_NAME, status).set("cancelRequested", false);
        var previousJob = mongoTemplate.findAndModify(runningJobWithoutCancellation(id), update, SimulatorJobDataObject.class);
        if (previousJob != null) {
            logJobEvent(id, previousJob.getUser(), status, "executor");
        } else {
            saveSimulatorJobCancelled(id);
        }
    }

    private void logJobEvent(String jobId, String user, SimulatorJobStatus status, String source) {
        var log = new HashMap<String, Object>();
        log.put("jobId", jobId);
        if (user != null) {
            log.put("user", user);
        }
        log.put("eventType", status.name());
        log.put("timestamp", Instant.now().toString());
        if (source != null) {
            log.put("source", source);
        }
        mongoTemplate.insert(log, "job_logs");
    }

    private Optional<SimulatorJob> convertJobDataObjectToDomain(SimulatorJobDataObject simulatorJobDo) {
        return Optional.ofNullable(simulatorJobDo)
                .map(job -> SimulatorJob.builder().id(job.getId()).user(job.getUser())
                        .deviceCode(job.getDeviceCode())
                        .isDeviceCodeCustom(job.getIsDeviceCodeCustom())
                        .applicationCode(job.getApplicationCode())
                        .isApplicationCodeCustom(job.getIsApplicationCodeCustom())
                        .simulatorJobStatus(job.getSimulatorJobStatus())
                        .cancelRequested(job.getCancelRequested())
                        .configFiles(retrieverGridFsDao.retrieveFiles(job.getConfigFiles())).build());
    }
}
