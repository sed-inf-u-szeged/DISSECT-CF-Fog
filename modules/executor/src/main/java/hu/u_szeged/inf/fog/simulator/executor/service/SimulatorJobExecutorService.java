package hu.u_szeged.inf.fog.simulator.executor.service;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.u_szeged.inf.fog.simulator.application.Application;
import hu.u_szeged.inf.fog.simulator.demo.ScenarioBase;
import hu.u_szeged.inf.fog.simulator.executor.dao.SimulatorJobDao;
import hu.u_szeged.inf.fog.simulator.executor.model.SimulatorJob;
import hu.u_szeged.inf.fog.simulator.executor.model.SimulatorJobStatus;
import hu.u_szeged.inf.fog.simulator.executor.model.filetype.ResultFileType;
import hu.u_szeged.inf.fog.simulator.executor.util.SimulatorJobFileUtil;
import hu.u_szeged.inf.fog.simulator.iot.Device;
import hu.u_szeged.inf.fog.simulator.iot.mobility.MobilityEvent;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.provider.Provider;
import hu.u_szeged.inf.fog.simulator.util.EnergyDataCollector;
import hu.u_szeged.inf.fog.simulator.util.SimLogger;
import hu.u_szeged.inf.fog.simulator.util.TimelineVisualiser;
import hu.u_szeged.inf.fog.simulator.util.xml.ApplianceXmlModel;
import hu.u_szeged.inf.fog.simulator.util.xml.DeviceXmlModel;
import hu.u_szeged.inf.fog.simulator.util.xml.InstanceXmlModel;

import static hu.u_szeged.inf.fog.simulator.executor.model.filetype.ConfigFileType.APPLIANCES_FILE;
import static hu.u_szeged.inf.fog.simulator.executor.model.filetype.ConfigFileType.DEVICES_FILE;
import static hu.u_szeged.inf.fog.simulator.executor.model.filetype.ConfigFileType.IAAS_FILE;
import static hu.u_szeged.inf.fog.simulator.executor.model.filetype.ConfigFileType.INSTANCES_FILE;

import java.io.File;
import java.io.IOException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.FutureTask;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
import java.util.stream.Collectors;
import lombok.NonNull;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;


@Service
@Slf4j
@RequiredArgsConstructor(onConstructor = @__(@Autowired))
public class SimulatorJobExecutorService {

    @NonNull
    private final SimulatorJobDao simulatorJobDao;

    @NonNull
    @Qualifier("simulatorWorkerExecutor")
    private final ExecutorService simulatorWorkerExecutor;

    @Value("${dissect-cf.jobs.max_runtime_milliseconds:86400000}")
    private long maxRuntimeMilliseconds;

    // Do not use the cancellable FutureTask as the gate: cancel() marks it done before it returns.
    private Future<?> workerCompletion;

    @Scheduled(initialDelay = 0, fixedDelayString = "${dissect-cf.jobs.delay_in_milliseconds}")
    public synchronized void runSimulationForTheNextAvailableJob() {
        if (workerCompletion != null && !workerCompletion.isDone()) {
            return;
        }

        System.setProperty("org.springframework.boot.logging.java.SimpleFormatter.format","%5$s %n");
        SimulatorJob job = simulatorJobDao.retrieveNextAvailableJob();
        if (job == null) {
            return;
        }
        if (!job.isValid()) {
            simulatorJobDao.saveSimulatorJobError(job.getId(), 0);
            return;
        }

        var stopRequested = new AtomicBoolean();
        var task = new FutureTask<Void>(() -> {
            simulateJob(job, System.nanoTime(),
                    () -> stopRequested.get() || Thread.currentThread().isInterrupted());
            return null;
        });
        try {
            // The outer future completes only when task.run() physically returns.
            workerCompletion = simulatorWorkerExecutor.submit(task);
        } catch (RejectedExecutionException e) {
            simulatorJobDao.saveSimulatorJobError(job.getId(), 0);
            return;
        }
        try {
            task.get(maxRuntimeMilliseconds, TimeUnit.MILLISECONDS);
        } catch (TimeoutException e) {
            stopRequested.set(true);
            task.cancel(true);
            simulatorJobDao.saveSimulatorJobTimedOut(job.getId());
        } catch (InterruptedException e) {
            stopRequested.set(true);
            task.cancel(true);
            try {
                simulatorJobDao.saveSimulatorJobError(job.getId(), 0);
            } finally {
                Thread.currentThread().interrupt();
            }
        } catch (ExecutionException e) {
            Throwable cause = e.getCause() != null ? e.getCause() : e;
            cause.printStackTrace();
            simulatorJobDao.saveSimulatorJobError(job.getId(), 0);
        }
    }

    void simulateJob(SimulatorJob job, long startTime, BooleanSupplier cancellationRequested) {
        simulationHousekeeping(job);
        loadSimulationData(job);
        SimLogger.setLogging(1, true);
        Timed.simulateUntilLastEvent(cancellationRequested);
        if (cancellationRequested.getAsBoolean()) {
            return;
        }
        SimulatorJob latest = simulatorJobDao.findJobById(job.getId()).orElse(job);
        if (latest.getSimulatorJobStatus() != SimulatorJobStatus.RUNNING) {
            return;
        }
        if (Boolean.TRUE.equals(latest.getCancelRequested())) {
            simulatorJobDao.saveSimulatorJobCancelled(job.getId());
        } else if (!cancellationRequested.getAsBoolean()) {
            saveSimulatorResults(job, startTime);
        }
    }

    private void simulationHousekeeping(SimulatorJob simulatorjob) {
        // TODO: other static fields?
        for (EnergyDataCollector edc : EnergyDataCollector.energyCollectors) {
            edc.stop();
        }
        EnergyDataCollector.energyCollectors.clear();
        EnergyDataCollector.readings.clear();

        Timed.resetTimed();
        Application.allApplications.clear();
        Device.allDevices.clear();
        ComputingAppliance.allComputingAppliances.clear();

        MobilityEvent.changePositionEventCounter = 0;
        MobilityEvent.changeNodeEventCounter = 0;
        MobilityEvent.connectToNodeEventCounter = 0;
        MobilityEvent.disconnectFromNodeEventCounter = 0;

        for (Provider provider : Provider.allProviders) {
            provider.cost = 0;
        }
    }

    private void loadSimulationData(@NonNull SimulatorJob simulatorJob) {
        var simulatorJobConfigs = simulatorJob.getConfigFiles();
        var iaasLoaders = Optional.ofNullable(simulatorJobConfigs.get(IAAS_FILE)).stream()
                .flatMap(List::stream)
                .map(file -> Map.entry(file.getName().replaceFirst(".xml", ""), file.getAbsolutePath()))
                .collect(Collectors.toMap(Map.Entry::getKey, Map.Entry::getValue));

        try {
            DeviceXmlModel.loadDeviceXml(simulatorJobConfigs.getFirst(DEVICES_FILE).getPath(),simulatorJob.getDeviceCode(),Boolean.valueOf(simulatorJob.getIsDeviceCodeCustom()));
            InstanceXmlModel.loadInstanceXml(simulatorJobConfigs.getFirst(INSTANCES_FILE).getPath());
            ApplianceXmlModel.loadApplianceXml(simulatorJobConfigs.getFirst(APPLIANCES_FILE).getPath(), iaasLoaders, simulatorJob.getApplicationCode(),Boolean.valueOf(simulatorJob.getIsApplicationCodeCustom()));
            for (ComputingAppliance appliance : ComputingAppliance.allComputingAppliances) {
                new EnergyDataCollector(appliance.name, appliance.iaas, false);
            }
        } catch (Exception e) {
            e.printStackTrace();
        }
    }

    private void saveSimulatorResults(@NonNull SimulatorJob simulatorJob, long startTime) {
        try {
            // TODO: later we should delete the locally stored files which were already uploaded to the database?
            ScenarioBase.calculateIoTCost();
            var result = ScenarioBase.logBatchProcessing(System.nanoTime() - startTime);
            var resultFiles = new HashMap<ResultFileType, File>();
            var timeline = TimelineVisualiser.generateTimeline(SimulatorJobFileUtil.WORKING_DIR_BASE_PATH);
            resultFiles.put(ResultFileType.TIMELINE, timeline);
            simulatorJobDao.saveSimulatorJobResult(simulatorJob, resultFiles, result);
        } catch (IOException e) {
            log.error("Could not save simulation results for job {}", simulatorJob.getId(), e);
            simulatorJobDao.saveSimulatorJobError(simulatorJob.getId(), 1);
        }
    }

}
