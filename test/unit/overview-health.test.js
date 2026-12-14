// The Overview's health of a database whose primary is starting up
// (RECOVERING): SQL Server reopens a database with AUTO_CLOSE (the default on
// Express) for a moment, which is normal. Only once its db_state alert is
// active (after the alert debounce) does it count as an error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dbHealth } from '../../public/views/overview.js';

const db = (state, over = {}) => ({
    id: 7,
    name: 'Sales',
    backup_only: false,
    recovery_model: 'FULL',
    primary: { server_id: 1, server_name: 'sql1', reachable: true, live: { state, isInStandby: false } },
    replicas: [],
    schedules: [],
    latest: {},
    busy: [],
    test_restore: null,
    ...over,
});

const stateAlert = { database_id: 7, server_id: 1, kind: 'db_state', severity: 'error', status: 'active', message: 'Sales is RECOVERING on its primary sql1' };

test('online primary: healthy', () => {
    //SUT
    const x = dbHealth(db('ONLINE'), [], 15);

    assert.equal(x.kind, 'ok');
    assert.deepEqual(x.reasons, []);
});

test('primary starting up for a moment (no alert yet): healthy, no error flicker', () => {
    //SUT
    const x = dbHealth(db('RECOVERING'), [], 15);

    assert.equal(x.kind, 'ok');
    assert.deepEqual(x.reasons, []);
});

test('primary still starting up once its alert is active: error, with the state in words', () => {
    //SUT
    const x = dbHealth(db('RECOVERING'), [stateAlert], 15);

    assert.equal(x.kind, 'err');
    assert.ok(x.reasons.includes('primary is starting up'), x.reasons.join('; '));
});

test('an alert about another database does not make this one an error', () => {
    //SUT
    const x = dbHealth(db('RECOVERING'), [{ ...stateAlert, database_id: 8 }], 15);

    assert.equal(x.kind, 'ok');
});

test('other states that are not online are errors at once', () => {
    for (const state of ['RECOVERY_PENDING', 'SUSPECT', 'OFFLINE', 'RESTORING']) {
        //SUT
        const x = dbHealth(db(state), [], 15);

        assert.equal(x.kind, 'err', state);
        assert.equal(x.reasons.length, 1, state);
    }
});
