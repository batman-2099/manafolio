const assert = require('assert');
const express = require('express');

process.env.DB_PATH = ':memory:';
process.env.DEFAULT_ADMIN_PASSWORD = 'test-admin-password';
const db = require('../src/db');
const router = require('../src/routes/collection');

async function main() {
  let server;
  try {
    await db.initDb();
    await db.run(`INSERT INTO users (id, username, password_hash, share_token) VALUES (2, 'other', 'unused', 'other')`);
    await db.run(`INSERT INTO card_cache (id, name, game, language, price_trend) VALUES
      ('a', 'Alpha', 'mtg', 'English', 4), ('b', 'Beta', 'mtg', 'English', 5),
      ('front', 'Front', 'mtg', 'English', 0), ('back', 'Back', 'mtg', 'English', 0)`);
    await db.run(`INSERT INTO decks (id, name, user_id, checked_out) VALUES
      (1, 'Draft', 1, 0), (2, 'Checked out', 1, 1), (3, 'Other', 2, 0)`);
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = { id: 1 }; next(); });
    app.use(router);
    server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    async function request(path, method, body, status = 200) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/collection${path}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      const data = await response.json();
      assert.strictEqual(response.status, status, JSON.stringify({ path, body, data }));
      return data;
    }
    const bulk = (action, entry_ids, value, status) => request('/bulk', 'POST', { action, entry_ids, value }, status);
    const add = (body, status) => request('', 'POST', body, status);
    const inventory = () => db.all('SELECT * FROM collection ORDER BY id');
    const deck = () => db.all('SELECT card_id, quantity FROM deck_cards WHERE deck_id = 1 ORDER BY card_id');

    const { id: stack } = await add({ card_id: 'a', quantity: 3, stackable: true });
    const { id: extra } = await add({ card_id: 'b', quantity: 3, stackable: true });
    const before = await inventory();
    for (const invalid of ['1junk', '1e2', '1.0', ' 1', '0x1', 1.9, 0, -1, null, true, [1], {}, '9007199254740992', 2 ** 53]) {
      await bulk('delete', [extra, invalid], null, 400);
      await bulk('add_to_deck', [stack], invalid, 400);
    }
    assert.deepStrictEqual(await inventory(), before, 'a malformed selection cannot delete even valid entries');
    assert.deepStrictEqual(await deck(), []);
    assert.strictEqual((await bulk('move', [stack, String(stack)], null)).affected, 1);
    await bulk('add_to_deck', [stack], 3, 404);

    const box = (await db.run("INSERT INTO locations (name, type, user_id, allow_stacking) VALUES ('Slabs', 'Box', 1, 0)")).lastID;
    await db.run('INSERT INTO compartments (location_id, idx, capacity) VALUES (?, 1, 10)', [box]);
    const graded = { card_id: 'b', quantity: 2, stackable: true, grader: 'BGS', grade: 9.5, location_id: box,
      printing: 'Holofoil', foil_treatment: 'etched', purchase_price: 3.5, is_trade: true };
    const last = await add(graded);
    const slabs = await db.all('SELECT * FROM collection WHERE location_id = ? ORDER BY id', [box]);
    assert.deepStrictEqual(slabs.map(row => row.position), [1000, 2000]);
    assert.strictEqual(last.id, slabs[1].id);
    assert.strictEqual(last.placement.position, 2000);
    for (const row of slabs) {
      assert.deepStrictEqual([row.quantity, row.grader, row.grade, row.foil_treatment, row.purchase_price, row.is_trade],
        [1, 'BGS', 9.5, 'etched', 3.5, 1]);
    }
    assert.deepStrictEqual(before.map(row => row.quantity), [3, 3]);
    assert.deepStrictEqual(await db.all('SELECT card_id, price FROM price_history ORDER BY card_id'),
      [{ card_id: 'a', price: 4 }, { card_id: 'b', price: 5 }]);
    const certified = { ...graded, cert_number: '12345' };
    const { id: cert } = await add(certified);
    await add(certified, 409);
    assert.deepStrictEqual(await db.all("SELECT quantity FROM collection WHERE cert_number = '12345'"), [{ quantity: 1 }]);

    await db.run(`INSERT INTO collection (id, user_id, card_id, reverse_card_id, list_type) VALUES
      (20, 1, 'front', 'back', 'collection'), (21, 1, 'a', NULL, 'arena'), (22, 2, 'a', NULL, 'collection')`);
    await db.run("INSERT INTO deck_cards (deck_id, card_id, quantity, source_entry_id) VALUES (2, 'back', 1, 20)");
    await db.run("INSERT INTO deck_card_allocations (deck_id, card_id, entry_id, quantity) VALUES (2, 'back', 20, 1)");
    const reserved = await inventory();
    await request('/20', 'DELETE', undefined, 409);
    await bulk('delete', [stack, '20'], null, 409);
    assert.deepStrictEqual(await inventory(), reserved, 'a reverse-face reservation aborts the whole delete');
    await request('/22', 'DELETE', undefined, 404);

    await db.run(`CREATE TEMP TRIGGER fail_second_card BEFORE INSERT ON deck_cards
      WHEN EXISTS (SELECT 1 FROM deck_cards WHERE deck_id = NEW.deck_id)
      BEGIN SELECT RAISE(ABORT, 'injected deck write failure'); END`);
    const originalError = console.error;
    let logged;
    try {
      console.error = error => { logged = error; };
      const failed = await bulk('add_to_deck', [stack, extra], 1, 500);
      assert.match(logged.message, /injected deck write failure/);
      assert.doesNotMatch(failed.error, /injected deck write failure/);
      assert.deepStrictEqual(await deck(), [], 'unexpected failure rolls back earlier additions');
    } finally {
      console.error = originalError;
      await db.run('DROP TRIGGER fail_second_card');
    }

    const skipped = await bulk('add_to_deck', [21, 22, 999], 1);
    assert.strictEqual(skipped.affected, 0);
    assert.deepStrictEqual(skipped.rejected_ids, [21, 22, 999]);
    assert.match(skipped.message, /inventory/i);
    const rejected = [slabs[1].id, 21, extra, slabs[0].id, 999, 22];
    const mixed = await bulk('add_to_deck', [String(stack), stack, ...rejected, String(extra)], '1');
    assert.strictEqual(mixed.affected, 3);
    assert.strictEqual(mixed.rejected, 1, 'the copy limit rejects one printing group');
    assert.deepStrictEqual(mixed.rejected_ids, rejected);
    assert.match(mixed.message, /Added 3.*6.*Beta/);
    const retry = await bulk('add_to_deck', mixed.rejected_ids, 1);
    assert.strictEqual(retry.affected, 0);
    assert.deepStrictEqual(retry.rejected_ids, rejected);
    assert.deepStrictEqual(await deck(), [{ card_id: 'a', quantity: 3 }]);
    const accepted = await bulk('add_to_deck', [slabs[0].id, slabs[1].id], 1);
    assert.strictEqual(accepted.affected, 2);
    assert.strictEqual(accepted.rejected, 0);
    assert.deepStrictEqual(accepted.rejected_ids, []);
    assert.deepStrictEqual(await deck(), [{ card_id: 'a', quantity: 3 }, { card_id: 'b', quantity: 2 }]);
    assert.strictEqual((await bulk('add_to_deck', [cert], 1)).affected, 1);
    assert.deepStrictEqual(await deck(), [{ card_id: 'a', quantity: 3 }, { card_id: 'b', quantity: 3 }]);

    await db.run('UPDATE decks SET checked_out = 0 WHERE id = 2');
    await request('/20', 'DELETE');
    assert.strictEqual((await db.get('SELECT source_entry_id FROM deck_cards WHERE deck_id = 2')).source_entry_id, 20);
    assert.strictEqual((await bulk('delete', [stack, extra, 22])).affected, 2);
    assert.ok(await db.get('SELECT id FROM collection WHERE id = 22'));
    console.log('Collection bulk validation, reservations, deck outcomes and insertion checks passed.');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => db.dbConnection.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
