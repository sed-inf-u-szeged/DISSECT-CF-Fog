const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { pipeline } = require('node:stream/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { GridFSBucket } = require('mongodb');
const { startTestMongo } = require('./test-mongo.cjs');
const { parse } = require('fast-xml-parser');

const backendDir = path.resolve(__dirname, '../..');
const modulesDir = path.resolve(backendDir, '../..');
const resourcesDir = path.join(modulesDir, 'webapp/util/resources');
const executorJar = path.join(modulesDir, 'executor/target/dissect-cf-fog-executor.jar');
const host = '127.0.0.1';
const database = 'quota_e2e';

async function waitFor(description, check) {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
        const result = await check();
        if (result) return result;
        await delay(250);
    }
    throw new Error('Timed out waiting for ' + description);
}

function captureMail() {
    const messages = [];
    const sockets = new Set();
    const server = net.createServer(socket => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        socket.on('error', () => socket.destroy());
        socket.setEncoding('utf8');
        socket.write('220 local SMTP fixture\r\n');

        let buffer = '';
        let recipient;
        let body;
        socket.on('data', chunk => {
            buffer += chunk;
            let separator;
            while ((separator = buffer.indexOf('\r\n')) !== -1) {
                const line = buffer.slice(0, separator);
                buffer = buffer.slice(separator + 2);
                if (body && line === '.') {
                    messages.push({ recipient, body: body.join('\r\n') });
                    body = undefined;
                    recipient = undefined;
                    socket.write('250 captured\r\n');
                } else if (body) {
                    body.push(line);
                } else if (/^DATA$/i.test(line)) {
                    body = [];
                    socket.write('354 send data\r\n');
                } else if (/^QUIT$/i.test(line)) {
                    socket.end('221 bye\r\n');
                } else {
                    const address = line.match(/^RCPT TO:\s*<([^>]+)>$/i);
                    if (address) recipient = address[1];
                    if (/^(MAIL FROM:|RSET$)/i.test(line)) recipient = undefined;
                    socket.write('250 OK\r\n');
                }
            }
        });
    });
    return { server, messages, sockets };
}

async function startFixture() {
    if (!fs.existsSync(executorJar)) {
        throw new Error('Build the executor first: ' + executorJar);
    }
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dissect-quota-e2e-'));
    const children = [];
    const mail = captureMail();
    const reservations = [];
    let mongo;

    async function close() {
        try {
            await Promise.all(children.reverse().map(async ({ process, stopped }) => {
                process.kill();
                await stopped;
            }));
            for (const socket of mail.sockets) socket.destroy();
            if (mail.server.listening) await new Promise(resolve => mail.server.close(resolve));
            for (const listener of reservations) {
                if (listener.listening) await new Promise(resolve => listener.close(resolve));
            }
        } finally {
            if (mongo) await mongo.close();
        }
    }

    async function reservePort() {
        const listener = net.createServer();
        reservations.push(listener);
        listener.listen(0, host);
        await once(listener, 'listening');
        return listener;
    }

    function start(name, executable, args, environment = {}) {
        const log = path.join(directory, name + '.log');
        const fd = fs.openSync(log, 'w');
        let child;
        try {
            child = spawn(executable, args, {
                cwd: directory,
                env: { ...process.env, ...environment },
                stdio: ['ignore', fd, fd],
                windowsHide: true
            });
        } finally {
            fs.closeSync(fd);
        }
        let failure;
        const stopped = new Promise(resolve => {
            child.once('error', error => {
                failure = error;
                resolve();
            });
            child.once('exit', resolve);
        });
        children.push({ process: child, stopped });
        return function assertRunning() {
            if (failure) throw failure;
            if (child.exitCode !== null || child.signalCode !== null) {
                throw new Error(name + ' stopped; see ' + log);
            }
        };
    }

    try {
        mail.server.listen(0, host);
        await once(mail.server, 'listening');
        mongo = await startTestMongo();
        const mongoUri = mongo.uri;
        const db = mongo.client.db(database);
        const apiPort = await reservePort();
        const port = apiPort.address().port;
        const bucket = new GridFSBucket(db);
        for (const filename of ['LPDS_32.xml', 'LPDS_16.xml']) {
            const upload = bucket.openUploadStream(filename);
            await pipeline(fs.createReadStream(path.join(resourcesDir, filename)), upload);
            await db.collection('resources').insertOne({ filename, fileId: upload.id });
        }
        await db.collection('admin_configurations').insertOne({
            _id: 'email_settings',
            enabled: true,
            subjectTemplate: 'DONE: {{jobId}}',
            bodyHtmlTemplate: '<p>Runs={{simulationsRun}}; Runtime={{totalRuntime}}; Remaining={{remainingQuotaRuns}}</p>'
        });

        await new Promise(resolve => apiPort.close(resolve));
        const assertApiRunning = start('backend', process.execPath, [__filename, '--backend'], {
            TEST_MONGO_URI: mongoUri,
            TEST_API_PORT: String(port),
            SMTP_HOST: host,
            SMTP_PORT: String(mail.server.address().port),
            NOTIFICATION_POLL_INTERVAL_MS: '1000'
        });
        const api = 'http://' + host + ':' + port;
        await waitFor('Node backend', async () => {
            assertApiRunning();
            try {
                const response = await fetch(api, { signal: AbortSignal.timeout(2000) });
                await response.body?.cancel();
                return true;
            } catch {
                return false;
            }
        });
        return {
            db,
            directory,
            messages: mail.messages,
            close,
            startExecutor() {
                return start('executor', process.env.JAVA_BIN || 'java', [
                    '-jar', executorJar,
                    '--spring.data.mongodb.uri=' + mongoUri + '/' + database,
                    '--dissect-cf.jobs.delay_in_milliseconds=500',
                    '--server.address=' + host,
                    '--server.port=0'
                ]);
            },
            post(route, body, token) {
                const headers = { 'content-type': 'application/json' };
                if (token) headers['x-access-token'] = token;
                return fetch(api + route, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(body),
                    signal: AbortSignal.timeout(5000)
                });
            }
        };
    } catch (error) {
        await close();
        throw new Error('Integration environment failed; logs: ' + directory, { cause: error });
    }
}

function simulationPayload() {
    function configurationFile(name) {
        const source = fs.readFileSync(path.join(resourcesDir, name), 'utf8');
        return parse(source, { ignoreAttributes: false, attributeNamePrefix: '$' });
    }
    return [{ configuration: {
        appliances: configurationFile('applications.xml'),
        devices: configurationFile('devices.xml'),
        instances: configurationFile('instances.xml')
    } }];
}

function startBackend() {
    const config = require('../../config/gen-config');
    const port = Number(process.env.TEST_API_PORT);
    const uri = process.env.TEST_MONGO_URI;
    if (!port || !/^mongodb:\/\/127\.0\.0\.1:\d+$/.test(uri || '')) {
        throw new Error('A loopback database and test port are required');
    }
    Object.assign(config, { connectionString: uri, databaseName: database, secret: randomUUID() });

    // The production entry point has a fixed port. Redirect this child only.
    const listen = http.Server.prototype.listen;
    http.Server.prototype.listen = function (requestedPort, ...args) {
        if (requestedPort !== 3000) return listen.call(this, requestedPort, ...args);
        return listen.call(this, port, host, ...args);
    };
    require('../../server');
}

if (require.main === module && process.argv[2] === '--backend') {
    startBackend();
}

module.exports = { simulationPayload, startFixture, waitFor };
