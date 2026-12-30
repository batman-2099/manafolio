// Exercise actual HTTP handlers and SQLite transactions, including failed writes.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manafolio-inventory-'));
process.env.DB_PATH = path.join(dir, 'test.db');
const db = require('../src/db');
const express = require('express');
const { splitPrice } = require('../src/utils/splitPrice');
let server;

async function main() {
  await db.initDb();
  const { lastID: user } = await db.run("INSERT INTO users (username, password_hash, share_token) VALUES ('inventory', 'unused', 'inventory-share')");
  const { lastID: other } = await db.run("INSERT INTO users (username, password_hash, share_token) VALUES ('other', 'unused', 'other-share')");
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: user }; next(); });
  app.use('/api', require('../src/routes/storage'));
  app.use('/api', require('../src/routes/collection'));
  server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const request = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${route}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };
  async function location(owner, name) {
    const { lastID: id } = await db.run("INSERT INTO locations (name, type, sort_order, user_id) VALUES (?, 'Binder', 'custom', ?)", [name, owner]);
    const compartments = [];
    for (const idx of [1, 2]) compartments.push((await db.run('INSERT INTO compartments (location_id, idx, capacity) VALUES (?, ?, 9)', [id, idx])).lastID);
    return { id, compartments };
  }
  const a = await location(user, 'A');
  const b = await location(user, 'B');
  const foreign = await location(other, 'Foreign');
  for (const comp of [a.compartments[0], b.compartments[0], foreign.compartments[0]]) {
    await db.run("INSERT INTO compartment_assignments (compartment_id, filter_value) VALUES (?, 'original')", [comp]);
  }
  await db.run("INSERT INTO card_cache (id, name, price_trend) VALUES ('a', 'Card A', 2), ('b', 'Card B', 8), ('zero', 'Unknown', 0)");
  async function entry(card, quantity, comp = a.compartments[0], loc = a.id, owner = user) {
    return (await db.run(`INSERT INTO collection (card_id, user_id, quantity, purchase_price, location_id, compartment_id, position, notes)
      VALUES (?, ?, ?, 7, ?, ?, 1000, 'Original notes')`, [card, owner, quantity, loc, comp])).lastID;
  }
  const misplaced = await entry('a', 1, b.compartments[0], b.id);
  const foreignEntry = await entry('a', 1, foreign.compartments[0], foreign.id, other);
  const assignments = await db.all('SELECT * FROM compartment_assignments ORDER BY compartment_id');
  const entries = await db.all('SELECT * FROM collection ORDER BY id');
  const compartments = await db.all('SELECT * FROM compartments ORDER BY id');
  for (const comp of [b.compartments[0], foreign.compartments[0], 999999]) {
    for (const method of ['PUT', 'DELETE']) {
      const result = await request(method, `/locations/${a.id}/compartments/${comp}`, { label: 'Bad change', assignedFilters: ['tampered'] });
      assert.strictEqual(result.status, 404, `${method} rejects a child outside the given parent`);
    }
  }
  assert.strictEqual((await request('PUT', `/compartments/${foreign.compartments[0]}/filters`, { filters: ['tampered'] })).status, 404);
  assert.strictEqual((await request('DELETE', `/compartments/${foreign.compartments[0]}`)).status, 404);
  assert.deepStrictEqual(await db.all('SELECT * FROM compartment_assignments ORDER BY compartment_id'), assignments);
  assert.deepStrictEqual(await db.all('SELECT * FROM collection ORDER BY id'), entries);
  assert.deepStrictEqual(await db.all('SELECT * FROM compartments ORDER BY id'), compartments);
  assert.strictEqual((await request('PUT', `/locations/${a.id}/compartments/${a.compartments[0]}`, { label: 'Owned', assignedFilters: ['new'] })).status, 200);
  assert.strictEqual((await db.get('SELECT label FROM compartments WHERE id = ?', [a.compartments[0]])).label, 'Owned');
  assert.deepStrictEqual(await db.all('SELECT filter_value FROM compartment_assignments WHERE compartment_id = ?', [a.compartments[0]]), [{ filter_value: 'new' }]);

  const first = await entry('a', 4);
  const second = await entry('b', 1, a.compartments[1]);
  const { lastID: deck } = await db.run("INSERT INTO decks (user_id, name, checked_out) VALUES (?, 'Reserved', 1)", [user]);
  await db.run("INSERT INTO deck_cards (deck_id, card_id, quantity, source_entry_id) VALUES (?, 'a', 2, ?)", [deck, first]);
  await db.run("INSERT INTO deck_card_allocations (deck_id, card_id, entry_id, quantity) VALUES (?, 'a', ?, 2)", [deck, first]);
  const identities = await db.all('SELECT id, quantity, notes FROM collection ORDER BY id');
  const reservation = await db.all('SELECT * FROM deck_card_allocations');
  const split = (ids, total, method = 'equal') => request('POST', '/collection/bulk', { entry_ids: ids, action: 'purchase_split', value: { total, method } });
  assert.strictEqual((await split([first], 20)).status, 200);
  assert.strictEqual((await db.get('SELECT purchase_price FROM collection WHERE id = ?', [first])).purchase_price, 5);
  assert.strictEqual((await split([first, second, foreignEntry], 20)).status, 200);
  assert.deepStrictEqual((await db.all('SELECT purchase_price FROM collection WHERE id IN (?, ?) ORDER BY id', [first, second])).map(r => r.purchase_price), [4, 4]);
  assert.strictEqual((await db.get('SELECT purchase_price FROM collection WHERE id = ?', [foreignEntry])).purchase_price, 7);
  assert.strictEqual((await split([first, second], 20, 'weighted')).status, 200);
  assert.deepStrictEqual((await db.all('SELECT purchase_price FROM collection WHERE id IN (?, ?) ORDER BY id', [first, second])).map(r => r.purchase_price), [2.5, 10]);
  for (const method of ['equal', 'weighted']) {
    const tiny = splitPrice([1, 1, 1, 1], 0.02, method);
    assert.ok(tiny.every(n => n >= 0));
    assert.ok(Math.abs(tiny.reduce((sum, n) => sum + n, 0) - 0.02) < 1e-9);
    assert.strictEqual((await split([first, second], 0.02, method)).status, 200);
    const costs = await db.all('SELECT quantity, purchase_price FROM collection WHERE id IN (?, ?)', [first, second]);
    assert.ok(costs.every(r => r.purchase_price >= 0));
    assert.ok(Math.abs(costs.reduce((sum, r) => sum + r.quantity * r.purchase_price, 0) - 0.02) < 1e-9);
  }
  const unknown = await entry('zero', 3, null, null);
  const unknown2 = await entry('zero', 1, null, null);
  assert.strictEqual((await split([unknown, unknown2], 4, 'weighted')).status, 200);
  assert.deepStrictEqual((await db.all('SELECT purchase_price FROM collection WHERE id IN (?, ?) ORDER BY id', [unknown, unknown2])).map(r => r.purchase_price), [1, 1]);
  for (const amount of ['Infinity', 'NaN', -1]) assert.strictEqual((await split([first], amount)).status, 400);
  assert.deepStrictEqual(await db.all('SELECT id, quantity, notes FROM collection WHERE id NOT IN (?, ?) ORDER BY id', [unknown, unknown2]), identities);
  assert.deepStrictEqual(await db.all('SELECT * FROM deck_card_allocations'), reservation);
  assert.strictEqual((await db.get('SELECT source_entry_id FROM deck_cards WHERE deck_id = ?', [deck])).source_entry_id, first);

  const beforePrice = await db.all('SELECT id, purchase_price FROM collection ORDER BY id');
  await db.run(`CREATE TRIGGER reject_price BEFORE UPDATE OF purchase_price ON collection WHEN OLD.id = ${second} BEGIN SELECT RAISE(ABORT, 'injected second price failure'); END`);
  assert.strictEqual((await split([first, second], 100)).status, 500);
  assert.deepStrictEqual(await db.all('SELECT id, purchase_price FROM collection ORDER BY id'), beforePrice, 'a failed second price write rolls back the first');
  await db.run('DROP TRIGGER reject_price');

  const beforePlace = await db.all('SELECT id, location_id, compartment_id, position FROM collection ORDER BY id');
  await db.run(`CREATE TRIGGER reject_place BEFORE UPDATE OF compartment_id ON collection WHEN OLD.id = ${second} BEGIN SELECT RAISE(ABORT, 'injected second placement failure'); END`);
  const place = () => request('POST', `/collection/${first}/place`, { compartment_id: a.compartments[1], swap_with: second });
  assert.strictEqual((await place()).status, 500);
  assert.deepStrictEqual(await db.all('SELECT id, location_id, compartment_id, position FROM collection ORDER BY id'), beforePlace, 'a failed second swap write rolls back the first');
  await db.run('DROP TRIGGER reject_place');
  assert.strictEqual((await place()).status, 200);
  assert.strictEqual((await db.get('SELECT compartment_id FROM collection WHERE id = ?', [first])).compartment_id, a.compartments[1]);
  assert.strictEqual((await db.get('SELECT compartment_id FROM collection WHERE id = ?', [second])).compartment_id, a.compartments[0]);
  for (const route of [`/locations/${b.id}/compartments/${b.compartments[0]}`, `/compartments/${a.compartments[1]}`]) {
    assert.strictEqual((await request('DELETE', route)).status, 200);
  }
  assert.strictEqual((await db.get('SELECT compartment_id FROM collection WHERE id = ?', [misplaced])).compartment_id, null);
  assert.strictEqual((await db.get('SELECT compartment_id FROM collection WHERE id = ?', [first])).compartment_id, null);
  assert.strictEqual((await request('DELETE', `/compartments/${b.compartments[1]}`)).status, 400);

  const rulesLocation = await location(user, 'Rules');
  const rejected = [];
  for (let i = 0; i < 2; i++) rejected.push(await entry('a', 1, rulesLocation.compartments[0], rulesLocation.id));
  const accepted = await entry('b', 1, rulesLocation.compartments[0], rulesLocation.id);
  const onlyB = { rules: [{ action: 'include', field: 'name', operator: 'equals', value: 'Card B' }] };
  const beforeEviction = await db.all('SELECT * FROM collection ORDER BY id');
  const nested = `/locations/${rulesLocation.id}/compartments/${rulesLocation.compartments[0]}`;
  const flat = `/compartments/${rulesLocation.compartments[0]}?updateAll=true`;
  for (const [method, url] of [['PUT', nested], ['PATCH', flat]]) {
    assert.strictEqual((await request(method, url, { rule_config: '{', label: 'Invalid' })).status, 400);
  }
  assert.strictEqual((await request('PUT', `${nested}?updateAll=true`, { capacity: 12, rule_config: onlyB })).status, 200);
  assert.deepStrictEqual(await db.all('SELECT capacity, rule_config, label FROM compartments WHERE location_id = ? ORDER BY idx', [rulesLocation.id]),
    [{ capacity: 12, rule_config: JSON.stringify(onlyB), label: null }, { capacity: 9, rule_config: null, label: null }]);
  assert.deepStrictEqual(await db.all('SELECT * FROM collection ORDER BY id'), beforeEviction, 'nested PUT saves rules without eviction');
  assert.strictEqual((await request('PUT', nested, { rule_config: null })).status, 200);
  const beforeRules = await db.all('SELECT * FROM compartments ORDER BY id');
  const updateRules = () => request('PATCH', flat, { capacity: 42, label: 'Only B', locked: true, rule_config: onlyB });
  await db.run(`CREATE TRIGGER reject_eviction BEFORE UPDATE OF compartment_id ON collection
    WHEN OLD.id = ${rejected[1]} BEGIN SELECT RAISE(ABORT, 'injected eviction failure'); END`);
  assert.strictEqual((await updateRules()).status, 500);
  assert.deepStrictEqual(await db.all('SELECT * FROM compartments ORDER BY id'), beforeRules,
    'failed eviction rolls back rules, label, lock and all sibling capacities');
  assert.deepStrictEqual(await db.all('SELECT * FROM collection ORDER BY id'), beforeEviction,
    'failed eviction rolls back earlier card moves');
  await db.run('DROP TRIGGER reject_eviction');
  const updatedRules = await updateRules();
  assert.strictEqual(updatedRules.status, 200);
  assert.strictEqual(updatedRules.body.evicted, 2);
  for (const id of rejected) {
    assert.deepStrictEqual(await db.get('SELECT location_id, compartment_id, position FROM collection WHERE id = ?', [id]),
      { location_id: null, compartment_id: null, position: 0 });
  }
  assert.strictEqual((await db.get('SELECT compartment_id FROM collection WHERE id = ?', [accepted])).compartment_id, rulesLocation.compartments[0]);
  assert.deepStrictEqual(
    await db.all('SELECT * FROM collection WHERE id NOT IN (?, ?) ORDER BY id', rejected),
    beforeEviction.filter(row => !rejected.includes(row.id)),
    'successful eviction preserves matching entries and other containers/accounts'
  );

  const beforeDelete = await db.all('SELECT * FROM collection ORDER BY id');
  const locationsBeforeDelete = await db.all('SELECT * FROM locations ORDER BY id');
  const compartmentsBeforeDelete = await db.all('SELECT * FROM compartments ORDER BY id');
  await db.run(`CREATE TRIGGER reject_location_delete BEFORE DELETE ON locations
    WHEN OLD.id = ${rulesLocation.id} BEGIN SELECT RAISE(ABORT, 'injected location deletion failure'); END`);
  assert.strictEqual((await request('DELETE', `/locations/${rulesLocation.id}`)).status, 500);
  assert.deepStrictEqual(await db.all('SELECT * FROM collection ORDER BY id'), beforeDelete,
    'failed container deletion preserves original card placements');
  assert.deepStrictEqual(await db.all('SELECT * FROM locations ORDER BY id'), locationsBeforeDelete);
  assert.deepStrictEqual(await db.all('SELECT * FROM compartments ORDER BY id'), compartmentsBeforeDelete);
  await db.run('DROP TRIGGER reject_location_delete');
  assert.strictEqual((await request('DELETE', `/locations/${foreign.id}`)).status, 404);
  assert.strictEqual((await request('DELETE', `/locations/${rulesLocation.id}`)).status, 200);
  assert.strictEqual(await db.get('SELECT id FROM locations WHERE id = ?', [rulesLocation.id]), undefined);
  assert.deepStrictEqual(await db.get('SELECT location_id, compartment_id, position FROM collection WHERE id = ?', [accepted]),
    { location_id: null, compartment_id: null, position: 0 });
  assert.deepStrictEqual(await db.all('SELECT * FROM collection WHERE id != ? ORDER BY id', [accepted]),
    beforeDelete.filter(row => row.id !== accepted), 'deleting a container must preserve all other entries');

  const resize = await location(user, 'Resize');
  const [kept, removed] = resize.compartments;
  await db.run("UPDATE compartments SET label = 'Keep', locked = 1 WHERE id = ?", [kept]);
  await db.run('UPDATE compartments SET idx = 4, capacity = 12 WHERE id = ?', [removed]);
  await db.run("INSERT INTO compartment_assignments VALUES (?, 'Original')", [removed]);
  await entry('b', 1, kept, resize.id);
  const filtered = await entry('a', 1, kept, resize.id);
  const displaced = await entry('b', 1, removed, resize.id);
  const settings = {
    name: 'Resized', type: 'Box', sleeved: 2, rule_type: 'compound', rule_config: onlyB,
    compartment_count: 1, compartment_capacity: 18,
  };
  const putSettings = () => request('PUT', `/locations/${resize.id}`, settings);
  const snapshot = async () => ({
    location: await db.get('SELECT * FROM locations WHERE id = ?', [resize.id]),
    compartments: await db.all('SELECT * FROM compartments WHERE location_id = ? ORDER BY idx', [resize.id]),
    filters: await db.all('SELECT * FROM compartment_assignments WHERE compartment_id = ?', [removed]),
    entries: await db.all('SELECT * FROM collection ORDER BY id'),
  });
  const original = await snapshot();
  await db.run(`CREATE TRIGGER reject_shrink AFTER DELETE ON compartments WHEN OLD.id = ${removed}
    BEGIN SELECT RAISE(ABORT, 'injected last compartment failure'); END`);
  assert.strictEqual((await putSettings()).status, 500);
  assert.deepStrictEqual(await snapshot(), original, 'late failure rolls back settings, capacities, assignments, evictions and placements');
  await db.run('DROP TRIGGER reject_shrink');
  const resized = await putSettings();
  assert.strictEqual(resized.status, 200);
  assert.strictEqual(resized.body.evicted, 1, 'evicted reports rule rejects, not cards on deleted pages');
  const saved = await snapshot();
  assert.strictEqual(saved.location.name, settings.name);
  assert.deepStrictEqual(saved.compartments, [{ ...original.compartments[0], capacity: 18 }]);
  assert.deepStrictEqual(saved.filters, []);
  assert.deepStrictEqual(saved.entries, original.entries.map(row => [filtered, displaced].includes(row.id)
    ? { ...row, location_id: null, compartment_id: null, position: 0 } : row));

  const beforeTransfer = await db.all('SELECT * FROM collection ORDER BY id');
  for (const value of ['arena', 'wishlist', 'graveyard']) {
    assert.strictEqual((await request('POST', '/collection/bulk', {
      entry_ids: [second, first, foreignEntry], action: 'list_type', value
    })).status, 409, `reserved copies cannot move to ${value}`);
    assert.deepStrictEqual(await db.all('SELECT * FROM collection ORDER BY id'), beforeTransfer);
    assert.deepStrictEqual(await db.all('SELECT * FROM deck_card_allocations'), reservation);
  }
  assert.strictEqual((await request('POST', '/collection/bulk', {
    entry_ids: [first], action: 'list_type', value: 'collection'
  })).status, 200, 'a reserved no-op transfer remains valid');
  assert.deepStrictEqual(await db.all('SELECT * FROM collection ORDER BY id'), beforeTransfer);

  const filing = await location(user, 'Atomic filing');
  const beforeFiling = await db.all('SELECT * FROM collection ORDER BY id');
  await db.run(`CREATE TRIGGER reject_batch_filing BEFORE UPDATE OF compartment_id ON collection
    WHEN OLD.id = ${second} BEGIN SELECT RAISE(ABORT, 'injected later filing failure'); END`);
  for (const [route, body] of [
    ['/collection/bulk', { entry_ids: [first, second], action: 'move', value: filing.id }],
    [`/locations/${filing.id}/apply-all`, { entry_ids: [first, second] }],
    ['/collection/bulk', { entry_ids: [first, second], action: 'move', value: null }],
  ]) {
    assert.strictEqual((await request('POST', route, body)).status, 500);
    assert.deepStrictEqual(await db.all('SELECT * FROM collection ORDER BY id'), beforeFiling,
      `${route}: a later filing failure rolls back earlier moves`);
  }
  await db.run('DROP TRIGGER reject_batch_filing');
  assert.strictEqual((await request('POST', `/locations/${filing.id}/apply-all`, { entry_ids: [first, second] })).body.filed, 2);
  assert.strictEqual((await request('POST', '/collection/bulk', {
    entry_ids: [first, second], action: 'move', value: null
  })).body.affected, 2);

  const collectionRouter = require('../src/routes/collection');
  const prepared = await db.get("SELECT * FROM card_cache WHERE id = 'a'");
  const beforeOversize = await db.all('SELECT * FROM collection ORDER BY id');
  await db.run(`CREATE TRIGGER reject_add_attempt BEFORE INSERT ON collection
    BEGIN SELECT RAISE(ABORT, 'oversize request attempted a write'); END`);
  for (const [route, body] of [
    ['/collection', { card_id: 'a', quantity: 10001 }],
    ['/collection/bulk-add', { card_ids: ['a', 'b'], quantity: 6000 }],
    ['/collection/bulk-add', { card_ids: ['a', 'b'], quantity: 6000, stackable: true, grader: 'PSA' }],
  ]) {
    assert.strictEqual((await request('POST', route, body)).status, 400, 'expansion is rejected before any insert');
  }
  await assert.rejects(db.withTransaction(() => collectionRouter.addCardToCollection(
    { id: user }, { card_id: 'a', quantity: 10001 }, prepared, true
  )), error => error.status === 400, 'prepared/inTransaction callers cannot bypass the row limit');

  const draftIds = [];
  for (let i = 0; i < 41; i++) {
    draftIds.push((await db.run('INSERT INTO scan_drafts (user_id, card_id, quantity) VALUES (?, ?, 250)', [user, 'a'])).lastID);
  }
  assert.strictEqual((await request('POST', '/scan-drafts/commit', { draft_ids: draftIds })).status, 400);
  assert.strictEqual((await db.get('SELECT COUNT(*) AS count FROM scan_drafts WHERE user_id = ?', [user])).count, 41,
    'an oversized draft batch retains every draft');
  const mtgjsonApi = require('../src/mtgjsonApi');
  const originalGetDeck = mtgjsonApi.getDeck;
  try {
    mtgjsonApi.getDeck = async () => ({ name: 'Oversized product', mainBoard: [
      { name: 'Card A', setCode: 'test', number: '1', count: 6000 },
      { name: 'Card B', setCode: 'test', number: '2', count: 6000 },
    ] });
    const beforeContainers = await db.all('SELECT * FROM locations ORDER BY id');
    assert.strictEqual((await request('POST', '/mtg-decks/oversize/import', { create_container: true })).status, 400);
    assert.deepStrictEqual(await db.all('SELECT * FROM locations ORDER BY id'), beforeContainers);
  } finally {
    mtgjsonApi.getDeck = originalGetDeck;
  }
  assert.deepStrictEqual(await db.all('SELECT * FROM collection ORDER BY id'), beforeOversize);
  await db.run('DROP TRIGGER reject_add_attempt');
  const stacked = await collectionRouter.addCardToCollection(
    { id: user }, { card_id: 'a', quantity: 2147483648, stackable: true }, prepared
  );
  assert.strictEqual((await db.get('SELECT quantity FROM collection WHERE id = ?', [stacked.id])).quantity, 2147483648,
    'large stored quantities do not expand into individual rows');

  assert.strictEqual((await request('POST', '/collection/bulk', {
    entry_ids: [first], action: 'move', value: filing.id
  })).status, 200);
  assert.strictEqual((await request('POST', `/locations/${filing.id}/transfer`, {
    inventory_type: 'graveyard'
  })).status, 200, 'whole-container archival may retain checked-out copies');
  const archived = await db.get('SELECT * FROM collection WHERE id = ?', [first]);
  assert.strictEqual(archived.list_type, 'graveyard');
  assert.strictEqual((await request('POST', '/collection/bulk', {
    entry_ids: [first], action: 'list_type', value: 'graveyard'
  })).status, 200, 'archived reserved copies also allow a no-op transfer');
  for (const value of ['collection', 'arena', 'wishlist']) {
    assert.strictEqual((await request('POST', '/collection/bulk', {
      entry_ids: [first], action: 'list_type', value
    })).status, 409, 'archived reservations cannot be detached from their inventory');
  }
  assert.deepStrictEqual(await db.get('SELECT * FROM collection WHERE id = ?', [first]), archived);
  assert.deepStrictEqual(await db.all('SELECT * FROM deck_card_allocations'), reservation);
  const destination = await location(user, 'Concurrent destination');
  const moving = await entry('b', 1);
  const beforeMove = await db.get('SELECT * FROM collection WHERE id = ?', [moving]);
  const cardApi = require('../src/utils/cardApi');
  const originalPrinting = cardApi.printingInLanguage;
  let release, entered;
  const pending = new Promise(resolve => { release = resolve; });
  const resolving = new Promise(resolve => { entered = resolve; });
  cardApi.printingInLanguage = async () => { entered(); await pending; return null; };
  let update;
  try {
    update = request('PUT', `/collection/${moving}`, { location_id: destination.id, language: 'German' });
    await resolving;
    assert.strictEqual((await request('POST', `/locations/${destination.id}/transfer`, { inventory_type: 'graveyard' })).status, 200);
    release();
    assert.strictEqual((await update).status, 400, 'placement validates the destination after provider work');
    assert.deepStrictEqual(await db.get('SELECT * FROM collection WHERE id = ?', [moving]), beforeMove);
  } finally {
    release();
    if (update) await update;
    cardApi.printingInLanguage = originalPrinting;
  }

  // Set Code rules read card_cache.set_id, and a rejected bulk move leaves the card filed.
  await db.run("INSERT INTO card_cache (id, name, set_id) VALUES ('lea', 'Alpha card', 'lea'), ('leb', 'Beta card', 'leb')");
  const setOnly = await location(user, 'Alpha only');
  await db.run("UPDATE locations SET rule_type = 'compound', rule_config = ? WHERE id = ?",
    [JSON.stringify({ rules: [{ action: 'include', field: 'set_id', operator: 'equals', value: 'lea' }] }), setOnly.id]);
  const home = await location(user, 'Home');
  const alpha = await entry('lea', 1, home.compartments[0], home.id);
  const beta = await entry('leb', 1, home.compartments[0], home.id);
  const setMove = (await request('POST', '/collection/bulk', { entry_ids: [alpha, beta], action: 'move', value: setOnly.id })).body;
  assert.strictEqual(setMove.message, 'Moved 1 of 2 card(s)');
  assert.strictEqual(setMove.affected, 1);
  assert.strictEqual((await db.get('SELECT location_id FROM collection WHERE id = ?', [alpha])).location_id, setOnly.id);
  assert.deepStrictEqual(await db.get('SELECT location_id, compartment_id FROM collection WHERE id = ?', [beta]),
    { location_id: home.id, compartment_id: home.compartments[0] }, 'a rejected card stays where it was');
  assert.strictEqual((await request('POST', '/collection/bulk', { entry_ids: [beta], action: 'move', value: 'abc' })).status, 400);
  // Re-sort returns cards the container cannot place to Unassigned instead of hiding them.
  await db.run('UPDATE collection SET location_id = ?, compartment_id = NULL, position = 0 WHERE id = ?', [setOnly.id, beta]);
  assert.strictEqual((await request('POST', `/locations/${setOnly.id}/resort`, {})).status, 200);
  assert.strictEqual((await db.get('SELECT location_id FROM collection WHERE id = ?', [beta])).location_id, null);
  assert.strictEqual((await db.get('SELECT location_id FROM collection WHERE id = ?', [alpha])).location_id, setOnly.id);

  // Values the schema would reject are 400s at the boundary, not constraint 500s.
  for (const [method, route, body] of [
    ['POST', '/collection', { card_id: 'mtg-a', condition: 'Mint' }],
    ['POST', '/collection', { card_id: 'mtg-a', printing: 'Shiny' }],
    ['POST', '/collection', { card_id: 'mtg-a', purchase_price: 'free' }],
    ['PUT', `/collection/${alpha}`, { condition: 'Mint' }],
    ['PUT', `/collection/${alpha}`, { printing: 'Shiny' }],
    ['PUT', `/collection/${alpha}`, { purchase_price: -1 }],
    ['POST', '/locations', { name: 'Crate', type: 'Crate' }],
    ['PUT', `/locations/${home.id}`, { type: 'Crate' }],
  ]) {
    assert.strictEqual((await request(method, route, body)).status, 400, `${method} ${route} ${JSON.stringify(body)}`);
  }
  console.log('inventorymutations.test.js passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await new Promise(resolve => db.dbConnection.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});
