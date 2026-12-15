const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');
const { once } = require('events');
const { spawnServer, waitForServer, stopServer } = require('./server-helper');

// Isolated temp DB and unique port
const tmpDb = path.join(os.tmpdir(), `manafolio-cross-test-${process.pid}.db`);
process.env.DB_PATH = tmpDb;

const projectRoot = path.join(__dirname, '../../../');
const db = require('../../src/db');

async function runTests() {
  // Start server preloading scryfall-mock.js
  const mockScript = path.join(__dirname, 'scryfall-mock.js');
  const serverScript = path.join(projectRoot, 'backend/src/server.js');
  const server = spawnServer(['-r', mockScript, serverScript], {
    env: {
      ...process.env,
      DB_PATH: tmpDb,
      DEFAULT_ADMIN_PASSWORD: 'test-admin-password',
      MOCK_SCRYFALL_HEADERS: 'true'
    }
  });

  try {
    const port = await waitForServer(server);
    const { id: adminId } = await db.get("SELECT id FROM users WHERE username = 'admin'");

    // Insert a valid session token for authentication
    const token = 'test-token-123';
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 1);
    await db.run(
      `INSERT OR REPLACE INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)`,
      [token, adminId, expiresAt.toISOString()]
    );

    const authHeaders = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    };

    // F5-TC1: Verify that Scryfall API calls include user-agent headers containing Manafolio
    try {
      const [observed, searchRes] = await Promise.all([
        once(server, 'message', { signal: AbortSignal.timeout(5000) }),
        fetch(`http://localhost:${port}/api/search?game=mtg&name=Lotus`, { headers: authHeaders })
      ]);
      assert.match(observed[0].scryfallUserAgent, /Manafolio/);
      assert.strictEqual(searchRes.status, 200);
      const data = await searchRes.json();
      assert.ok(data.length > 0, 'Should return searched cards');
      console.log('PASS: F5-TC1');
    } catch (err) {
      console.error('FAIL: F5-TC1 -', err.message);
      throw err;
    }

    // F5-TC2: Verify that adding a Scryfall-fetched MTG card to collection writes 'mtg' to game column
    try {
      // Use the printing fetched by F5-TC1.
      const addRes = await fetch(`http://localhost:${port}/api/collection`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          card_id: 'mtg-lea-232',
          quantity: 1,
          condition: 'Near Mint',
          printing: 'Normal',
          language: 'English',
          purchase_price: 10000.0,
          location_id: null
        })
      });
      assert.strictEqual(addRes.status, 200);
      
      const saved = await db.get(`SELECT * FROM collection WHERE card_id = ?`, ['mtg-lea-232']);
      assert.ok(saved, 'Card must be saved in collection');
      assert.strictEqual(saved.game, 'mtg');
      console.log('PASS: F5-TC2');
    } catch (err) {
      console.error('FAIL: F5-TC2 -', err.message);
      throw err;
    }

    // F5-TC3: Verify a set/number code triggers Scryfall search & auto-adds match to compartment
    try {
      // 1. Setup Location & Compartment
      const locId = (await db.run(
        `INSERT INTO locations (name, type, user_id) VALUES (?, ?, ?)`,
        ['Scanner Binder', 'Binder', adminId]
      )).lastID;
      const compId = (await db.run(
        `INSERT INTO compartments (location_id, idx, capacity) VALUES (?, ?, ?)`,
        [locId, 1, 9]
      )).lastID;

      // 2. A parsed set and number triggering search
      const scanSet = 'LEA';
      const scanNumber = '232';
      const searchRes = await fetch(`http://localhost:${port}/api/search?game=mtg&set=${scanSet}&number=${scanNumber}`, { headers: authHeaders });
      assert.strictEqual(searchRes.status, 200);
      const searchData = await searchRes.json();
      assert.ok(searchData.length > 0);
      
      const matchedCard = searchData[0];
      assert.strictEqual(matchedCard.id, 'mtg-lea-232');

      // 3. Simulate auto-adding matching card to the location
      const addRes = await fetch(`http://localhost:${port}/api/collection`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          card_id: matchedCard.id,
          quantity: 1,
          condition: 'Near Mint',
          printing: 'Normal',
          language: 'English',
          purchase_price: 10000.0,
          location_id: locId
        })
      });
      assert.strictEqual(addRes.status, 200);

      const checkCollection = await db.get(
        `SELECT * FROM collection WHERE card_id = ? AND location_id = ? AND compartment_id IS NOT NULL`,
        [matchedCard.id, locId]
      );
      assert.ok(checkCollection, 'Card must be filed under recommended compartment');
      console.log('PASS: F5-TC3');
    } catch (err) {
      console.error('FAIL: F5-TC3 -', err.message);
      throw err;
    }

    // F5-TC4: Verify that updating sorting rules to MTG WUBRG rebalances positions
    try {
      const locId = (await db.run(
        `INSERT INTO locations (name, type, user_id) VALUES (?, ?, ?)`,
        ['Sort Binder', 'Binder', adminId]
      )).lastID;
      const compId = (await db.run(
        `INSERT INTO compartments (location_id, idx, capacity) VALUES (?, ?, ?)`,
        [locId, 1, 9]
      )).lastID;

      for (const [index, color] of ['G', 'R', 'B', 'U', 'W'].entries()) {
        await db.run('INSERT INTO card_cache (id, name, game, types) VALUES (?, ?, ?, ?)',
          [`mtg-${color}`, color, 'mtg', JSON.stringify([color])]);
        await db.run(`INSERT INTO collection (card_id, quantity, location_id, compartment_id, position, user_id)
          VALUES (?, ?, ?, ?, ?, ?)`, [`mtg-${color}`, color === 'W' ? 2 : 1, locId, compId, (index + 1) * 1000, adminId]);
      }
      await db.run(`INSERT INTO collection (card_id, quantity, location_id, compartment_id, position, user_id)
        VALUES ('mtg-W', 1, ?, ?, 7000, ?)`, [locId, compId, adminId]);
      const url = `http://localhost:${port}/api/locations/${locId}`;
      for (const stacking of [false, true]) {
        const update = await fetch(url, {
          method: 'PUT', headers: authHeaders,
          body: JSON.stringify({ sort_order: JSON.stringify([{ by: 'color', dir: 'asc' }]), allow_stacking: stacking })
        });
        assert.strictEqual(update.status, 200);
        const resort = await fetch(`${url}/resort`, { method: 'POST', headers: authHeaders, body: '{}' });
        assert.strictEqual(resort.status, 200);
        const rows = await db.all('SELECT card_id, position FROM collection WHERE compartment_id = ? ORDER BY position, id', [compId]);
        assert.deepStrictEqual(rows.map(row => row.card_id), ['mtg-W', 'mtg-W', 'mtg-U', 'mtg-B', 'mtg-R', 'mtg-G']);
        assert.deepStrictEqual(rows.map(row => row.position), stacking
          ? [1000, 1000, 2000, 3000, 4000, 5000]
          : [1000, 3000, 4000, 5000, 6000, 7000]);
      }
      console.log('PASS: F5-TC4');
    } catch (err) {
      console.error('FAIL: F5-TC4 -', err.message);
      throw err;
    }

  } finally {
    await stopServer(server);
    try {
      await new Promise(resolve => {
        db.dbConnection.close(() => resolve());
      });
    } catch {}
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(tmpDb + suffix); } catch {}
    }
  }
}

runTests()
  .then(() => {
    process.exit(0);
  })
  .catch(err => {
    console.error(err);
    process.exit(1);
  });
