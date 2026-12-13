const mongodb = require("mongodb");
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream');
const { promisify } = require('util');

const pipeFile = promisify(pipeline);

// Keep valid seed references when an image is recreated with an existing database.
async function seedFile(db, collection, directory, filename) {
    const references = db.collection(collection);
    const existing = await references.findOne({ filename });
    if (existing && await db.collection('fs.files').findOne({ _id: existing.fileId })) {
        return;
    }

    const upload = new mongodb.GridFSBucket(db).openUploadStream(filename);
    await pipeFile(fs.createReadStream(path.join(directory, filename)), upload);
    await references.updateOne({ filename }, { $set: { fileId: upload.id } }, { upsert: true });
}

async function ensureCollection(db, name) {
    const cols = await db.listCollections({ name }).toArray();
    if (cols.length === 0) {
        await db.createCollection(name);
    }
}

/**
 * The function creates the database and its collections,
 * then uploads the files and adds their references to the corresponding collections.
 */
async function main() {
    if (fs.existsSync('./created.lock')) {
        console.log('Database already set up');
        return;
    }

    const database = process.env.MONGO_DB_NAME || 'dissect';
    const uri =
        process.env.MONGO_URI ||
        `mongodb://${process.env.MONGO_HOST || 'localhost'}:${process.env.MONGO_PORT || '27017'}/${database}`;

    const client = new mongodb.MongoClient(uri, { useUnifiedTopology: true });

    try {
        await client.connect();

        const db = client.db(database);
        for (const name of ['configurations', 'admin_configurations', 'resources', 'simulator_jobs', 'strategies', 'users']) {
            await ensureCollection(db, name);
        }

        const resDir = path.join(__dirname, 'resources');
        await seedFile(db, 'resources', resDir, 'LPDS_32.xml');
        await seedFile(db, 'resources', resDir, 'LPDS_16.xml');
        await seedFile(db, 'strategies', resDir, 'application-strategies.xml');
        await seedFile(db, 'strategies', resDir, 'device-strategies.xml');

        // Admin accounts are created separately with backend/scripts/create-initial-admin.js.
        await db.collection('admin_configurations').updateOne(
            { _id: 'user_job_configurations' },
            { $setOnInsert: {
                defaultResetPeriod: 7,
                defaultMaxSimulations: 100,
                defaultMaxRuntime: 86400
            }},
            { upsert: true }
        );

        fs.writeFileSync('./created.lock', 'created');
        console.log('Database setup completed successfully.');
    } finally {
        await client.close();
    }
}

main().catch((e) => {
    console.error('Mongo setup failed:', e.message);
    process.exitCode = 1;
});
