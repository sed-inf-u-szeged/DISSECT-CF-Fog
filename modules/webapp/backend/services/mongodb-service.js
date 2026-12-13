const mongodb = require("mongodb");
const stream = require("stream");
const config = require("../config/gen-config");
const { asObjectId, requireObjectId, idKey, referenceMatch, findUserByReference } = require("./mongo-identity");

// Save the user to the database
async function addUser(user) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        // Ensure fields required by the executor's User class exist with sensible defaults
        const userToInsert = Object.assign({
            email: user.email || '',
            password: user.password || '',
            university: user.university || '',
            simulationsRun: typeof user.simulationsRun === 'number' ? user.simulationsRun : 0,
            maxSimulations: typeof user.maxSimulations === 'number' ? user.maxSimulations : 10,
            totalRuntime: typeof user.totalRuntime === 'number' ? user.totalRuntime : 0,
            maxRuntime: typeof user.maxRuntime === 'number' ? user.maxRuntime : 0,
            resetPeriod: typeof user.resetPeriod === 'number' ? user.resetPeriod : 30,
            lastReset: typeof user.lastReset === 'number' ? user.lastReset : Date.now(),
            role: user.role || 'user'
        }, user);

        return await client.db(config.databaseName).collection(config.userCollectionName).insertOne(userToInsert);
    } catch (e) {
        console.log('mongodb-service: addUser() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Append a job lifecycle/audit log entry
async function addJobLog(logEntry) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        const col = client.db(config.databaseName).collection(config.jobLogsCollectionName);
        const entryToInsert = Object.assign(
            {
                timestamp: new Date().toISOString()
            },
            logEntry
        );
        return await col.insertOne(entryToInsert);
    } catch (e) {
        console.log('mongodb-service: addJobLog() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Read job logs with basic filtering and pagination for admin views
async function getJobLogs(filter = {}, options = {}) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        const col = client.db(config.databaseName).collection(config.jobLogsCollectionName);

        const page = Math.max(1, options.page || 1);
        const limit = Math.min(options.limit || 50, 200);
        const skip = (page - 1) * limit;

        const { userId, jobId, ...otherFilters } = filter;
        const logFilter = { ...otherFilters };
        if (jobId !== undefined) {
            logFilter.jobId = logReferenceMatch(jobId);
        }
        if (userId !== undefined) {
            const userMatch = logReferenceMatch(userId);
            logFilter.$or = [{ userId: userMatch }, { user: userMatch }];
        }

        const cursor = col
            .find(logFilter)
            .sort({ timestamp: -1 })
            .skip(skip)
            .limit(limit);

        const [items, total] = await Promise.all([
            cursor.toArray(),
            col.countDocuments(logFilter)
        ]);

        const enrichedItems = await enrichJobLogsWithUserEmails(client, items);

        return {
            items: enrichedItems,
            total,
            page,
            limit
        };
    } catch (e) {
        console.log('mongodb-service: getJobLogs() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

function logReferenceMatch(value) {
    if (typeof value !== 'string') {
        throw new TypeError('Log reference filters must be strings');
    }
    return asObjectId(value) ? referenceMatch(value) : value;
}

async function enrichJobLogsWithUserEmails(client, items) {
    if (!items || items.length === 0) {
        return items;
    }
    const idStrings = new Set(items.flatMap(entry => [idKey(entry.userId), idKey(entry.user)]).filter(Boolean));
    const objectIds = Array.from(idStrings, requireObjectId);
    if (objectIds.length === 0) {
        return items.map((entry) => ({
            ...entry,
            userEmail: typeof entry.user === 'string' && entry.user.includes('@') ? entry.user : null
        }));
    }
    const usersCol = client.db(config.databaseName).collection(config.userCollectionName);
    const users = await usersCol.find({ _id: { $in: objectIds } }).project({ email: 1 }).toArray();
    const emailById = new Map(users.map((u) => [u._id.toString(), u.email]));
    return items.map((entry) => {
        let userEmail = typeof entry.user === 'string' && entry.user.includes('@') ? entry.user : null;
        if (entry.userId != null) {
            const k = idKey(entry.userId);
            if (emailById.has(k)) {
                userEmail = emailById.get(k);
            }
        }
        if (!userEmail && entry.user != null) {
            const k = idKey(entry.user);
            if (emailById.has(k)) {
                userEmail = emailById.get(k);
            }
        }
        return { ...entry, userEmail: userEmail || null };
    });
}

/**
 * Ensures the user may queue the given number of new simulations (quota window matches executor Java logic).
 */
async function assertUserCanQueueSimulation(userId, jobsToAdd = 1) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        const usersCol = client.db(config.databaseName).collection(config.userCollectionName);
        let user = await findUserByReference(usersCol, userId);
        if (!user) {
            const err = new Error('User not found');
            err.statusCode = 401;
            throw err;
        }
        const now = Date.now();
        const resetMs = (user.resetPeriod ?? 30) * 24 * 60 * 60 * 1000;
        const lastReset = typeof user.lastReset === 'number' ? user.lastReset : 0;
        // A concurrent completion may already have reset the period and added usage.
        if (now - lastReset > resetMs) {
            await usersCol.updateOne(
                { _id: user._id, lastReset: user.lastReset ?? null },
                { $set: { totalRuntime: 0, simulationsRun: 0, lastReset: now } }
            );
            user = await usersCol.findOne({ _id: user._id }) ?? user;
        }

        const simulationsRun = user.simulationsRun ?? 0;
        const totalRuntime = user.totalRuntime ?? 0;
        const maxRuntime = user.maxRuntime ?? 0;
        if (maxRuntime > 0 && totalRuntime >= maxRuntime) {
            const err = new Error(
                'You have used all simulation run time allowed for your account in this period. Try again after the quota resets or contact an administrator.'
            );
            err.statusCode = 403;
            err.code = 'QUOTA_RUNTIME';
            throw err;
        }

        const maxSim = user.maxSimulations ?? 10;
        if (simulationsRun + jobsToAdd > maxSim) {
            const err = new Error(
                'You have used all simulation runs allowed for your account in this period. Try again after the quota resets or contact an administrator.'
            );
            err.statusCode = 403;
            err.code = 'QUOTA_SIMULATIONS';
            throw err;
        }
    } finally {
        await client.close();
    }
}

/**
 * Cancel a queued job (status CANCELLED) or request cancellation of a running job (cancelRequested).
 * Returns the applied outcome, or a status code and message if nothing could be changed.
 */
async function cancelSimulatorJob(jobId, requesterUserId, requesterIsAdmin) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        const coll = client.db(config.databaseName).collection(config.simulationCollectionName);
        let oid;
        try {
            oid = new mongodb.ObjectId(jobId);
        } catch (e) {
            return { ok: false, statusCode: 400, message: 'Invalid job id' };
        }
        const reqId = idKey(requesterUserId);
        // Re-read if a worker claimed/completed the job or another request changed it.
        for (let attempt = 0; attempt < 3; attempt++) {
            const job = await coll.findOne({ _id: oid });
            if (!job) {
                return { ok: false, statusCode: 404, message: 'Job not found' };
            }
            if (!requesterIsAdmin && (!reqId || idKey(job.user) !== reqId)) {
                return { ok: false, statusCode: 403, message: 'Not allowed to cancel this job' };
            }
            const status = job.simulatorJobStatus;
            if (status !== 'QUEUED' && status !== 'RUNNING') {
                return { ok: false, statusCode: 400, message: 'Job is not active' };
            }

            const queued = status === 'QUEUED';
            const outcome = queued ? 'cancelled' : 'requested';
            if (!queued && job.cancelRequested === true) {
                return { ok: true, outcome };
            }

            const filter = { _id: oid, simulatorJobStatus: status };
            if (!queued) {
                filter.cancelRequested = { $ne: true };
            }
            const set = queued
                ? { simulatorJobStatus: 'CANCELLED', cancelRequested: false }
                : { cancelRequested: true };
            const update = await coll.updateOne(filter, { $set: set });
            if (update.matchedCount === 0) {
                continue;
            }

            await addJobLog({
                userId: job.user,
                jobId: oid,
                eventType: queued ? 'CANCELLED' : 'CANCEL_REQUESTED',
                source: 'api',
                meta: { requestedBy: requesterUserId }
            });
            return { ok: true, outcome };
        }
        return { ok: false, statusCode: 409, message: 'Job state changed. Reload and try again.' };
    } finally {
        await client.close();
    }
}

/**
 * Paginated list of simulator jobs (summary fields only).
 */
async function listSimulatorJobsSummary(userId, isAdmin, options = {}) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        const page = Math.max(1, options.page || 1);
        const limit = Math.min(options.limit || 25, 100);
        const skip = (page - 1) * limit;
        const coll = client.db(config.databaseName).collection(config.simulationCollectionName);
        const filter = isAdmin ? {} : { user: referenceMatch(userId) };
        const [items, total] = await Promise.all([
            coll
                .find(filter)
                .project({
                    user: 1,
                    simulatorJobStatus: 1,
                    createdDate: 1,
                    nickname: 1,
                    cancelRequested: 1
                })
                .sort({ createdDate: -1 })
                .skip(skip)
                .limit(limit)
                .toArray(),
            coll.countDocuments(filter)
        ]);
        const userIds = [...new Set(items.map((j) => idKey(j.user)).filter(Boolean))];
        let emailById = new Map();
        if (userIds.length > 0) {
            const usersCol = client.db(config.databaseName).collection(config.userCollectionName);
            const oids = userIds.map(requireObjectId);
            const users = await usersCol.find({ _id: { $in: oids } }).project({ email: 1 }).toArray();
            emailById = new Map(users.map((u) => [u._id.toString(), u.email]));
        }
        const rows = items.map((j) => ({
            _id: j._id ? j._id.toString() : '',
            simulatorJobStatus: j.simulatorJobStatus,
            createdDate: j.createdDate,
            nickname: j.nickname,
            cancelRequested: j.cancelRequested === true,
            userId: idKey(j.user),
            userEmail: emailById.get(idKey(j.user)) || null
        }));
        return { items: rows, total, page, limit };
    } catch (e) {
        console.log('mongodb-service: listSimulatorJobsSummary() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Return the user with the given ID
async function getUser(userid) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.userCollectionName).findOne(userid);
    } catch (e) {
        console.log('mongodb-service: getUser() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Resolve both BSON ObjectIds and legacy string user IDs.
async function getUserById(userId) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await findUserByReference(client.db(config.databaseName).collection(config.userCollectionName), userId);
    } catch (e) {
        console.log('mongodb-service: getUserById() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Update user's role
async function updateUserRole(userId, role) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.userCollectionName).updateOne(
            { _id: userId },
            {
                $set: {
                    role: role
                }
            }
        );
    } catch (e) {
        console.log('mongodb-service: updateUserRole() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Return the list of all users in the database
async function getAllUsers() {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        // return an array (toArray) so callers receive JSON-serializable user objects
        return await client.db(config.databaseName).collection(config.userCollectionName).find({}, { projection: { password: 0 } }).toArray();
    } catch (e) {
        console.log('mongodb-service: getAllUsers() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Update an existing user by its stored identifier.
async function updateUser(userId, updates) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        const users = client.db(config.databaseName).collection(config.userCollectionName);
        const user = await findUserByReference(users, userId);
        if (!user) return null;
        const updatesCopy = Object.assign({}, updates);
        delete updatesCopy._id;
        return await users.updateOne(
            { _id: user._id },
            { $set: updatesCopy }
        );
    } catch (e) {
        console.log('mongodb-service: updateUser() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Delete only the account and retain its job history.
async function deleteUser(userId) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.userCollectionName).deleteOne({ _id: userId });
    } catch (e) {
        console.log('mongodb-service: deleteUser() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// List a filtered and sorted page without password hashes.
async function getUsersPage({ page, pageSize, search, sort, direction }) {
    const filter = {};
    if (search) {
        const literal = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const match = new RegExp(literal, 'i');
        filter.$or = ['email', 'university', 'role'].map(field => ({ [field]: match }));
    }

    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        const users = client.db(config.databaseName).collection(config.userCollectionName);
        const total = await users.countDocuments(filter);
        const actualPage = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
        const rows = await users.find(filter, { projection: { password: 0 } })
            .collation({ locale: 'en', strength: 2 })
            .sort({ [sort]: direction === 'asc' ? 1 : -1, _id: 1 })
            .skip((actualPage - 1) * pageSize)
            .limit(pageSize)
            .toArray();
        return { users: rows, total, page: actualPage, pageSize };
    } finally {
        await client.close();
    }
}

// Update the default reset period a user can submit a job per day
async function updateDefaultResetPeriod(periodInDays) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.configurationAdminCollectionName).updateOne(
            { _id: new mongodb.ObjectId("user_job_configurations") },
            {
                $set: {
                    defaultResetPeriod: periodInDays
                }
            }
        );
    } catch (e) {
        console.log('mongodb-service: updateDefaultResetPeriod() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Update the default job count a user can submit per the reset period
async function updateDefaultMaxSimulations(count) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.configurationAdminCollectionName).updateOne(
            { _id: new mongodb.ObjectId("user_job_configurations") },
            {
                $set: {
                    defaultMaxSimulations: count
                }
            }
        );
    } catch (e) {
        console.log('mongodb-service: updateDefaultMaxSimulations() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Update the default maximum runtime a user can submit per the reset period
async function updateDefaultMaxRuntime(runtimeInSeconds) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.configurationAdminCollectionName).updateOne(
            { _id: new mongodb.ObjectId("user_job_configurations") },
            {
                $set: {
                    defaultMaxRuntime: runtimeInSeconds
                }
            }
        );
    } catch (e) {
        console.log('mongodb-service: updateDefaultMaxRuntime() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Update user's reset period
async function updateUserResetPeriod(userId, periodInDays) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.userCollectionName).updateOne(
            { _id: new mongodb.ObjectId(userId) },
            {
                $set: {
                    resetPeriod: periodInDays
                }
            }
        );
    } catch (e) {
        console.log('mongodb-service: updateUserResetPeriod() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Update user's maximum simulations
async function updateUserMaxSimulations(userId, count) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.userCollectionName).updateOne(
            { _id: new mongodb.ObjectId(userId) },
            {
                $set: {
                    maxSimulations: count
                }
            }
        );
    } catch (e) {
        console.log('mongodb-service: updateUserMaxSimulations() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Update user's maximum runtime
async function updateUserMaxRuntime(userId, runtimeInSeconds) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.userCollectionName).updateOne(
            { _id: new mongodb.ObjectId(userId) },
            {
                $set: {
                    maxRuntime: runtimeInSeconds
                }
            }
        );
    } catch (e) {
        console.log('mongodb-service: updateUserMaxRuntime() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Update user's current simulations count
async function updateUserSimulationsCount(userId, count) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.userCollectionName).updateOne(
            { _id: new mongodb.ObjectId(userId) },
            {
                $set: {
                    simulationsRun: count
                }
            }
        );
    } catch (e) {
        console.log('mongodb-service: updateUserSimulationsCount() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Update user's total runtime
async function updateUserTotalRuntime(userId, runtimeInSeconds) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.userCollectionName).updateOne(
            { _id: new mongodb.ObjectId(userId) },
            {
                $set: {
                    totalRuntime: runtimeInSeconds
                }
            }
        );
    } catch (e) {
        console.log('mongodb-service: updateUserTotalRuntime() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Return the specified strategy file
async function getStrategyFile(filename) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.strategiesCollectionName).findOne(filename);
    } catch (e) {
        console.log('mongodb-service: getStrategyFile() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Return the specified resource file
async function getResourceFiles(){
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.resourceCollectionName).find().toArray();
    } catch (e) {
        console.log('mongodb-service: getResourceFiles() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Save the given job to the database
async function addJob(job) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        const jobToInsert = { ...job, user: requireObjectId(job.user) };
        return await client.db(config.databaseName).collection(config.simulationCollectionName).insertOne(jobToInsert);
    } catch (e) {
        console.log('mongodb-service: addJob() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Save the configuration to the database
async function addConfiguration(configuration) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        const configurationToInsert = { ...configuration, user: requireObjectId(configuration.user) };
        return await client.db(config.databaseName).collection(config.configurationCollectionName).insertOne(configurationToInsert);
    } catch (e) {
        console.log('mongodb-service: addConfiguration() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Adds the admin configuration to the database
async function addAdminConfiguration(configuration) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        const configurationToInsert = { ...configuration, user: requireObjectId(configuration.user) };
        return await client.db(config.databaseName).collection(config.configurationAdminCollectionName).insertOne(configurationToInsert);
    } catch (e) {
        console.log('mongodb-service: addConfiguration() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// returns the admin configurations from the database
async function getAdminConfigurations() {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.configurationAdminCollectionName).find({ configFiles: { $exists: true } }).toArray();
    } catch (e) {
        console.log('mongodb-service: getAdminConfigurations() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Gets one specific admin configuration from the database based on it's id
async function getAdminConfigurationById(id) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.configurationAdminCollectionName).findOne({ _id: new mongodb.ObjectId(id), configFiles: { $exists: true } });
    } catch (e) {
        console.log('mongodb-service: getAdminConfigurations() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Gets custom simulations from the database and only returns specific rows of it
async function getCustomSimulations(adminConfigId){
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        const query = {
            $and: [
                { adminConfigId: adminConfigId },
                { $or: [
                    { 'deviceCode': { $exists: true } },
                    { 'applicationCode': { $exists: true } }
                ]}
            ]
        };

        const projection = {
            nickname: 1,
            createdDate: 1,
            'simulatorJobResult.architecture.totalEnergyConsumptionOfNodesInWatt': 1,
            'simulatorJobResult.architecture.totalEnergyConsumptionOfDevicesInWatt': 1,
            'simulatorJobResult.cost': 1
        };

    return await client.db(config.databaseName)
    .collection(config.simulationCollectionName)
    .find(query)
    .project(projection)
    .toArray();
    } catch (error) {
        console.log('mongodb-service: getCustomSimulations() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Return the simulation of the given ID
async function getSimulationById(id){
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        const job = await client.db(config.databaseName).collection(config.simulationCollectionName).findOne(new mongodb.ObjectId(id));
        for (const property in job.results) {
            job.results[property] = await getFileById(job.results[property]).then(res => {
                return "'" + res + "'";
            });
        }
        return job;
    } catch (e) {
        console.log('mongodb-service: getSimulationById() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Return the configuration of the given ID
async function getConfigurationById(id) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        const configuration = await client.db(config.databaseName).collection(config.configurationCollectionName).findOne(new mongodb.ObjectId(id)).then(res => {
            return res;
        });
        let simulations = [];
        for (const jobId of configuration.jobs) {
            await getSimulationById(jobId).then(
                res => simulations.push(res));
        }
        configuration.jobs = simulations;
        return configuration;
    } catch (e) {
        console.log('mongodb-service: getConfigurationById() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Return the list of the configurations for the given user
async function getConfigurationsByUserId(id) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    try {
        return await client.db(config.databaseName).collection(config.configurationCollectionName).find({
            user: referenceMatch(id)
        }).toArray();
    } catch (e) {
        console.log('mongodb-service: getConfigurationsByUserId() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Return the file of the given id
async function getFileById(id){
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    const stream = new mongodb.GridFSBucket(client.db(config.databaseName)).openDownloadStream(new mongodb.ObjectId(id));
    try {
        stream.read();
        return await new Promise((resolve, reject) => {
            const chunks = [];
            stream.on('data', data => {
                chunks.push(data);
            });
            stream.on('end', () => {
                const data = Buffer.concat(chunks);
                resolve(data);
            });
            stream.on('error', err => {
                reject(err);
            });
        });
    } catch (e){
        console.log('mongodb-service: getFileById() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

// Save the given file with the specified name
async function saveFile(name, data) {
    const client = await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    const bucket = new mongodb.GridFSBucket(client.db(config.databaseName));
    try {
        const s = new stream.Readable();
        s.push(data);
        s.push(null);
        const res = await new Promise((resolve, reject) => {
            s.pipe(bucket.openUploadStream(name))
                .on('error', function (err) {
                    reject(err);
                })
                .on('finish', function (file) {
                    resolve(file);
                });
        })
        return res._id;
    } catch (e) {
        console.log('mongodb-service: saveFile() error:' + e.message);
        throw e;
    } finally {
        await client.close();
    }
}

//Export the functions, so will be available for import in other files.
module.exports = {
    addUser,
    getUser,
    updateUserRole,
    getUserById,
    getUsersPage,
    updateUser,
    deleteUser,
    getAllUsers,
    addJobLog,
    getJobLogs,
    assertUserCanQueueSimulation,
    cancelSimulatorJob,
    listSimulatorJobsSummary,
    getResourceFiles,
    getStrategyFile,
    addJob,
    addConfiguration,
    addAdminConfiguration,
    getAdminConfigurations,
    getAdminConfigurationById,
    getCustomSimulations,
    getSimulationById,
    getConfigurationById,
    getConfigurationsByUserId,
    getFileById,
    saveFile
}