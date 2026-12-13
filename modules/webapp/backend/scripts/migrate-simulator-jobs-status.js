const mongodb = require('mongodb');
const config = require('../config/gen-config');

// Translate legacy job states without changing current terminal states.
async function migrateSimulatorJobsStatus(client) {
  let createdClient = null;
  try {
    const usedClient = client || await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    if (!client) createdClient = usedClient;
    const col = usedClient.db(config.databaseName).collection(config.simulationCollectionName);

    const states = [
      ['SUBMITTED', 'QUEUED'],
      ['PROCESSING', 'RUNNING'],
      ['PROCESSED', 'DONE']
    ];
    for (const [legacy, current] of states) {
      const result = await col.updateMany(
        { simulatorJobStatus: legacy },
        { $set: { simulatorJobStatus: current } }
      );
      console.log(`migrate-simulator-jobs-status: ${legacy} -> ${current} on ${result.modifiedCount} documents`);
    }

    console.log('migrate-simulator-jobs-status: completed');
    return true;
  } catch (err) {
    console.error('migrate-simulator-jobs-status: error', err);
    throw err;
  } finally {
    if (createdClient) {
      try { await createdClient.close(); } catch (e) { /* ignore */ }
    }
  }
}

module.exports = { migrateSimulatorJobsStatus };

if (require.main === module) {
  migrateSimulatorJobsStatus().then(() => process.exit(0)).catch(() => process.exit(2));
}
