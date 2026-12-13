const mongodb = require('mongodb');
const config = require('../config/gen-config');

async function backfillUsersSchema(client) {
  let createdClient = null;
  try {
    const usedClient = client ? client : await mongodb.MongoClient(config.connectionString, { useUnifiedTopology: true }).connect();
    if (!client) createdClient = usedClient;
    const col = usedClient.db(config.databaseName).collection(config.userCollectionName);

    const tasks = [
      { query: { simulationsRun: { $exists: false } }, set: { simulationsRun: 0 } },
      { query: { maxSimulations: { $exists: false } }, set: { maxSimulations: 10 } },
      { query: { totalRuntime: { $exists: false } }, set: { totalRuntime: 0 } },
      { query: { maxRuntime: { $exists: false } }, set: { maxRuntime: 0 } },
      { query: { resetPeriod: { $exists: false } }, set: { resetPeriod: 30 } },
      { query: { lastReset: { $exists: false } }, set: { lastReset: Date.now() } },
      { query: { university: { $exists: false } }, set: { university: '' } },
      { query: { role: { $exists: false } }, set: { role: 'user' } }
    ];

    for (const t of tasks) {
      const res = await col.updateMany(t.query, { $set: t.set });
      console.log(`backfill: set ${Object.keys(t.set).join(', ')} on ${res.modifiedCount} documents`);
    }

    console.log('backfill: completed');
    return true;
  } catch (err) {
    console.error('backfill: error', err);
    throw err;
  } finally {
    if (createdClient) {
      try { await createdClient.close(); } catch (e) { /* ignore */ }
    }
  }
}

module.exports = { backfillUsersSchema };

if (require.main === module) {
  backfillUsersSchema().then(() => process.exit(0)).catch(() => process.exit(2));
}
