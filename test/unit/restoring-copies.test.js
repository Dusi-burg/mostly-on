// Point-in-time copies being restored onto a server (/api/servers
// restoring_copies): the Overview shows them under their server while they
// are not online yet, so they are not among the databases found there.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb, closeDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as databases from '../../src/store/repos/databases.js';
import * as ops from '../../src/store/repos/operations.js';
import { copiesBeingRestored } from '../../src/http/routes/servers.js';
import { setEngineConfig } from '../../src/engine/context.js';
import { setLogLevel } from '../../src/log.js';

setLogLevel('error');

const KEY = crypto.randomBytes(32);
let sql1;
let sql2;
let db;

const STEPS = ['validate', 'fresh_log', 'plan', 'prepare', 'restore', 'recover'].map((name) => ({ name, label: `Label of ${name}`, status: 'pending' }));

function copyOp({ target, newName, status = 'running', step = 'restore', detail = null }) {
    const op = ops.create({
        type: 'pitr_copy',
        databaseId: db.id,
        serverId: target.id,
        params: { mode: 'copy', at: '2026-12-14T08:00:00.000Z', targetServerId: target.id, newName },
        steps: STEPS.map((s) => (s.name === step ? { ...s, status: 'running', detail } : s)),
        status,
        createdBy: 'daniel',
    });
    return ops.save(op.id, { current_step: step });
}

beforeEach(() => {
    openDb(':memory:');
    setEngineConfig({ publicUrl: 'http://mo.test', backupRoot: '/backup' });
    sql1 = servers.create(servers.validate({ name: 'sql1', host: 'sql1', username: 'u', password: 'p', sql_backup_root: '/b' }), KEY);
    sql2 = servers.create(servers.validate({ name: 'sql2', host: 'sql2', username: 'u', password: 'p', sql_backup_root: '/b' }), KEY);
    db = databases.manage({ name: 'Sales', familyGuid: null, primaryServerId: sql1.id });
});

afterEach(() => closeDb());

test('a running copy is listed on its target server, with its step and progress', () => {
    //SETUP
    const op = copyOp({ target: sql2, newName: 'Sales_before', detail: 'sql2: 40 percent processed.' });

    //SUT
    const onTarget = copiesBeingRestored(sql2.id);
    const onSource = copiesBeingRestored(sql1.id);

    assert.deepEqual(onSource, []);
    assert.deepEqual(onTarget, [
        {
            name: 'Sales_before',
            operation_id: op.id,
            source_id: db.id,
            source_name: 'Sales',
            at: '2026-12-14T08:00:00.000Z',
            started_at: op.created_at,
            created_by: 'daniel',
            step: { number: 5, count: 6, label: 'Label of restore', detail: 'sql2: 40 percent processed.' },
        },
    ]);
});

test('finished, failed and other operations are not listed', () => {
    //SETUP
    copyOp({ target: sql2, newName: 'Done', status: 'succeeded' });
    copyOp({ target: sql2, newName: 'Failed', status: 'failed' });
    ops.create({ type: 'pitr_rollback', databaseId: db.id, serverId: sql2.id, params: { mode: 'rollback', primaryServerId: sql2.id }, steps: STEPS });

    //SUT
    const listed = copiesBeingRestored(sql2.id);

    assert.deepEqual(listed, []);
});
