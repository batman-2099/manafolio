const assert = require('assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const express = require('express');

async function main() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'manafolio-admin-lifecycle-'));
  process.env.DB_PATH = path.join(directory, 'test.db');
  process.env.DEFAULT_ADMIN_PASSWORD = 'admin-lifecycle-password';
  const db = require('../src/db');
  const codex = require('../src/codexDeckClient');
  const { generateSession, verifyPassword } = require('../src/utils/authHelpers');
  const spawn = childProcess.spawn;
  const rm = fs.rm;
  let server;
  try {
    await db.initDb();
    const owner = await db.get("SELECT * FROM users WHERE username = 'admin'");
    const member = await db.run(`INSERT INTO users (username, password_hash, role, share_token)
      VALUES ('member', ?, 'member', 'member-share')`, [db.hashPassword('member-password')]);
    const memberId = member.lastID;
    let token = await generateSession(owner.id);
    const otherOwnerToken = await generateSession(owner.id);
    const memberTokens = [await generateSession(memberId), await generateSession(memberId)];
    const app = express();
    app.use(express.json());
    app.use('/api/admin', require('../src/routes/admin'));
    app.use('/api/auth', require('../src/routes/auth'));
    app.use('/api/shared', require('../src/routes/shared'));
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const request = (method, id, body) => fetch(`http://127.0.0.1:${server.address().port}/api/admin/users/${id}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const me = session => fetch(`http://127.0.0.1:${server.address().port}/api/auth/me`, {
      headers: { Authorization: `Bearer ${session}` },
    });
    const login = (username, password) => fetch(`http://127.0.0.1:${server.address().port}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const signup = { username: ' NEW-Admin ', password: 'new-admin-password', role: 'admin' };
    assert.strictEqual((await request('POST', '', { ...signup, role: 'invalid' })).status, 400);
    assert.strictEqual((await request('POST', '', signup)).status, 201);
    assert.strictEqual((await request('POST', '', { ...signup, username: 'new-admin' })).status, 400);
    assert.deepStrictEqual(await db.get(`SELECT role, share_enabled FROM users WHERE username = 'new-admin'`),
      { role: 'admin', share_enabled: 0 });
    await db.run(`INSERT INTO card_cache (id, name, set_id, game, price_trend, price_normal, price_holofoil)
      VALUES ('owned-lea', 'Owned Alpha card', 'lea', 'mtg', 4, 5, 7)`);
    const { lastID: locationId } = await db.run(
      "INSERT INTO locations (name, type, user_id) VALUES ('Real collection', 'Binder', ?)", [owner.id]);
    await db.run(`INSERT INTO collection (card_id, user_id, quantity, location_id, notes)
      VALUES ('owned-lea', ?, 3, ?, 'Keep this real collection entry')`, [owner.id, locationId]);
    await db.run(`INSERT INTO collection (card_id, user_id, quantity, list_type, printing, market_value)
      VALUES ('owned-lea', ?, 2, 'collection', 'Normal', 12),
             ('owned-lea', ?, 1, 'collection', 'Holofoil', NULL),
             ('owned-lea', ?, 1, 'collection', 'Normal', NULL),
             ('owned-lea', ?, 3, 'graveyard', 'Normal', 100)`, [memberId, memberId, memberId, memberId]);
    await db.run('UPDATE users SET share_enabled = 1 WHERE id = ?', [memberId]);
    const users = await (await request('GET', '')).json();
    assert.deepStrictEqual(users.map(u => [u.username, u.total_cards, u.unique_cards, u.total_value]),
      [['admin', 3, 1, 15], ['member', 4, 1, 36], ['new-admin', 0, 0, 0]]);
    const share = await (await fetch(`http://127.0.0.1:${server.address().port}/api/shared/member-share`)).json();
    assert.deepStrictEqual(share.stats.summary, { totalCards: 4, uniqueCards: 1, totalValue: 36 });
    const collectionBeforeSeed = await db.all('SELECT * FROM collection ORDER BY id');
    const locationsBeforeSeed = await db.all('SELECT * FROM locations ORDER BY id');
    const seedResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/seed-cards`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    });
    assert.strictEqual(seedResponse.status, 404, 'production admin API must not expose collection seeding');
    assert.deepStrictEqual(await db.all('SELECT * FROM collection ORDER BY id'), collectionBeforeSeed,
      'a seed request must not replace real administrator entries from former seed sets');
    assert.deepStrictEqual(await db.all('SELECT * FROM locations ORDER BY id'), locationsBeforeSeed);
    const sessionsBefore = await db.all('SELECT * FROM sessions ORDER BY token');
    const before = await db.get('SELECT * FROM users WHERE id = ?', [memberId]);
    assert.strictEqual((await request('PUT', memberId, { password: 'replacement-password', role: 'invalid' })).status, 400);
    assert.deepStrictEqual(await db.get('SELECT * FROM users WHERE id = ?', [memberId]), before);
    assert.strictEqual((await request('PUT', owner.id, { password: 'replacement-password', role: 'member' })).status, 400);
    assert.deepStrictEqual(await db.get('SELECT * FROM users WHERE id = ?', [owner.id]), owner,
      'a refused self-demotion must not change the password');
    // The self-protection guard reads the id as SQLite will: '10e-1' is this owner's row.
    const ownId = `${owner.id}0e-1`;
    assert.strictEqual((await request('PUT', ownId, { role: 'member' })).status, 400);
    assert.strictEqual((await request('DELETE', ownId)).status, 400);
    assert.deepStrictEqual(await db.get('SELECT * FROM users WHERE id = ?', [owner.id]), owner);
    // Members never reach the admin surface.
    assert.strictEqual((await fetch(`http://127.0.0.1:${server.address().port}/api/admin/users`, {
      headers: { Authorization: `Bearer ${memberTokens[0]}` },
    })).status, 403);
    for (const password of [null, 12345678, {}, 'short']) {
      assert.strictEqual((await request('PUT', memberId, { password, role: 'admin' })).status, 400);
      assert.deepStrictEqual(await db.get('SELECT * FROM users WHERE id = ?', [memberId]), before);
    }
    assert.deepStrictEqual(await db.all('SELECT * FROM sessions ORDER BY token'), sessionsBefore,
      'invalid edits must preserve every session');
    await db.run(`CREATE TRIGGER reject_role BEFORE UPDATE OF role ON users
      BEGIN SELECT RAISE(ABORT, 'role storage failure fixture'); END`);
    assert.strictEqual((await request('PUT', memberId, { password: 'replacement-password', role: 'admin' })).status, 500);
    assert.deepStrictEqual(await db.get('SELECT * FROM users WHERE id = ?', [memberId]), before,
      'a failed role write must not leave a changed password');
    await db.run('DROP TRIGGER reject_role');
    assert.deepStrictEqual(await db.all('SELECT * FROM sessions ORDER BY token'), sessionsBefore);
    await db.run(`CREATE TRIGGER reject_session_delete BEFORE DELETE ON sessions
      BEGIN SELECT RAISE(ABORT, 'session deletion failure fixture'); END`);
    assert.strictEqual((await request('PUT', memberId, { password: 'replacement-password', role: 'admin' })).status, 500);
    assert.deepStrictEqual(await db.get('SELECT * FROM users WHERE id = ?', [memberId]), before,
      'failed session revocation must roll back both password and role');
    assert.deepStrictEqual(await db.all('SELECT * FROM sessions ORDER BY token'), sessionsBefore);
    assert.strictEqual((await request('PUT', memberId, { role: 'admin' })).status, 200,
      'role-only edits must not attempt to revoke sessions');
    assert.strictEqual((await request('PUT', memberId, { role: 'member' })).status, 200);
    assert.deepStrictEqual(await db.get('SELECT * FROM users WHERE id = ?', [memberId]), before);
    assert.deepStrictEqual(await db.all('SELECT * FROM sessions ORDER BY token'), sessionsBefore);
    for (const session of memberTokens) assert.strictEqual((await me(session)).status, 200);
    await db.run('DROP TRIGGER reject_session_delete');
    assert.strictEqual((await request('PUT', memberId, { password: 'replacement-password', role: 'admin' })).status, 200);
    const updated = await db.get('SELECT * FROM users WHERE id = ?', [memberId]);
    assert.strictEqual(updated.role, 'admin');
    assert.strictEqual(verifyPassword('replacement-password', updated.password_hash), true);
    assert.strictEqual(verifyPassword('member-password', updated.password_hash), false);
    assert.strictEqual(await db.get('SELECT user_id FROM sessions WHERE user_id = ?', [memberId]), undefined);
    for (const session of memberTokens) assert.strictEqual((await me(session)).status, 401);
    for (const session of [token, otherOwnerToken]) assert.strictEqual((await me(session)).status, 200,
      'resetting another account must preserve the administrator sessions');
    assert.strictEqual((await login('member', 'member-password')).status, 401);
    const memberLogin = await login('member', 'replacement-password');
    assert.strictEqual(memberLogin.status, 200);
    const newMemberToken = (await memberLogin.json()).token;
    assert.strictEqual((await me(newMemberToken)).status, 200);

    const home = path.join(directory, 'codex', String(memberId));
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(path.join(home, 'auth.json'), '{"fixture":"not-a-real-token"}');
    childProcess.spawn = () => { throw new Error('Administrative deletion must not start Codex'); };
    fs.rm = async (target, options) => {
      if (target === home) throw Object.assign(new Error('credential removal failure fixture'), { code: 'EACCES' });
      return rm(target, options);
    };
    assert.strictEqual((await request('DELETE', memberId)).status, 500, 'failed credential removal must not report successful deletion');
    assert.deepStrictEqual(await db.get('SELECT * FROM users WHERE id = ?', [memberId]), updated);
    assert.ok(await db.get('SELECT user_id FROM sessions WHERE user_id = ?', [memberId]));
    assert.strictEqual(await fs.readFile(path.join(home, 'auth.json'), 'utf8'), '{"fixture":"not-a-real-token"}');
    fs.rm = rm;
    assert.strictEqual((await request('DELETE', memberId)).status, 200);
    assert.strictEqual(await db.get('SELECT id FROM users WHERE id = ?', [memberId]), undefined);
    assert.strictEqual(await db.get('SELECT user_id FROM sessions WHERE user_id = ?', [memberId]), undefined);
    await assert.rejects(fs.stat(home), error => error.code === 'ENOENT');
    await assert.rejects(codex.account(memberId), error => error.status === 410,
      'a request authenticated before deletion cannot recreate account storage');
    assert.deepStrictEqual(await db.get('SELECT * FROM users WHERE id = ?', [owner.id]), owner);
    assert.strictEqual((await request('PUT', owner.id, { password: 'owner-reset-password' })).status, 200);
    for (const session of [token, otherOwnerToken]) assert.strictEqual((await me(session)).status, 401,
      'an admin self-reset must revoke even the bearer that performed the reset');
    assert.strictEqual((await request('PUT', owner.id, { role: 'admin' })).status, 401);
    assert.strictEqual((await login('admin', 'admin-lifecycle-password')).status, 401);
    const ownerLogin = await login('admin', 'owner-reset-password');
    assert.strictEqual(ownerLogin.status, 200);
    token = (await ownerLogin.json()).token;
    assert.strictEqual((await request('PUT', owner.id, { role: 'admin' })).status, 200);
    console.log('Admin update atomicity and local-only Codex account disposal checks passed.');
  } finally {
    childProcess.spawn = spawn;
    fs.rm = rm;
    await codex.shutdown();
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await new Promise((resolve, reject) => db.dbConnection.close(error => error ? reject(error) : resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
