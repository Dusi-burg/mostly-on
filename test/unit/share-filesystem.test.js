// SHARE_ACCESS=filesystem (share/filesystem.js): every call is asynchronous,
// so a slow network share never holds up the controller. existsAll() lists
// each folder once and asks about a file on its own only when it is not listed.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, closeDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as fsShare from '../../src/share/filesystem.js';
import { setEngineConfig } from '../../src/engine/context.js';
import { setLogLevel } from '../../src/log.js';

setLogLevel('error');

const KEY = crypto.randomBytes(32);
let root;
let srv;

beforeEach(() => {
    openDb(':memory:');
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-share-'));
    setEngineConfig({ publicUrl: 'http://mo.test', shareAccess: 'filesystem', backupRoot: root });
    srv = servers.create(servers.validate({ name: 'sql1', host: 'sql1', username: 'u', password: 'p', sql_backup_root: '/var/opt/mssql/backup' }), KEY);
});

afterEach(() => {
    closeDb();
    fs.rmSync(root, { recursive: true, force: true });
});

const file = (id, relPath) => ({ id, server_id: srv.id, rel_path: relPath, file_status: 'present' });

test('existsAll: present, missing, and a folder that does not exist', async () => {
    //SETUP
    await fsShare.ensureDir(srv, 'Sales/LOG');
    fs.writeFileSync(path.join(root, 'Sales/LOG/a.trn'), '');
    fs.writeFileSync(path.join(root, 'Sales/LOG/b.trn'), '');

    //SUT
    const found = await fsShare.existsAll([file(1, 'Sales/LOG/a.trn'), file(2, 'Sales/LOG/b.trn'), file(3, 'Sales/LOG/gone.trn'), file(4, 'Other/FULL/x.bak')]);

    assert.deepEqual(
        [...found],
        [
            [1, true],
            [2, true],
            [3, false],
            [4, false],
        ],
    );
});

test('exists, isFree, visibleFrom, list and remove, without blocking calls', async () => {
    //SETUP
    await fsShare.ensureDir(srv, 'Sales/FULL');
    fs.writeFileSync(path.join(root, 'Sales/FULL/x.bak'), '');
    const f = file(1, 'Sales/FULL/x.bak');

    //SUT
    const before = {
        exists: await fsShare.exists(f),
        free: await fsShare.isFree(srv, 'Sales/FULL/x.bak'),
        visible: (await fsShare.visibleFrom(f))[0].visible,
        list: await fsShare.list('Sales/FULL'),
    };
    const removed = await fsShare.remove(f);
    const again = await fsShare.remove(f);

    assert.deepEqual(before, { exists: true, free: false, visible: true, list: ['x.bak'] });
    assert.equal(removed, 'deleted');
    assert.equal(again, 'missing');
    assert.equal(await fsShare.exists(f), false);
    assert.equal(await fsShare.list('Nope'), null);
});

test('ensureDir: a backup root that does not exist is an error', async () => {
    //SETUP
    setEngineConfig({ publicUrl: 'http://mo.test', shareAccess: 'filesystem', backupRoot: path.join(root, 'not-mounted') });

    //SUT + assert
    await assert.rejects(fsShare.ensureDir(srv, 'Sales/FULL'), /does not exist on the controller/);
});
