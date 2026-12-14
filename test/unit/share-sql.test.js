// SHARE_ACCESS=sql: the shared backup folder through the SQL Servers
// (src/share/sql.js), with SQL Server replaced by a fake, and what the engine
// does when no server can answer: a file is never marked missing on "unknown"
// (restore.js), and retention keeps a file it could not delete (retention.js).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb } from '../../src/store/db.js';
import * as servers from '../../src/store/repos/servers.js';
import * as databases from '../../src/store/repos/databases.js';
import * as backups from '../../src/store/repos/backups.js';
import * as sqlShare from '../../src/share/sql.js';
import { setEngineConfig } from '../../src/engine/context.js';
import { confirmOnDisk, fileOnDisk, refreshFileStatus } from '../../src/engine/restore.js';
import { applyToDatabase } from '../../src/engine/retention.js';
import * as locks from '../../src/engine/locks.js';
import { setLogLevel } from '../../src/log.js';

setLogLevel('error');
setEngineConfig({ shareAccess: 'sql', backupRoot: '/backup' });

const sql1 = { id: 1, name: 'sql1' };
const sql2 = { id: 2, name: 'sql2' };
const file = { id: 0, database_id: 7, server_id: 1, rel_path: 'Sales/LOG/Sales_LOG_20261201_101500_sql1.trn', file_status: 'present' };

/**
 * A fake SQL Server: answers[serverId] is a recordset, or an Error to throw. Records every call.
 * probes: the files whose folders seesShare() looks for (none: an empty catalog).
 */
function fakeServers(answers, candidates = [sql1, sql2], probes = []) {
    const calls = [];
    sqlShare._setForTests({
        probes: () => probes,
        candidates: (q) => {
            calls.push({ candidates: q });
            return candidates;
        },
        run: async (serverId, c) => {
            calls.push({ serverId, text: c.text, rel: c.params.rel?.value });
            const a = answers[serverId];
            if (a instanceof Error) throw a;
            return { recordset: a };
        },
    });
    return calls;
}

const unreachable = () => Object.assign(new Error('Failed to connect to sql1:1433'), { code: 'ESOCKET' });
const notDeleted = () => Object.assign(new Error('SQL Server did not delete it'), { number: 50065 });
const refused = () => Object.assign(new Error('Mostly-On refused the backup file path'), { number: 50060 });

beforeEach(() => sqlShare._setForTests());

test('exists: the preferred server and the writer are asked first, and only the relative path is sent', async () => {
    //SETUP
    const calls = fakeServers({ 1: [{ file_exists: true }] });

    //SUT
    const found = await sqlShare.exists(file, { prefer: 2 });

    assert.equal(found, true);
    assert.deepEqual(calls[0].candidates, { databaseId: 7, writerId: 1, preferId: 2 });
    assert.equal(calls[1].text, 'EXEC master.mostly_on.file_info @rel=@rel;');
    assert.equal(calls[1].rel, file.rel_path);
});

test('exists: true, false, or unknown when no server could answer', async () => {
    //SETUP
    const seenBySecond = { 1: [{ file_exists: false, folder_exists: true }], 2: [{ file_exists: true }] };
    const seenByNone = { 1: [{ file_exists: false, folder_exists: true }], 2: [{ file_exists: false, folder_exists: true }] };
    const firstDownSecondNo = { 1: unreachable(), 2: [{ file_exists: false, folder_exists: true }] };
    const allDown = { 1: unreachable(), 2: unreachable() };

    //SUT
    fakeServers(seenBySecond);
    const second = await sqlShare.exists(file);
    fakeServers(seenByNone);
    const none = await sqlShare.exists(file);
    fakeServers(firstDownSecondNo);
    const oneAnswer = await sqlShare.exists(file);
    fakeServers(allDown);
    const nobody = await sqlShare.exists(file);
    fakeServers({}, []);
    const noCandidates = await sqlShare.exists(file);

    assert.equal(second, true, 'one server that sees it is enough');
    assert.equal(none, false);
    assert.equal(oneAnswer, false, 'an answer from the second server counts');
    assert.equal(nobody, 'unknown');
    assert.equal(noCandidates, 'unknown');
});

test('exists: a server that does not see the folder either cannot tell (its share may not be mounted)', async () => {
    //SETUP
    const unmounted = [{ file_exists: false, folder_exists: false }];
    const noFile = [{ file_exists: false, folder_exists: true }];

    //SUT
    fakeServers({ 1: unmounted }, [sql1]);
    const alone = await sqlShare.exists(file);
    fakeServers({ 1: unmounted, 2: noFile });
    const otherSeesFolder = await sqlShare.exists(file);
    fakeServers({ 1: unmounted, 2: [{ file_exists: true, folder_exists: true }] });
    const otherSeesFile = await sqlShare.exists(file);

    assert.equal(alone, 'unknown');
    assert.equal(otherSeesFolder, false);
    assert.equal(otherSeesFile, true);
});

test('a refused path is not retried on the other servers', async () => {
    //SETUP
    const calls = fakeServers({ 1: refused(), 2: [{ file_exists: true }] });

    //SUT
    await assert.rejects(() => sqlShare.exists(file), /refused/);

    assert.equal(calls.filter((c) => c.serverId).length, 1);
});

test('remove: deleted, missing, or postponed when no server could do it', async () => {
    //SETUP
    const deletes = { 1: [{ outcome: 'deleted' }] };
    const missing = { 1: unreachable(), 2: [{ outcome: 'missing' }] };
    const allDown = { 1: unreachable(), 2: unreachable() };

    //SUT
    const calls = fakeServers(deletes);
    const deleted = await sqlShare.remove(file);
    fakeServers(missing);
    const gone = await sqlShare.remove(file);
    fakeServers(allDown);
    const postponed = await sqlShare.remove(file);
    fakeServers({}, []);
    const noServer = await sqlShare.remove(file);

    assert.equal(deleted, 'deleted');
    assert.equal(calls[1].text, 'EXEC master.mostly_on.delete_backup_file @rel=@rel;');
    assert.equal(gone, 'missing');
    assert.equal(postponed, 'postponed');
    assert.equal(noServer, 'postponed');
});

test('remove: when one server may not delete the file, the next one is asked', async () => {
    //SETUP
    const calls = fakeServers({ 1: notDeleted(), 2: [{ outcome: 'deleted' }] });

    //SUT
    const outcome = await sqlShare.remove(file);

    assert.equal(outcome, 'deleted');
    assert.deepEqual(calls.filter((c) => c.serverId).map((c) => c.serverId), [1, 2]);
});

test('remove: a file no server will delete is an error, not postponed or missing', async () => {
    //SETUP
    const allRefuse = { 1: notDeleted(), 2: notDeleted() };
    const otherDown = { 1: notDeleted(), 2: unreachable() };
    const otherSaysMissing = { 1: notDeleted(), 2: [{ outcome: 'missing' }] };

    //SUT
    for (const answers of [allRefuse, otherDown, otherSaysMissing]) {
        fakeServers(answers);
        await assert.rejects(() => sqlShare.remove(file), /did not delete/);
    }
});

test('remove: a wrong path is final, and is not sent to the other servers', async () => {
    //SETUP
    const calls = fakeServers({ 1: refused(), 2: [{ outcome: 'deleted' }] });

    //SUT
    await assert.rejects(() => sqlShare.remove(file), /refused/);

    assert.equal(calls.filter((c) => c.serverId).length, 1);
});

test('remove: a server that does not see the folder cannot say the file is missing', async () => {
    //SETUP
    const noFolder = [{ outcome: 'no_folder' }];

    //SUT
    fakeServers({ 1: noFolder }, [sql1]);
    const alone = await sqlShare.remove(file);
    fakeServers({ 1: noFolder, 2: [{ outcome: 'deleted' }] });
    const other = await sqlShare.remove(file);

    assert.equal(alone, 'postponed');
    assert.equal(other, 'deleted');
});

test('remove: a server that did not answer is not asked again in the same run; one that refused is', async () => {
    //SETUP
    const skip = new Set();
    const timeout = Object.assign(new Error('Timeout: Request failed to complete in 30000ms'), { code: 'ETIMEOUT' });
    const sql3 = { id: 3, name: 'sql3' };
    const calls = fakeServers({ 1: timeout, 2: notDeleted(), 3: [{ outcome: 'deleted' }] }, [sql1, sql2, sql3]);

    //SUT
    await sqlShare.remove(file, { skip });
    await sqlShare.remove(file, { skip });

    assert.deepEqual([...skip], [1]);
    assert.deepEqual(calls.filter((c) => c.serverId).map((c) => c.serverId), [1, 2, 3, 2, 3]);
});

test('list: file names only, from the first server that answers; null when none can', async () => {
    //SETUP
    const listing = [
        { name: 'Sales_LOG_1_sql1.trn', is_directory: false, size_bytes: 10 },
        { name: 'stray', is_directory: true, size_bytes: 0 },
        { name: 'Sales_LOG_2_sql1.trn', is_directory: false, size_bytes: 10 },
    ];

    //SUT
    const calls = fakeServers({ 1: unreachable(), 2: listing });
    const names = await sqlShare.list('Sales/LOG', { databaseId: 7 });
    fakeServers({ 1: unreachable(), 2: unreachable() });
    const nothing = await sqlShare.list('Sales/LOG', { databaseId: 7 });

    assert.deepEqual(names, ['Sales_LOG_1_sql1.trn', 'Sales_LOG_2_sql1.trn']);
    assert.deepEqual(calls[0].candidates, { databaseId: 7 });
    assert.equal(nothing, null);
});

test('visibleFrom: one result per server, null for one that could not be asked', async () => {
    //SETUP
    fakeServers({ 1: [{ file_exists: true }], 2: unreachable() });

    //SUT
    const results = await sqlShare.visibleFrom(file, [sql1, sql2]);

    assert.deepEqual(
        results.map((r) => [r.serverId, r.visible]),
        [
            [1, true],
            [2, null],
        ],
    );
});

test('ensureDir and isFree ask the server that is about to write', async () => {
    //SETUP
    const calls = fakeServers({ 2: [{ file_exists: false, folder_exists: true }] });

    //SUT
    await sqlShare.ensureDir(sql2, 'Sales/LOG');
    const free = await sqlShare.isFree(sql2, file.rel_path);

    assert.deepEqual(
        calls.map((c) => [c.serverId, c.text, c.rel]),
        [
            [2, 'EXEC master.mostly_on.create_folder @rel=@rel;', 'Sales/LOG'],
            [2, 'EXEC master.mostly_on.file_info @rel=@rel;', file.rel_path],
        ],
    );
    assert.equal(free, true);
});

const probeA = 'Sales/LOG/Sales_LOG_20261201_101500_sql1.trn';
const probeB = 'HR/FULL/HR_FULL_20261130_220000_sql1.bak';

/** A fake SQL Server whose file_info answers per relative path: answers[rel] is a row. */
function fakeShare(answers, probes) {
    const calls = [];
    sqlShare._setForTests({
        probes: () => probes,
        candidates: () => [sql1, sql2],
        run: async (serverId, c) => {
            calls.push({ serverId, text: c.text, rel: c.params.rel?.value });
            return { recordset: [answers[c.params.rel?.value] ?? { file_exists: false, folder_exists: false }] };
        },
    });
    return calls;
}

test('seesShare: one backup folder Mostly-On wrote to is enough; seeing none means the share is not there', async () => {
    //SETUP
    fakeShare({ [probeB]: { file_exists: false, folder_exists: true } }, [probeA, probeB]);

    //SUT
    const secondFolder = await sqlShare.seesShare(sql1);

    fakeShare({}, [probeA, probeB]);
    const none = await sqlShare.seesShare(sql1);

    fakeShare({}, []);
    const emptyCatalog = await sqlShare.seesShare(sql1);

    assert.deepEqual(secondFolder, { sees: true, missing: null });
    assert.deepEqual(none, { sees: false, missing: 'Sales/LOG' });
    assert.deepEqual(emptyCatalog, { sees: true, missing: null }); // nothing written yet: nothing to look for
});

test('ensureDir: a server that does not see where Mostly-On wrote backups creates no folder (an unmounted share)', async () => {
    //SETUP
    const calls = fakeShare({}, [probeA]);

    //SUT
    await assert.rejects(sqlShare.ensureDir(sql2, 'HR/DIFF'), /sql2 does not see Sales\/LOG .* probably not mounted/);

    assert.deepEqual(
        calls.map((c) => [c.serverId, c.text, c.rel]),
        [[2, 'EXEC master.mostly_on.file_info @rel=@rel;', probeA]],
    );
});

test('ensureDir: a server that sees the share creates the folder after one look', async () => {
    //SETUP
    const calls = fakeShare({ [probeA]: { file_exists: true, folder_exists: true } }, [probeA, probeB]);

    //SUT
    await sqlShare.ensureDir(sql2, 'HR/DIFF');

    assert.deepEqual(
        calls.map((c) => [c.serverId, c.text, c.rel]),
        [
            [2, 'EXEC master.mostly_on.file_info @rel=@rel;', probeA],
            [2, 'EXEC master.mostly_on.create_folder @rel=@rel;', 'HR/DIFF'],
        ],
    );
});

test('ensureDir: a server that cannot be asked creates no folder', async () => {
    //SETUP
    fakeServers({ 2: unreachable() }, [sql1, sql2], [probeA]);

    //SUT
    await assert.rejects(sqlShare.ensureDir(sql2, 'HR/DIFF'), /Failed to connect/);
});

// --- the engine with a catalog ------------------------------------------------

const KEY = crypto.randomBytes(32);
let seq = 0;

function catalog() {
    openDb(':memory:');
    const s1 = servers.create(servers.validate({ name: 'sql1', host: 'sql1', username: 'u', password: 'p', sql_backup_root: '/var/opt/mssql/backup' }), KEY);
    const db = databases.manage({ name: 'Sales', familyGuid: 'fam', primaryServerId: s1.id });
    return { s1, db };
}

function insertFile(db, s1, type, first, last, daysAgo) {
    seq++;
    const at = new Date(Date.now() - daysAgo * 86400_000).toISOString();
    return backups.insert({
        database_id: db.id,
        server_id: s1.id,
        type,
        rel_path: `Sales/${type}/Sales_${type}_${seq}_sql1.${type === 'LOG' ? 'trn' : 'bak'}`,
        first_lsn: String(first),
        last_lsn: String(last),
        checkpoint_lsn: String(first),
        database_backup_lsn: String(first),
        family_guid: 'fam',
        recovery_fork_guid: 'fork',
        first_recovery_fork_guid: 'fork',
        backup_set_uuid: `uuid-${seq}`,
        backup_start: at,
        backup_finish: at,
        size_bytes: 1,
        has_checksum: 1,
        is_copy_only: 0,
    });
}

test('the folders seesShare looks for: the newest file still on disk of each database, newest first', () => {
    //SETUP
    const { s1, db } = catalog();
    const hr = databases.manage({ name: 'HR', familyGuid: 'fam-hr', primaryServerId: s1.id });
    insertFile(db, s1, 'FULL', 100, 200, 2);
    const salesNewest = insertFile(db, s1, 'LOG', 200, 300, 1);
    const salesGone = insertFile(db, s1, 'LOG', 300, 400, 0);
    backups.markStatus(salesGone.id, 'missing');
    const hrNewest = insertFile(hr, s1, 'DIFF', 100, 150, 0.5);

    //SUT
    const probes = backups.newestPresent(3);

    assert.deepEqual(probes, [hrNewest.rel_path, salesNewest.rel_path]);
    assert.deepEqual(backups.newestPresent(1), [hrNewest.rel_path]);
});

test('restore: "unknown" never marks a file missing; a real "no" does', async () => {
    //SETUP
    const { s1, db } = catalog();
    const f = insertFile(db, s1, 'LOG', 100, 200, 0);

    //SUT
    fakeServers({}, []);
    const unknown = await confirmOnDisk(f, { attempts: 2, delayMs: 0 });
    const statusAfterUnknown = backups.get(f.id).file_status;
    const unknownAgain = await fileOnDisk(f);
    fakeServers({ [s1.id]: [{ file_exists: false, folder_exists: true }] }, [{ id: s1.id, name: 'sql1' }]);
    const missing = await confirmOnDisk(backups.get(f.id), { attempts: 2, delayMs: 0 });
    const statusAfterNo = backups.get(f.id).file_status;
    fakeServers({ [s1.id]: [{ file_exists: true }] }, [{ id: s1.id, name: 'sql1' }]);
    const back = await fileOnDisk(backups.get(f.id));

    assert.equal(unknown, 'unknown');
    assert.equal(statusAfterUnknown, 'present');
    assert.equal(unknownAgain, 'unknown');
    assert.equal(missing, false);
    assert.equal(statusAfterNo, 'missing');
    assert.equal(back, true);
    assert.equal(backups.get(f.id).file_status, 'present');
});

test('restore: a lone server that sees neither the file nor its folder never marks the file missing', async () => {
    //SETUP
    const { s1, db } = catalog();
    const f = insertFile(db, s1, 'LOG', 100, 200, 0);
    fakeServers({ [s1.id]: [{ file_exists: false, folder_exists: false }] }, [{ id: s1.id, name: 'sql1' }]);

    //SUT
    const confirmed = await confirmOnDisk(f, { attempts: 2, delayMs: 0 });
    const checked = await fileOnDisk(f);

    assert.equal(confirmed, 'unknown');
    assert.equal(checked, 'unknown');
    assert.equal(backups.get(f.id).file_status, 'present');
});

/** A server whose folders hold `names` (null: it does not see the folders); records the procedures called. */
function fakeFolders(server, names) {
    const calls = [];
    sqlShare._setForTests({
        candidates: () => [server],
        run: async (serverId, c) => {
            const proc = /mostly_on\.(\w+)/.exec(c.text)[1];
            const rel = c.params.rel.value;
            calls.push([proc, rel]);
            if (proc === 'list_folder') {
                if (!names) throw Object.assign(new Error('This SQL Server does not see the folder'), { number: 50066 });
                return { recordset: names.map((name) => ({ name, is_directory: false })) };
            }
            return { recordset: [{ file_exists: !!names?.includes(rel.split('/').at(-1)), folder_exists: !!names }] };
        },
    });
    return calls;
}

test('refreshFileStatus: one listing per folder, and only a file it does not show is checked on its own', async () => {
    //SETUP
    const { s1, db } = catalog();
    const logs = [1, 2, 3, 4].map((n) => insertFile(db, s1, 'LOG', n * 100, n * 100 + 100, 0));
    const name = (f) => f.rel_path.split('/').at(-1);
    backups.markStatus(logs[1].id, 'missing');
    backups.markStatus(logs[3].id, 'deleted');
    const calls = fakeFolders({ id: s1.id, name: 'sql1' }, [name(logs[0]), name(logs[1])]);

    //SUT
    await refreshFileStatus(backups.all(db.id));

    assert.deepEqual(calls, [
        ['list_folder', 'Sales/LOG'],
        ['file_info', logs[2].rel_path],
    ]);
    assert.deepEqual(
        logs.map((f) => backups.get(f.id).file_status),
        ['present', 'present', 'missing', 'deleted'],
    );
});

test('refreshFileStatus: a folder no server sees changes nothing', async () => {
    //SETUP
    const { s1, db } = catalog();
    const f = insertFile(db, s1, 'LOG', 100, 200, 0);
    const calls = fakeFolders({ id: s1.id, name: 'sql1' }, null);

    //SUT
    await refreshFileStatus(backups.all(db.id));

    assert.equal(backups.get(f.id).file_status, 'present');
    assert.equal(calls.length, 1);
});

test('retention: stops between files while a failover waits for the database', async () => {
    //SETUP
    const { s1, db } = catalog();
    const old = [90, 80, 70].map((days, i) => insertFile(db, s1, 'FULL', 100 + i * 10, 105 + i * 10, days));
    insertFile(db, s1, 'FULL', 300, 310, 1);
    let failover = null;
    let deletes = 0;
    sqlShare._setForTests({
        candidates: () => [{ id: s1.id, name: 'sql1' }],
        run: async () => {
            deletes++;
            failover ??= locks.acquire(db.id, 'exclusive', { timeoutMs: 5000 }); // asked for during the first delete
            return { recordset: [{ outcome: 'deleted' }] };
        },
    });

    //SUT
    const result = await applyToDatabase(db);
    const release = await failover;
    release();

    assert.equal(deletes, 1);
    assert.equal(result.deleted.length, 1);
    assert.equal(result.gaveWay.length, 2);
    assert.deepEqual(result.postponed, []);
    assert.equal(old.filter((f) => backups.get(f.id).file_status === 'present').length, 2, 'the rest waits for the next run');
});

test('retention: a file no server could delete stays present and is reported as postponed', async () => {
    //SETUP
    const { s1, db } = catalog();
    const old = insertFile(db, s1, 'FULL', 100, 110, 90);
    insertFile(db, s1, 'FULL', 300, 310, 1);
    fakeServers({}, []);

    //SUT
    const postponed = await applyToDatabase(db);
    const statusAfterPostponed = backups.get(old.id).file_status;
    fakeServers({ [s1.id]: [{ outcome: 'deleted' }] }, [{ id: s1.id, name: 'sql1' }]);
    const deleted = await applyToDatabase(db);

    assert.equal(postponed.blocked, null);
    assert.deepEqual(postponed.postponed, [old.rel_path]);
    assert.deepEqual(postponed.deleted, []);
    assert.equal(statusAfterPostponed, 'present');
    assert.equal(backups.get(old.id).file_status, 'deleted', 'the second run deleted it');
    assert.deepEqual(
        deleted.deleted.map((d) => [d.id, d.outcome]),
        [[old.id, 'deleted']],
    );
    assert.deepEqual(deleted.postponed, []);
});
