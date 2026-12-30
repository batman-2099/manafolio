const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDb = path.join(os.tmpdir(), `manafolio-full-backup-${process.pid}.db`);
process.env.DB_PATH = tmpDb;
process.env.DEFAULT_ADMIN_PASSWORD = 'test-admin-password';

const db = require('../src/db');
const importExportRouter = require('../src/routes/importExport');
const exportBackup = importExportRouter.stack.find(layer => layer.route?.path === '/export' && layer.route.methods.get).route.stack[0].handle;
const importHandler = importExportRouter.stack.find(layer => layer.route?.path === '/import' && layer.route.methods.post).route.stack.at(-1).handle;
const importBackup = (req, res) => importHandler({ ...req, accepts: () => 'application/json' }, res);

async function testFullBackup() {
  try {
    await db.initDb();
    await db.run(`INSERT INTO card_cache (id, name, game, tcgplayer_url, cardmarket_url) VALUES ('backup-card', 'Backup Card', 'mtg', 'https://www.tcgplayer.com/product/123', 'https://www.cardmarket.com/en/Magic/Products/Singles/Test/Card')`);
    await db.run("UPDATE card_cache SET printing_treatments = ? WHERE id = 'backup-card'", [JSON.stringify(['borderless', 'fullart'])]);
    await db.run("UPDATE card_cache SET produced_mana = ? WHERE id = 'backup-card'", ['["R","W"]']);
    await db.run(`UPDATE card_cache SET finishes = '["nonfoil","foil"]', promo_types = '["surgefoil"]' WHERE id = 'backup-card'`);
    const location = await db.run(`INSERT INTO locations (name, type, user_id, sleeved) VALUES ('Backup Box', 'Box', 1, 3)`);
    const compartment = await db.run(`INSERT INTO compartments (location_id, idx, capacity) VALUES (?, 1, 100)`, [location.lastID]);
    await db.run(`INSERT INTO compartment_assignments (compartment_id, filter_value) VALUES (?, 'mtg')`, [compartment.lastID]);
    await db.run(`INSERT INTO collection (card_id, location_id, compartment_id, position, game, user_id) VALUES ('backup-card', ?, ?, 1000, 'mtg', 1)`, [location.lastID, compartment.lastID]);
    const deck = await db.run(`INSERT INTO decks (name, description, notes, game, format, commander_card_id, checked_out, wins, losses, sleeved, user_id) VALUES ('Backup Deck', 'Public description', 'Private plans\nKeep all whitespace  ', 'mtg', 'Commander / EDH', 'backup-card', 1, 7, 3, 3, 1)`);
    await db.run('UPDATE decks SET container_id = ? WHERE id = ?', [location.lastID, deck.lastID]);
    await db.run(`INSERT INTO deck_cards (deck_id, card_id, quantity, checked_out) VALUES (?, 'backup-card', 2, 1)`, [deck.lastID]);
    await db.run(`INSERT INTO decks (name, game, inventory_type, wins, losses, user_id) VALUES ('Arena Deck', 'mtg', 'arena', 2, 5, 1)`);
    const { normalizeCardBack } = require('../src/utils/cardBack');
    const png = await require('sharp')({ create: { width: 64, height: 90, channels: 3, background: '#123456' } }).png().toBuffer();
    const customBack = await normalizeCardBack({ color: null, image: `data:image/png;base64,${png.toString('base64')}` });
    await db.run('UPDATE decks SET card_back_image = ? WHERE id = ?', [customBack.card_back_image, deck.lastID]);
    await db.run(`UPDATE decks SET card_back_color = '#ABC123' WHERE name = 'Arena Deck'`);

    const res = {
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      json(body) { this.body = body; return this; }
    };
    await exportBackup({ query: { format: 'backup' }, user: { id: 1 } }, res);

    assert.strictEqual(res.headers['Content-Type'], 'application/json');
    assert.strictEqual(res.body.format, 'manafolio-backup');
    assert.strictEqual(res.body.version, 1);
    assert.deepStrictEqual(res.body.collection.map(card => [card.card_id, card.position]), [['backup-card', 1000]]);
    assert.ok(res.body.locations.some(row => row.id === location.lastID && row.name === 'Backup Box'));
    assert.strictEqual(res.body.locations.find(row => row.id === location.lastID).sleeved, 3);
    assert.ok(res.body.compartments.some(row => row.id === compartment.lastID && row.idx === 1 && row.capacity === 100));
    assert.ok(res.body.compartment_assignments.some(row => row.compartment_id === compartment.lastID && row.filter_value === 'mtg'));
    assert.deepStrictEqual(res.body.decks.map(deck => [deck.name, deck.checked_out, deck.wins, deck.losses]), [['Backup Deck', 1, 7, 3], ['Arena Deck', 0, 2, 5]]);
    assert.strictEqual(res.body.decks[0].commander_card_id, 'backup-card');
    assert.deepStrictEqual(res.body.decks.map(deck => deck.sleeved), [3, 0]);
    assert.deepStrictEqual(res.body.decks.map(deck => deck.notes), ['Private plans\nKeep all whitespace  ', '']);
    assert.deepStrictEqual(res.body.decks.map(deck => deck.container_id), [location.lastID, null]);
    assert.deepStrictEqual(res.body.deck_cards.map(card => [card.card_id, card.quantity, card.checked_out]), [['backup-card', 2, 1]]);
    assert.deepStrictEqual(res.body.card_cache.map(card => card.id), ['backup-card']);
    assert.strictEqual(res.body.card_cache[0].printing_treatments, '["borderless","fullart"]');
    assert.strictEqual(res.body.card_cache[0].finishes, '["nonfoil","foil"]');
    assert.strictEqual(res.body.card_cache[0].promo_types, '["surgefoil"]');
    // Restore without the source cache row so an existing cache cannot mask lost fields.
    await db.run("DELETE FROM collection WHERE card_id = 'backup-card'");
    await db.run('DELETE FROM decks WHERE id = ?', [deck.lastID]);
    await db.run("DELETE FROM card_cache WHERE id = 'backup-card'");
    assert.strictEqual(await db.get("SELECT id FROM card_cache WHERE id = 'backup-card'"), undefined);
    // Simulate restoring IDs that now belong to a different account.
    await db.run("INSERT INTO users (id, username, password_hash, share_token) VALUES (2, 'backup-other', 'unused', 'backup-other')");
    await db.run('UPDATE locations SET user_id = 2 WHERE id = ?', [location.lastID]);
    const foreignLocation = await db.get('SELECT * FROM locations WHERE id = ?', [location.lastID]);
    const otherLocation = await db.run("INSERT INTO locations (name, type, user_id) VALUES ('Other Account Box', 'Box', 2)");

    await db.run(`INSERT INTO card_cache (id, name, game) VALUES ('discard-card', 'Discard Card', 'mtg')`);
    const discardedLocation = await db.run(`INSERT INTO locations (name, type, user_id) VALUES ('Discard Box', 'Box', 1)`);
    await db.run(`INSERT INTO collection (card_id, location_id, game, user_id) VALUES ('discard-card', ?, 'mtg', 1)`, [discardedLocation.lastID]);
    const discardedDeck = await db.run(`INSERT INTO decks (name, game, user_id) VALUES ('Discard Deck', 'mtg', 1)`);
    await db.run(`INSERT INTO deck_cards (deck_id, card_id, quantity) VALUES (?, 'discard-card', 1)`, [discardedDeck.lastID]);

    const restoreRes = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }
    };
    const beforeInvalidArrays = await Promise.all(
      ['card_cache', 'collection', 'locations', 'compartments', 'decks', 'deck_cards'].map(table => db.all(`SELECT * FROM ${table}`)));
    for (const field of ['types', 'subtypes', 'color_identity']) {
      for (const value of ['not JSON', '{}', 'null', '"Creature"', '[null]', '[1]', '["Creature",{}]', ['Creature']]) {
        const invalid = structuredClone(res.body);
        invalid.card_cache[0][field] = value;
        restoreRes.statusCode = 200;
        await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, restoreRes);
        assert.strictEqual(restoreRes.statusCode, 400, `${field} rejects ${JSON.stringify(value)}`);
        assert.deepStrictEqual(await Promise.all(
          ['card_cache', 'collection', 'locations', 'compartments', 'decks', 'deck_cards'].map(table => db.all(`SELECT * FROM ${table}`))),
        beforeInvalidArrays, 'invalid serialized arrays must not change inventory or populate the shared cache');
      }
    }
    restoreRes.statusCode = 200;
    await importBackup({ body: { format: 'backup', data: res.body }, user: { id: 1 } }, restoreRes);

    assert.strictEqual(restoreRes.statusCode, 200);
    assert.strictEqual(restoreRes.body.cards, 1);
    assert.strictEqual(restoreRes.body.locations, res.body.locations.length);
    assert.strictEqual(restoreRes.body.decks, 2);
    const restoredLocation = await db.get("SELECT id FROM locations WHERE user_id = 1 AND name = 'Backup Box'");
    assert.notStrictEqual(restoredLocation.id, location.lastID);
    assert.strictEqual((await db.get("SELECT container_id FROM decks WHERE user_id = 1 AND name = 'Backup Deck'")).container_id,
      restoredLocation.id, 'container links use the restored account location, never the original foreign ID');
    assert.deepStrictEqual(await db.get('SELECT * FROM locations WHERE id = ?', [location.lastID]), foreignLocation);
    assert.deepStrictEqual(await db.get("SELECT tcgplayer_url, cardmarket_url FROM card_cache WHERE id = 'backup-card'"), {
      tcgplayer_url: res.body.card_cache[0].tcgplayer_url,
      cardmarket_url: res.body.card_cache[0].cardmarket_url
    }, 'fresh-cache restore preserves marketplace links');
    assert.strictEqual((await db.get("SELECT printing_treatments FROM card_cache WHERE id = 'backup-card'")).printing_treatments,
      '["borderless","fullart"]', 'fresh-cache restore preserves printing treatments');
    assert.strictEqual((await db.get("SELECT produced_mana FROM card_cache WHERE id = 'backup-card'")).produced_mana,
      '["R","W"]', 'fresh-cache restore preserves mana production');
    assert.deepStrictEqual(await db.get("SELECT types, subtypes, color_identity FROM card_cache WHERE id = 'backup-card'"),
      { types: null, subtypes: null, color_identity: null }, 'legacy SQL null array fields remain valid on fresh-cache restore');
    const getCollection = require('../src/routes/collection').stack.find(layer =>
      layer.route?.path === '/collection' && layer.route.methods.get).route.stack.at(-1).handle;
    const collectionRes = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await getCollection({ query: {}, user: { id: 1 } }, collectionRes);
    assert.strictEqual(collectionRes.statusCode, 200, 'collection remains readable after restore and rejected malformed arrays');
    assert.deepStrictEqual(collectionRes.body[0].types, []);
    for (const produced_mana of ['not JSON', '{}', '["invalid"]', ['R']]) {
      const invalid = structuredClone(res.body);
      invalid.card_cache[0].produced_mana = produced_mana;
      await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, restoreRes);
      assert.strictEqual(restoreRes.statusCode, 400, 'reject invalid mana metadata before replacing inventory');
      assert.strictEqual((await db.get("SELECT produced_mana FROM card_cache WHERE id = 'backup-card'")).produced_mana, '["R","W"]');
      assert.strictEqual((await db.get("SELECT quantity FROM collection WHERE card_id = 'backup-card'")).quantity, 1);
    }
    restoreRes.statusCode = 200;
    assert.deepStrictEqual(await db.all(`SELECT card_id, position FROM collection WHERE user_id = 1 ORDER BY id`), [{ card_id: 'backup-card', position: 1000 }]);
    assert.deepStrictEqual(await db.get("SELECT finishes, promo_types FROM card_cache WHERE id = 'backup-card'"),
      { finishes: '["nonfoil","foil"]', promo_types: '["surgefoil"]' }, 'fresh-cache restore preserves finish evidence');
    assert.strictEqual((await db.get(`SELECT COUNT(*) AS count FROM locations WHERE user_id = 1 AND name = 'Discard Box'`)).count, 0);
    assert.strictEqual((await db.get("SELECT sleeved FROM locations WHERE user_id = 1 AND name = 'Backup Box'")).sleeved, 3);
    assert.deepStrictEqual(await db.all(`SELECT name, checked_out, commander_card_id, inventory_type, wins, losses, sleeved FROM decks WHERE user_id = 1 ORDER BY id`), [
      { name: 'Backup Deck', checked_out: 1, commander_card_id: 'backup-card', inventory_type: 'collection', wins: 7, losses: 3, sleeved: 3 },
      { name: 'Arena Deck', checked_out: 0, commander_card_id: null, inventory_type: 'arena', wins: 2, losses: 5, sleeved: 0 }
    ]);
    assert.deepStrictEqual(await db.all(`SELECT card_id, quantity, checked_out FROM deck_cards`), [{ card_id: 'backup-card', quantity: 2, checked_out: 1 }]);
    assert.deepStrictEqual(await db.all('SELECT card_back_color, card_back_image FROM decks WHERE user_id = 1 ORDER BY id'),
      [customBack, { card_back_color: '#ABC123', card_back_image: null }], 'backup restores custom image bytes and colors');
    assert.deepStrictEqual(await db.all('SELECT description, notes FROM decks WHERE user_id = 1 ORDER BY id'),
      [{ description: 'Public description', notes: 'Private plans\nKeep all whitespace  ' }, { description: null, notes: '' }],
      'complete backup restores private notes separately from descriptions');

    const invalidBackup = { ...res.body, decks: [{ ...res.body.decks[0], commander_card_id: 'discard-card' }] };
    const invalidRes = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }
    };
    await importBackup({ body: { format: 'backup', data: invalidBackup }, user: { id: 1 } }, invalidRes);
    assert.ok(invalidRes.statusCode >= 400, 'a commander outside its deck must make the backup invalid');
    assert.strictEqual((await db.get(`SELECT commander_card_id FROM decks WHERE user_id = 1`)).commander_card_id, 'backup-card', 'invalid backups must not replace existing data');

    const beforeUnsupported = await Promise.all(['card_cache', 'collection', 'locations', 'decks', 'deck_cards'].map(table => db.all(`SELECT * FROM ${table}`)));
    for (const table of ['card_cache', 'collection', 'locations', 'decks']) {
      const unsupported = structuredClone(res.body);
      unsupported[table][0].game = 'unsupported';
      invalidRes.statusCode = 200;
      await importBackup({ body: { format: 'backup', data: unsupported }, user: { id: 1 } }, invalidRes);
      assert.strictEqual(invalidRes.statusCode, 400, `${table}: unsupported backups must be rejected as a whole`);
      assert.deepStrictEqual(await Promise.all(['card_cache', 'collection', 'locations', 'decks', 'deck_cards'].map(table => db.all(`SELECT * FROM ${table}`))),
        beforeUnsupported, 'unsupported backups must not modify current data');
    }

    const beforeInvalidRecord = await db.all(`SELECT * FROM decks WHERE user_id = 1 ORDER BY id`);
    for (const key of ['wins', 'losses']) {
      for (const value of [-1, 0.5, '1', null, true, 2147483648]) {
        const invalid = { ...res.body, decks: [{ ...res.body.decks[0], [key]: value }] };
        invalidRes.statusCode = 200;
        await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, invalidRes);
        assert.strictEqual(invalidRes.statusCode, 400, `${key} must reject ${JSON.stringify(value)}`);
        assert.deepStrictEqual(await db.all(`SELECT * FROM decks WHERE user_id = 1 ORDER BY id`), beforeInvalidRecord, 'malformed records must not replace existing decks');
      }
    }
    for (const sleeved of [-1, 4, 0.5, '1', null, true]) {
      const invalid = { ...res.body, decks: res.body.decks.map(deck => ({ ...deck, sleeved })) };
      invalidRes.statusCode = 200;
      await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, invalidRes);
      assert.strictEqual(invalidRes.statusCode, 400);
      assert.deepStrictEqual(await db.all(`SELECT * FROM decks WHERE user_id = 1 ORDER BY id`), beforeInvalidRecord, 'invalid sleeve values must not replace saved decks');
    }
    const backupTables = ['card_cache', 'collection', 'locations', 'compartments', 'compartment_assignments', 'decks', 'deck_cards', 'deck_card_allocations'];
    const beforeInvalidSleeves = await Promise.all(backupTables.map(table => db.all(`SELECT * FROM ${table}`)));
    for (const container_id of [0, -1, 0.5, '1', true, Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER]) {
      const invalid = structuredClone(res.body);
      invalid.decks[0].container_id = container_id;
      invalidRes.statusCode = 200;
      await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, invalidRes);
      assert.strictEqual(invalidRes.statusCode, 400, 'invalid or missing container IDs reject the entire backup');
      assert.match(invalidRes.body.message, /Invalid backup deck container link/);
      assert.deepStrictEqual(await Promise.all(backupTables.map(table => db.all(`SELECT * FROM ${table}`))), beforeInvalidSleeves);
    }
    for (const incompatible of ['arena', 'graveyard', 'foreign']) {
      const invalid = structuredClone(res.body);
      if (incompatible === 'foreign') {
        invalid.decks[0].container_id = otherLocation.lastID;
      } else {
        invalid.decks[0].inventory_type = incompatible;
        invalid.decks[0].checked_out = 0;
        invalid.decks[0].checked_out_at = null;
        invalid.deck_card_allocations = [];
      }
      invalidRes.statusCode = 200;
      await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, invalidRes);
      assert.strictEqual(invalidRes.statusCode, 400);
      assert.match(invalidRes.body.message, /Invalid backup deck container link/);
      assert.deepStrictEqual(await Promise.all(backupTables.map(table => db.all(`SELECT * FROM ${table}`))), beforeInvalidSleeves);
    }
    for (const printing_treatments of ['not-json', '{}', '["foil"]', ['regular'], 1]) {
      const invalid = structuredClone(res.body);
      invalid.card_cache[0].printing_treatments = printing_treatments;
      invalidRes.statusCode = 200;
      await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, invalidRes);
      assert.strictEqual(invalidRes.statusCode, 400);
      assert.deepStrictEqual(await Promise.all(backupTables.map(table => db.all(`SELECT * FROM ${table}`))),
        beforeInvalidSleeves, 'invalid treatments must not replace account data');
    }
    for (const table of ['collection', 'deck_cards']) {
      for (const quantity of [-1, 0.5, '2', null, true, ...(table === 'collection' ? [0, Number.MAX_SAFE_INTEGER + 1] : [2147483648])]) {
        const invalid = structuredClone(res.body);
        invalid[table][0].quantity = quantity;
        invalidRes.statusCode = 200;
        await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, invalidRes);
        assert.strictEqual(invalidRes.statusCode, 400, `${table} rejects quantity ${JSON.stringify(quantity)}`);
        assert.match(invalidRes.body.message, /Invalid backup quantities/);
        assert.deepStrictEqual(await Promise.all(backupTables.map(table => db.all(`SELECT * FROM ${table}`))),
          beforeInvalidSleeves, 'invalid quantities cannot replace stored data');
      }
    }
    for (const table of ['collection', 'locations', 'compartments', 'decks', 'card_cache']) {
      const invalid = structuredClone(res.body);
      invalid[table].push({ ...invalid[table][0] });
      invalidRes.statusCode = 200;
      await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, invalidRes);
      assert.strictEqual(invalidRes.statusCode, 400, `${table} rejects duplicate source IDs`);
      assert.match(invalidRes.body.message, /Invalid backup .*IDs/);
      assert.deepStrictEqual(await Promise.all(backupTables.map(table => db.all(`SELECT * FROM ${table}`))),
        beforeInvalidSleeves, 'ambiguous source identities cannot replace stored data');
    }
    const paired = structuredClone(res.body);
    paired.card_cache[0].supertype = 'Token';
    paired.card_cache.push({ id: 'reverse', name: 'Reverse', game: 'mtg', supertype: 'Token' });
    paired.collection[0].reverse_card_id = 'reverse';
    const otherDeckId = paired.decks[1].id;
    Object.assign(paired.decks[1], { inventory_type: 'collection', checked_out: 1 });
    paired.deck_cards.push({ deck_id: otherDeckId, card_id: 'reverse', quantity: 1 });
    paired.deck_card_allocations.push({ deck_id: otherDeckId, card_id: 'reverse', entry_id: paired.collection[0].id, quantity: 1 });

    const excessDemand = structuredClone(res.body);
    excessDemand.deck_cards[0].quantity = 1;
    excessDemand.deck_card_allocations.push({ ...excessDemand.deck_card_allocations[0], entry_id: -42 });
    const returned = structuredClone(res.body);
    returned.decks[0].checked_out = 0;
    const nonPhysical = structuredClone(res.body);
    Object.assign(nonPhysical.collection[0], { list_type: 'arena', location_id: null, compartment_id: null });
    for (const invalid of [paired, excessDemand, returned, nonPhysical]) {
      invalidRes.statusCode = 200;
      await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, invalidRes);
      assert.strictEqual(invalidRes.statusCode, 400);
      assert.match(invalidRes.body.message, /Invalid backup deck sources/);
      assert.deepStrictEqual(await Promise.all(backupTables.map(table => db.all(`SELECT * FROM ${table}`))),
        beforeInvalidSleeves, 'impossible reservations cannot replace account data');
    }
    for (const quantity of [0, -1, 0.5, '2', null, true, 2147483648]) {
      const invalid = structuredClone(res.body);
      invalid.deck_card_allocations = [{
        deck_id: invalid.decks[0].id, card_id: 'backup-card', entry_id: invalid.collection[0].id, quantity
      }];
      invalidRes.statusCode = 200;
      await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, invalidRes);
      assert.strictEqual(invalidRes.statusCode, 400);
      assert.match(invalidRes.body.message, /Invalid backup deck sources/);
      assert.deepStrictEqual(await Promise.all(backupTables.map(table => db.all(`SELECT * FROM ${table}`))),
        beforeInvalidSleeves, 'invalid reservation quantities cannot replace stored data');
    }
    for (const sleeved of [-1, 4, 0.5, '1', null, true]) {
      const invalid = structuredClone(res.body);
      invalid.locations.find(row => row.id === location.lastID).sleeved = sleeved;
      invalidRes.statusCode = 200;
      await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, invalidRes);
      assert.strictEqual(invalidRes.statusCode, 400);
      assert.deepStrictEqual(await Promise.all(backupTables.map(table => db.all(`SELECT * FROM ${table}`))),
        beforeInvalidSleeves, 'invalid container sleeves must reject the entire backup without changing identities or placements');
    }
    for (const notes of [12, true, {}, []]) {
      const invalid = structuredClone(res.body);
      invalid.decks[0].notes = notes;
      invalidRes.statusCode = 200;
      await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, invalidRes);
      assert.strictEqual(invalidRes.statusCode, 400);
      assert.deepStrictEqual(await Promise.all(backupTables.map(table => db.all(`SELECT * FROM ${table}`))),
        beforeInvalidSleeves, 'invalid notes must reject the backup without replacing account data');
    }
    for (const value of [
      { card_back_color: '#fff', card_back_image: null },
      { card_back_color: '#123456', card_back_image: customBack.card_back_image },
      { card_back_color: null, card_back_image: 'javascript:alert(1)' },
      { card_back_color: null, card_back_image: 'data:image/webp;base64,YmFk' },
      { card_back_color: null, card_back_image: 'x'.repeat(700001) }
    ]) {
      const invalid = structuredClone(res.body);
      Object.assign(invalid.decks[0], value);
      invalidRes.statusCode = 200;
      await importBackup({ body: { format: 'backup', data: invalid }, user: { id: 1 } }, invalidRes);
      assert.strictEqual(invalidRes.statusCode, 400);
      assert.deepStrictEqual(await db.all('SELECT * FROM decks WHERE user_id = 1 ORDER BY id'), beforeInvalidRecord);
    }

    const archived = structuredClone(res.body);
    Object.assign(archived.collection[0], { list_type: 'graveyard', location_id: null, compartment_id: null });
    archived.deck_card_allocations.push({ ...archived.deck_card_allocations[0], entry_id: 42 });
    await importBackup({ body: { format: 'backup', data: archived }, user: { id: 1 } }, restoreRes);
    assert.strictEqual(restoreRes.statusCode, 200);
    const archivedEntry = await db.get("SELECT id FROM collection WHERE user_id = 1 AND list_type = 'graveyard'");
    assert.deepStrictEqual(await db.all('SELECT entry_id FROM deck_card_allocations ORDER BY entry_id'),
      [{ entry_id: -42 }, { entry_id: archivedEntry.id }], 'archive and deleted-copy reservations survive restore');

    // Backups made before commander support remain valid.
    delete res.body.decks[0].commander_card_id;
    delete res.body.deck_card_allocations;
    delete res.body.card_cache[0].printing_treatments;
    delete res.body.card_cache[0].produced_mana;
    for (const location of res.body.locations) {
      delete location.inventory_type;
      delete location.sleeved;
    }
    await importBackup({ body: { format: 'backup', data: res.body }, user: { id: 1 } }, restoreRes);
    assert.strictEqual((await db.get("SELECT printing_treatments FROM card_cache WHERE id = 'backup-card'")).printing_treatments,
      '["borderless","fullart"]', 'older backups do not erase known treatments');
    assert.strictEqual((await db.get("SELECT produced_mana FROM card_cache WHERE id = 'backup-card'")).produced_mana,
      '["R","W"]', 'older backups do not erase known mana production');
    assert.strictEqual(restoreRes.statusCode, 200);
    assert.strictEqual((await db.get(`SELECT commander_card_id FROM decks WHERE user_id = 1`)).commander_card_id, null);
    assert.deepStrictEqual(await db.all('SELECT quantity FROM deck_card_allocations'), [{ quantity: 1 }],
      'legacy backups freeze only available copies');
    assert.ok((await db.all('SELECT inventory_type FROM locations WHERE user_id = 1')).every(row => row.inventory_type === 'collection'));
    assert.ok((await db.all('SELECT sleeved FROM locations WHERE user_id = 1')).every(row => row.sleeved === 0));

    // Older backups do not carry deck records.
    for (const deck of res.body.decks) {
      delete deck.notes;
      delete deck.wins;
      delete deck.losses;
      delete deck.sleeved;
      delete deck.card_back_color;
      delete deck.card_back_image;
      delete deck.container_id;
    }
    await importBackup({ body: { format: 'backup', data: res.body }, user: { id: 1 } }, restoreRes);
    assert.strictEqual(restoreRes.statusCode, 200);
    assert.deepStrictEqual(await db.all(`SELECT wins, losses FROM decks WHERE user_id = 1 ORDER BY id`), [
      { wins: 0, losses: 0 }, { wins: 0, losses: 0 }
    ]);
    assert.deepStrictEqual(await db.all('SELECT sleeved FROM decks WHERE user_id = 1 ORDER BY id'), [{ sleeved: 0 }, { sleeved: 0 }]);
    assert.deepStrictEqual(await db.all('SELECT card_back_color, card_back_image FROM decks WHERE user_id = 1 ORDER BY id'),
      [{ card_back_color: null, card_back_image: null }, { card_back_color: null, card_back_image: null }]);
    assert.deepStrictEqual(await db.all('SELECT notes FROM decks WHERE user_id = 1 ORDER BY id'), [{ notes: '' }, { notes: '' }],
      'old backups without notes restore empty strings');
    assert.ok((await db.all('SELECT container_id FROM decks WHERE user_id = 1')).every(deck => deck.container_id === null),
      'old backups without container links restore unlinked decks');
    res.body.decks[0].notes = null;
    await importBackup({ body: { format: 'backup', data: res.body }, user: { id: 1 } }, restoreRes);
    assert.strictEqual(restoreRes.statusCode, 200);
    assert.strictEqual((await db.get('SELECT notes FROM decks WHERE user_id = 1 ORDER BY id')).notes, '',
      'nullable backup notes normalize to an empty string');

    for (const format of ['Brawl', 'Historic Brawl']) {
      await db.run(`UPDATE decks SET format = ?, commander_card_id = 'backup-card', notes = 'Brawl plans', wins = 8, losses = 2 WHERE name = 'Backup Deck'`, [format]);
      const before = await db.get(`SELECT * FROM decks WHERE name = 'Backup Deck'`);
      await exportBackup({ query: { format: 'backup' }, user: { id: 1 } }, res);
      await importBackup({ body: { format: 'backup', data: res.body }, user: { id: 1 } }, restoreRes);
      assert.strictEqual(restoreRes.statusCode, 200, `${format} commander backups must restore`);
      const after = await db.get(`SELECT * FROM decks WHERE name = 'Backup Deck'`);
      assert.notStrictEqual(after.id, before.id);
      assert.deepStrictEqual({ ...after, id: before.id }, before, 'Brawl metadata must survive the backup roundtrip unchanged');
      assert.deepStrictEqual(await db.all('SELECT card_id, quantity, checked_out FROM deck_cards WHERE deck_id = ?', [after.id]),
        [{ card_id: 'backup-card', quantity: 2, checked_out: 1 }], 'Brawl card references remap to the restored deck');
    }
    const zeroBackup = structuredClone(res.body);
    zeroBackup.decks[0].commander_card_id = null;
    zeroBackup.deck_cards[0].quantity = 0;
    zeroBackup.deck_cards[0].checked_out = 0;
    zeroBackup.decks[0].checked_out = 0;
    zeroBackup.deck_card_allocations = [];
    await importBackup({ body: { format: 'backup', data: zeroBackup }, user: { id: 1 } }, restoreRes);
    assert.strictEqual(restoreRes.statusCode, 200, 'zero-quantity saved deck rows remain valid backups');
    assert.strictEqual((await db.get('SELECT quantity FROM deck_cards')).quantity, 0);

    const collectionRouter = require('../src/routes/collection');
    const updateCollection = collectionRouter.stack.find(layer =>
      layer.route?.path === '/collection/:id' && layer.route.methods.put).route.stack.at(-1).handle;
    for (const quantity of [2147483648, Number.MAX_SAFE_INTEGER]) {
      const entry = await db.get('SELECT id FROM collection WHERE user_id = 1');
      restoreRes.statusCode = 200;
      await updateCollection({ params: { id: entry.id }, body: { quantity }, user: { id: 1 } }, restoreRes);
      assert.strictEqual(restoreRes.statusCode, 200, 'stored safe-integer quantities remain valid updates');
      await exportBackup({ query: { format: 'backup' }, user: { id: 1 } }, res);
      assert.strictEqual(res.body.collection[0].quantity, quantity);
      await importBackup({ body: { format: 'backup', data: res.body }, user: { id: 1 } }, restoreRes);
      assert.strictEqual(restoreRes.statusCode, 200, 'every supported stored quantity must survive backup restore');
      assert.strictEqual((await db.get('SELECT quantity FROM collection WHERE user_id = 1')).quantity, quantity);
    }
  } finally {
    try { db.dbConnection.close(); } catch { /* already closed */ }
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(tmpDb + suffix); } catch { /* not present */ }
    }
  }
}

testFullBackup()
  .then(() => console.log('Complete backup self-check passed'))
  .catch(error => { console.error(error); process.exitCode = 1; });
