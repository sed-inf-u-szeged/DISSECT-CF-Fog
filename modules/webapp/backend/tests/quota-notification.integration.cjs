const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const bcrypt = require('bcryptjs');
const { ObjectId } = require('mongodb');
const { simulationPayload, startFixture, waitFor } = require('./support/quota-environment.cjs');

const modernEmail = 'modern@example.test';
const legacyEmail = 'legacy@example.test';
const existingRuntime = 12;

async function prepareAccounts(fixture, users, password) {
    const signup = await fixture.post('/auth/signup', { email: modernEmail, password });
    assert.equal(signup.status, 201);
    await signup.body?.cancel();

    await users.updateOne({ email: modernEmail }, { $set: {
        lastReset: Date.now(),
        resetPeriod: 30,
        simulationsRun: 0,
        totalRuntime: existingRuntime,
        maxSimulations: 1,
        maxRuntime: 0
    } });
    await users.insertOne({
        _id: new ObjectId().toHexString(),
        email: legacyEmail,
        password: bcrypt.hashSync(password),
        role: 'user',
        lastReset: 1,
        resetPeriod: 30,
        simulationsRun: 9,
        totalRuntime: 90,
        maxSimulations: 1,
        maxRuntime: 0
    });
}

async function submitSimulation(fixture, jobs, email, password, payload) {
    const signedIn = await fixture.post('/auth/signin', { email, password });
    assert.equal(signedIn.status, 200, email);
    const { accessToken } = await signedIn.json();

    const submitted = await fixture.post('/configuration', payload, accessToken);
    const body = await submitted.json();
    assert.equal(submitted.status, 201, JSON.stringify(body));
    const id = new ObjectId(body.config.jobs[0]._id);
    const queued = await jobs.findOne({ _id: id });
    assert.equal(queued?.simulatorJobStatus, 'QUEUED');
    return { id, email, accessToken };
}

async function assertQuotaRejection(fixture, payload, token, code) {
    const response = await fixture.post('/configuration', payload, token);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, code);
}

async function verifyCompletion(fixture, jobs, users, submission, previousRuntime, assertExecutorRunning) {
    const { email, id } = submission;
    const job = await waitFor('accounted completion and notification for ' + email, async () => {
        assertExecutorRunning();
        const current = await jobs.findOne({ _id: id });
        if (current?.simulatorJobStatus === 'FAILED') {
            throw new Error('Simulation failed for ' + email);
        }
        return current?.notificationSentAt && current;
    });

    assert.equal(job.simulatorJobStatus, 'DONE');
    assert.ok(job.quotaAccountedAt instanceof Date);
    assert.ok(job.notificationSentAt instanceof Date);
    const user = await users.findOne({ email });
    const runtime = Number(job.simulatorJobResult.runtime);
    assert.equal(user.simulationsRun, 1);
    assert.equal(Number(user.totalRuntime), previousRuntime + runtime);

    await waitFor('SMTP capture for ' + email, () => fixture.messages.find(message =>
        message.recipient === email && message.body.includes(String(id))
    ));
}

async function main() {
    const fixture = await startFixture();
    console.log('Integration logs: ' + fixture.directory);
    try {
        const users = fixture.db.collection('users');
        const jobs = fixture.db.collection('simulator_jobs');
        const payload = simulationPayload();
        const password = randomUUID();

        await prepareAccounts(fixture, users, password);
        await delay(1300); // Allow one notification polling cycle before submitting any jobs.
        assert.equal(fixture.messages.length, 0, 'signup must not send email');

        const modern = await submitSimulation(fixture, jobs, modernEmail, password, payload);
        const legacy = await submitSimulation(fixture, jobs, legacyEmail, password, payload);
        const assertExecutorRunning = fixture.startExecutor();

        await verifyCompletion(fixture, jobs, users, modern, existingRuntime, assertExecutorRunning);
        // The expired legacy window is reset before admission, so accounting starts at zero.
        await verifyCompletion(fixture, jobs, users, legacy, 0, assertExecutorRunning);

        for (const submission of [modern, legacy]) {
            await assertQuotaRejection(fixture, payload, submission.accessToken, 'QUOTA_SIMULATIONS');
        }
        await users.updateOne({ email: modernEmail }, { $set: {
            maxSimulations: 100,
            maxRuntime: existingRuntime
        } });
        await assertQuotaRejection(fixture, payload, modern.accessToken, 'QUOTA_RUNTIME');

        assert.deepEqual(fixture.messages.map(mail => mail.recipient).sort(), [legacyEmail, modernEmail]);
        await fs.writeFile(path.join(fixture.directory, 'smtp-evidence.json'), JSON.stringify(fixture.messages, null, 2));
        console.log('Quota and SMTP integration passed for ObjectId and legacy string IDs.');
    } finally {
        await fixture.close();
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
