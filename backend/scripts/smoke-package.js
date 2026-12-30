// Exercise a disposable archive tree or the macOS package's read-only server.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

async function waitForHealth(child) {
  const exited = new AbortController();
  child.once('exit', (code, signal) => exited.abort(new Error(`Server exited before readiness (${signal || code})`)));
  const signal = AbortSignal.any([exited.signal, AbortSignal.timeout(120000)]);
  const [message] = await once(child, 'message', { signal });
  assert.equal(message?.type, 'listening');
  const { port } = message;
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid server port');
  for (;;) {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal, redirect: 'error' });
    assert.equal(response.headers.get('x-app-name'), 'Manafolio', 'Unexpected X-App-Name');
    const body = await response.json();
    signal.throwIfAborted();
    if (response.status === 200) {
      assert.deepEqual(body, { status: 'ok' });
      return port;
    }
    assert.equal(response.status, 503);
    assert.equal(body.status, 'db_initializing');
    await delay(100, undefined, { signal });
  }
}

async function main() {
  const image = path.resolve(process.argv[2]);
  const archive = process.argv[3] === '--archive';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manafolio-package-'));
  const data = archive ? path.join(path.dirname(image), 'app', 'backend', 'database')
    : path.join(root, 'Library', 'Application Support', 'Manafolio');
  const env = { ...process.env, HOME: root };
  for (const key of ['DB_PATH', 'CV_MODEL_DIR', 'PORT', 'HTTPS_PORT', 'DEFAULT_ADMIN_PASSWORD',
    'MANAFOLIO_MAC_APP', 'MANAFOLIO_WINDOWS_APP', 'MANAFOLIO_LINUX_APP']) delete env[key];
  const config = 'PORT=0\nHTTPS_PORT=\nCATALOG_AUTO_UPDATE=0\nBACKUP_INTERVAL_HOURS=0\n';
  try {
    if (archive) {
      // A shell inherited from another AppImage must not redirect archive storage.
      Object.assign(env, { APPIMAGE: path.join(root, 'other.AppImage'), XDG_DATA_HOME: root,
        PORT: '0', HTTPS_PORT: '', CATALOG_AUTO_UPDATE: '0', BACKUP_INTERVAL_HOURS: '0' });
    } else {
      env.MANAFOLIO_MAC_APP = '1';
      await fs.mkdir(data, { recursive: true });
    }
    for (let run = 0; run < (archive ? 1 : 2); run++) {
      if (!archive) await fs.writeFile(path.join(data, '.env'), config + (run === 0 ? 'DEFAULT_ADMIN_PASSWORD=Package-smoke-only-7291\n' : ''));
      const child = spawn(image, [], { env, cwd: root, windowsHide: true, detached: !archive, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      const closed = new Promise(resolve => child.once('close', resolve));
      try {
        const port = await waitForHealth(child);
        const base = `http://127.0.0.1:${port}`;
        const auth = await (await fetch(`${base}/api/auth/config`)).json();
        assert.equal(auth.setupRequired, archive, archive ? 'Fresh archive must require setup' : 'Owner must survive restart without bootstrap credentials');
        const page = await fetch(base);
        assert.equal(page.status, 200);
        assert.match(await page.text(), /<html/i);
        const database = await fs.readFile(path.join(data, 'manafolio.db'));
        assert.equal(database.subarray(0, 15).toString(), 'SQLite format 3');
        if (!archive) assert.ok((await fs.stat(path.join(data, 'models'))).isDirectory());
        assert.ok(child.exitCode === null && child.signalCode === null, 'Packaged server exited during smoke test');
      } finally {
        const stop = signal => {
          if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
          if (archive) child.kill(signal);
          else process.kill(-child.pid, signal);
        };
        stop('SIGTERM');
        const kill = setTimeout(() => stop('SIGKILL'), 5000);
        await closed;
        clearTimeout(kill);
      }
    }
    console.log(archive ? 'PASS: Archive serves Manafolio API/frontend with its own database.'
      : 'PASS: Package serves API/frontend, loads user configuration, and retains its owner/database across restart.');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

module.exports = { waitForHealth };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
