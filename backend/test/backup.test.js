// Backups: snapshot, prune to BACKUP_KEEP_LAST, and the due check behind auto-backup.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'manafolio-backup-'));
process.env.DB_PATH = path.join(directory, 'test.db');
process.env.BACKUP_KEEP_LAST = '-1';
const db = require('../src/db');
const backup = require('../src/backup');
const { generateSession } = require('../src/utils/authHelpers');
let server;

async function main() {
  await db.initDb();
  assert.deepStrictEqual(backup.listBackups(), []);
  fs.mkdirSync(backup.BACKUP_DIR);
  const filePath = file => path.join(backup.BACKUP_DIR, file);
  const historical = 'test.previous.2025-01-01T00-00-00-000Z.bak';
  const unrelated = [historical, 'manual.bak', 'test.manual.bak', 'test.2025-02-30T00-00-00-000Z.bak'];
  for (const file of unrelated) fs.writeFileSync(filePath(file), 'preserved');
  const folder = 'test.2025-01-01T00-00-00-001Z.bak';
  const link = 'test.2025-01-01T00-00-00-002Z.bak';
  fs.mkdirSync(filePath(folder));
  if (process.platform !== 'win32') fs.symlinkSync(filePath(historical), filePath(link));
  assert.deepStrictEqual(backup.listBackups().map(b => b.file), [historical]);
  const before = fs.readdirSync(backup.BACKUP_DIR).sort();
  const run = db.run;
  db.run = async (...args) => {
    await run(...args);
    assert.deepStrictEqual(backup.listBackups().map(b => b.file), [historical], 'unpublished snapshot is not downloadable');
    throw new Error('Interrupted snapshot');
  };
  try {
    await assert.rejects(backup.createBackup(), /Interrupted snapshot/);
  } finally {
    db.run = run;
  }
  assert.deepStrictEqual(fs.readdirSync(backup.BACKUP_DIR).sort(), before);
  const first = await backup.backupIfDue(24);
  assert.ok(first.size > 0);
  process.env.BACKUP_KEEP_LAST = '2';
  assert.strictEqual(path.dirname(path.join(backup.BACKUP_DIR, first.file)), path.join(directory, 'backups'));
  assert.strictEqual(await backup.backupIfDue(24), null, 'a recent backup is not repeated, whatever the uptime');
  assert.strictEqual(backup.listBackups().length, 2);

  // An old newest backup is due again; pruning keeps only the newest two.
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  fs.utimesSync(path.join(backup.BACKUP_DIR, first.file), old, old);
  const second = await backup.backupIfDue(24);
  assert.ok(second && second.file !== first.file);
  const previous = 'test.2025-01-01T00-00-00-003Z.bak';
  fs.renameSync(filePath(second.file), filePath(previous));
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  fs.utimesSync(filePath(previous), yesterday, yesterday);
  const third = await backup.createBackup();
  assert.deepStrictEqual(backup.listBackups().map(b => b.file).sort(), [third.file, previous, historical].sort());
  for (const file of unrelated) assert.strictEqual(fs.readFileSync(filePath(file), 'utf8'), 'preserved');
  assert(fs.statSync(filePath(folder)).isDirectory());
  if (process.platform !== 'win32') assert(fs.lstatSync(filePath(link)).isSymbolicLink());

  const snapshots = await Promise.all([backup.createBackup(), backup.createBackup()]);
  assert.notEqual(snapshots[0].file, snapshots[1].file, 'concurrent requests publish distinct snapshots');
  assert.deepStrictEqual(backup.listBackups('test').map(b => b.file).sort(), snapshots.map(b => b.file).sort());

  const { lastID } = await db.run(`INSERT INTO users (username, password_hash, role, share_token)
    VALUES ('operator', 'unused', 'admin', 'operator-share')`);
  const token = await generateSession(lastID);
  const app = express();
  app.use('/api/admin', require('../src/routes/admin'));
  server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const download = file => fetch(`http://127.0.0.1:${server.address().port}/api/admin/backups/${encodeURIComponent(file)}/download`,
    { headers: { Authorization: `Bearer ${token}` } });
  assert.strictEqual(await (await download(historical)).text(), 'preserved', 'previous database snapshots remain downloadable');
  for (const file of [folder, link, 'manual.bak', `../${historical}`]) assert.strictEqual((await download(file)).status, 404);
  console.log('backup.test.js: snapshot, due check and pruning passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await new Promise(resolve => db.dbConnection.close(resolve));
  fs.rmSync(directory, { recursive: true, force: true });
});
