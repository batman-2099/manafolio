const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const db = require('./db');

// VACUUM INTO writes a consistent snapshot of the live DB (incl. WAL) to a new
// file with no locking issues, even while the server is serving requests.

const BACKUP_DIR = path.join(path.dirname(db.dbPath), 'backups');
const DB_STEM = path.basename(db.dbPath, '.db');

function retention() {
  const count = Number(process.env.BACKUP_KEEP_LAST);
  return Number.isSafeInteger(count) && count > 0 ? count : 10;
}

// A previous database name is valid for recovery, never for automatic retention.
function backupInfo(file, stem) {
  const match = /^([^/\\\0]+)\.(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)\.bak$/.exec(file);
  if (!match || (stem !== undefined && match[1] !== stem)) return null;
  const iso = `${match[2]}:${match[3]}:${match[4]}.${match[5]}`;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== iso) return null;

  const st = fs.lstatSync(path.join(BACKUP_DIR, file), { throwIfNoEntry: false });
  if (!st?.isFile()) return null;
  return { file, size: st.size, created_at: st.mtime.toISOString() };
}

function listBackups(stem) {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR)
    .map(file => backupInfo(file, stem))
    .filter(Boolean)
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.file.localeCompare(a.file));
}

async function createBackup() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  // Only completed snapshots count toward scheduling, downloads and retention.
  const staging = path.join(BACKUP_DIR, `${DB_STEM}.${randomUUID()}.tmp`);
  let file;
  try {
    await db.run('VACUUM INTO ?', [staging]);
    let time = Date.now();
    do {
      const stamp = new Date(time++).toISOString().replace(/[:.]/g, '-');
      file = `${DB_STEM}.${stamp}.bak`;
    } while (fs.existsSync(path.join(BACKUP_DIR, file)));
    fs.renameSync(staging, path.join(BACKUP_DIR, file));
  } catch (error) {
    fs.rmSync(staging, { force: true });
    throw error;
  }
  for (const b of listBackups(DB_STEM).filter(b => b.file !== file).slice(retention() - 1)) {
    fs.unlinkSync(path.join(BACKUP_DIR, b.file));
  }
  return backupInfo(file);
}

// Snapshot unless the newest backup is younger than `hours`. Judged from the files
// rather than from process uptime, so a restart neither skips nor repeats one.
async function backupIfDue(hours) {
  const [newest] = listBackups(DB_STEM);
  if (newest && Date.now() - Date.parse(newest.created_at) < hours * 60 * 60 * 1000) return null;
  return createBackup();
}

// Start a periodic auto-backup. Interval from BACKUP_INTERVAL_HOURS (default 24);
// set to 0 to disable. Returns the timer, or null when disabled.
function startAutoBackup() {
  const hours = process.env.BACKUP_INTERVAL_HOURS === undefined
    ? 24
    : parseFloat(process.env.BACKUP_INTERVAL_HOURS);
  if (!hours || hours <= 0) {
    console.log('Auto-backup disabled (BACKUP_INTERVAL_HOURS=0).');
    return null;
  }
  console.log(`Auto-backup enabled: every ${hours}h, keeping newest ${retention()}.`);
  // Hourly tick (sooner for sub-hour intervals): a long interval would overflow
  // the 32-bit timer, and one counted from boot never fires on daily restarts.
  return setInterval(async () => {
    try {
      const b = await backupIfDue(hours);
      if (b) console.log(`Auto-backup created: ${b.file} (${b.size} bytes).`);
    } catch (err) {
      console.error('Auto-backup failed:', err);
    }
  }, Math.min(hours, 1) * 60 * 60 * 1000);
}

module.exports = { BACKUP_DIR, backupInfo, listBackups, createBackup, backupIfDue, startAutoBackup };
