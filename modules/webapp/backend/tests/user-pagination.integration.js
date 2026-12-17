const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { ObjectId } = require('mongodb');
const config = require('../config/gen-config');
const { startTestMongo } = require('./support/test-mongo.cjs');

const loopback = '127.0.0.1';

function request(port, route, token) {
    return new Promise((resolve, reject) => {
        http.get({ host: loopback, port, path: route, headers: token ? { 'x-access-token': token } : {} }, response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', chunk => body += chunk);
            response.on('end', () => {
                try { resolve({ status: response.statusCode, body: JSON.parse(body) }); }
                catch (error) { reject(error); }
            });
            response.on('error', reject);
        }).on('error', reject);
    });
}

async function rejectsAccessWithoutAdminRole(port, user) {
    assert.equal((await request(port, '/user')).status, 403);
    assert.equal((await request(port, '/user', user)).status, 403);
}

async function returnsStablePagesWithoutPasswords(get, records) {
    const first = await get('?pageSize=2');
    const second = await get('?page=2&pageSize=2');
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(first.body.total, 4);
    assert.equal(second.body.page, 2);
    assert.deepEqual([...first.body.users, ...second.body.users].map(row => row.email), records.map(row => row.email));
    assert.ok([...first.body.users, ...second.body.users].every(row => !Object.hasOwnProperty.call(row, 'password')));
}

async function searchesAcrossPagesAndTreatsInputLiterally(get) {
    const search = await get('?page=2&pageSize=2&search=%2BLAB');
    assert.equal(search.body.total, 1);
    assert.equal(search.body.page, 1);
    assert.equal(search.body.users[0].email, 'zeta+lab@demo.test');
    assert.equal((await get('?search=szte')).body.total, 1);
    assert.equal((await get('?search=.%2A')).body.total, 0);
    const empty = await get('?page=80&search=no-match');
    assert.deepEqual(empty.body, { users: [], total: 0, page: 1, pageSize: 10 });
}

async function sortsByUsageAcrossPageBoundaries(get, records) {
    const desc1 = await get('?pageSize=2&sort=simulationsRun&direction=desc');
    const desc2 = await get('?page=2&pageSize=2&sort=simulationsRun&direction=desc');
    assert.deepEqual([...desc1.body.users, ...desc2.body.users].map(row => row.simulationsRun), [9, 5, 5, 1]);
    const tieIds = [desc1.body.users[1]._id, desc2.body.users[0]._id];
    assert.deepEqual(tieIds, [String(records[1]._id), String(records[2]._id)].sort());
    const asc = await get('?pageSize=2&sort=simulationsRun&direction=asc');
    assert.deepEqual(asc.body.users.map(row => row.simulationsRun), [1, 5]);
}

async function rejectsInvalidQueriesAndKeepsProfileAccessible(get, port, user) {
    for (const invalid of ['page=0', 'page=1&page=2', 'pageSize=101', 'sort=password', 'direction=sideways', 'search%5B%5D=x']) {
        assert.equal((await get('?' + invalid)).status, 400, invalid);
    }
    assert.equal((await request(port, '/user/me', user)).body.email, 'beta@demo.test');
}

async function main() {
    const mongo = await startTestMongo();
    let server;
    try {
        config.connectionString = mongo.uri;
        config.databaseName = 'dissect_pagination_test';
        config.secret = 'temporary-pagination-test-secret';
        const records = [
            { _id: new ObjectId(), email: 'admin@demo.test', role: 'admin', simulationsRun: 1 },
            { _id: new ObjectId(), email: 'beta@demo.test', role: 'user', simulationsRun: 5 },
            { _id: new ObjectId(), email: 'charlie@demo.test', role: 'user', simulationsRun: 5 },
            { _id: new ObjectId(), email: 'zeta+lab@demo.test', role: 'user', university: 'SZTE', simulationsRun: 9 }
        ];
        await mongo.client.db(config.databaseName).collection(config.userCollectionName)
            .insertMany(records.map(user => ({ ...user, password: 'must-not-be-sent' })));

        const app = express();
        app.use('/user', require('../routes/user-route'));
        server = app.listen(0, loopback);
        await once(server, 'listening');
        const port = server.address().port;
        const token = id => jwt.sign({ id: String(id) }, config.secret);
        const admin = token(records[0]._id);
        const user = token(records[1]._id);
        const get = query => request(port, '/user' + query, admin);
        await rejectsAccessWithoutAdminRole(port, user);
        await returnsStablePagesWithoutPasswords(get, records);
        await searchesAcrossPagesAndTreatsInputLiterally(get);
        await sortsByUsageAcrossPageBoundaries(get, records);
        await rejectsInvalidQueriesAndKeepsProfileAccessible(get, port, user);
        console.log('User pagination integration passed: permissions, page boundaries, stable sort, literal search, empty page, invalid input and safe projection.');
    } finally {
        try {
            if (server) await new Promise(resolve => server.close(resolve));
        } finally {
            await mongo.close();
        }
    }
}
main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
