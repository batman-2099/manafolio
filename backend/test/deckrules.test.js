const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manafolio-deck-rules-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.DEFAULT_ADMIN_PASSWORD = 'test-admin-password';
const db = require('../src/db');
const { isBasicLand, validateDeckAddition } = require('../src/utils/deckRules');

function testClassification() {
  // MTG basic land exempt; nonbasic land is not.
  assert.strictEqual(isBasicLand({ name: 'Forest', supertype: 'Land', subtypes: '["Basic","Forest"]' }, 'mtg'), true);
  assert.strictEqual(isBasicLand({ name: 'Fabled Passage', supertype: 'Land', subtypes: '["Land"]' }, 'mtg'), false);
  assert.strictEqual(isBasicLand({ name: 'Hallowed Fountain', supertype: 'Land', subtypes: '["Plains","Island"]' }, 'mtg'), false);
  assert.strictEqual(isBasicLand({ name: 'Snow-Covered Forest', supertype: 'Land', subtypes: '[]' }, 'mtg'), true);
}

async function main() {
  try {
    testClassification();
    await db.initDb();
    await db.run(`INSERT INTO card_cache (id, name, game, supertype) VALUES
      ('p1', 'Llanowar Elves', 'mtg', 'Creature'), ('p2', 'Llanowar Elves', 'mtg', 'Creature'),
      ('land', 'Forest', 'mtg', 'Land')`);
    await db.run(`INSERT INTO collection (card_id, user_id, quantity, list_type)
      VALUES ('p1', 1, 3, 'collection'), ('p1', 1, 1, 'arena')`);
    const deckId = (await db.run("INSERT INTO decks (name, user_id) VALUES ('Rules', 1)")).lastID;
    const base = { deckId, userId: 1, cardId: 'p1' };
    assert.strictEqual((await validateDeckAddition({ ...base, newQty: 3 })).ok, true);
    assert.match((await validateDeckAddition({ ...base, newQty: 4 })).error, /only own 3/);

    await db.run("INSERT INTO deck_cards (deck_id, card_id, quantity) VALUES (?, 'p2', 2)", [deckId]);
    assert.match((await validateDeckAddition({ ...base, newQty: 3 })).error, /more than 4/);
    assert.strictEqual((await validateDeckAddition({ ...base, newQty: 2 })).ok, true);

    const land = { ...base, cardId: 'land', mode: 'draft' };
    assert.strictEqual((await validateDeckAddition({ ...land, newQty: 2147483647 })).ok, true);
    for (const newQty of [0.5, '1x', 2147483648, 1e21]) {
      assert.strictEqual((await validateDeckAddition({ ...land, newQty })).ok, false, String(newQty));
    }
    console.log('deckrules.test.js passed');
  } finally {
    await new Promise(resolve => db.dbConnection.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
