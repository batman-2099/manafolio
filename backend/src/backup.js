const fs = require('fs');
const path = require('path');
const db = require('./db');

// VACUUM INTO writes a consistent snapshot of the live DB (incl. WAL) to a new
// file with no locking issues, even while the server is serving requests.

const BACKUP_DIR = path.join(path.dirname(db.dbPath), 'backups');
const DB_STEM = path.basename(db.dbPath, '.db');
const KEEP_LAST = parseInt(process.env.BACKUP_KEEP_LAST, 10) || 10;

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
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

// Create a snapshot, prune to the newest KEEP_LAST. Returns the new file's meta.
async function createBackup() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(BACKUP_DIR, `${DB_STEM}.${stamp}.bak`);
  await db.run(`VACUUM INTO ?`, [dest]);

  for (const b of listBackups(DB_STEM).slice(KEEP_LAST)) {
    fs.unlinkSync(path.join(BACKUP_DIR, b.file));
  }

  const st = fs.statSync(dest);
  return { file: path.basename(dest), size: st.size, created_at: st.mtime.toISOString() };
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
  console.log(`Auto-backup enabled: every ${hours}h, keeping newest ${KEEP_LAST}.`);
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
