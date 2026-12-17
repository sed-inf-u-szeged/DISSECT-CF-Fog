const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { MongoClient } = require('mongodb');

const exec = promisify(execFile);
const image = 'mongo:7.0';
const host = '127.0.0.1';

async function docker(args, timeout = 15_000) {
    const { stdout } = await exec('docker', args, { timeout, windowsHide: true });
    return stdout.trim();
}

async function connect(uri) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        try {
            return await MongoClient.connect(uri, {
                useUnifiedTopology: true,
                serverSelectionTimeoutMS: 500
            });
        } catch (error) {
            if (error.name !== 'MongoServerSelectionError') throw error;
            await delay(250);
        }
    }
    throw new Error('The Docker MongoDB container did not accept connections.');
}

async function startTestMongo() {
    try {
        const endpoint = !process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST
            ? process.env.DOCKER_HOST
            : await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
        if (!(endpoint.startsWith('unix:///') || endpoint.startsWith('npipe:////./pipe/'))) {
            throw new Error('Select a local Docker engine for the loopback-only test database.');
        }
        await docker(['info', '--format', '{{.ServerVersion}}']);
    } catch (error) {
        throw new Error('A running local Docker engine is required for the temporary MongoDB.', { cause: error });
    }

    const name = 'dissect-test-mongo-' + randomUUID();
    let client;

    async function close() {
        try {
            if (client) await client.close();
        } finally {
            try {
                await docker(['rm', '-f', '-v', name]);
            } catch (error) {
                if (!/No such container/i.test(error.stderr || '')) throw error;
            }
        }
    }

    try {
        await docker([
            'run', '--detach', '--rm', '--name', name,
            '--publish', host + '::27017', image
        ], 180_000);
        const binding = await docker(['port', name, '27017/tcp']);
        if (!/^127\.0\.0\.1:[0-9]+$/.test(binding)) {
            throw new Error('Unexpected MongoDB port binding: ' + binding);
        }
        const uri = 'mongodb://' + binding;
        client = await connect(uri);
        return { uri, client, close };
    } catch (error) {
        try {
            await close();
        } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'MongoDB startup and cleanup failed.');
        }
        throw error;
    }
}

module.exports = { startTestMongo };
