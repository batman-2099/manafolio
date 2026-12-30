const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manafolio-stale-refresh-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.DEFAULT_ADMIN_PASSWORD = 'stale-refresh-test';
process.env.SCRYFALL_GAP_SCALE = '0';
const db = require('../src/db');
const api = require('../src/scryfallApi');
const originalPost = api.client.post;
const originalGet = api.client.get;
const originalTimezone = process.env.TZ;
const originalNow = Date.now;
const now = Date.now();
Date.now = () => now;
const ageLimit = 3 * 24 * 60 * 60 * 1000;
const raw = {
  id: '11111111-1111-4111-8111-111111111111', name: 'Refresh A', set: 'tst',
  collector_number: '1', lang: 'en', image_uris: {}, prices: { usd: '1.00' },
};
const misses = identifiers => ({ data: { data: [], not_found: identifiers } });
const timestamp = age => new Date(now - age).toISOString().slice(0, 19).replace('T', ' ');
const search = name => api.searchCards({ name, lang: 'English' });
// A queued no-network request is a barrier for every refresh already scheduled by search.
const drain = async () => {
  await api.scryGetRetried('/sets');
  await new Promise(resolve => setImmediate(resolve));
};

async function main() {
  try {
    await db.initDb();
    await api.cacheCards([api.normalizeCard(raw)]);
    api.client.get = async () => ({ data: {} });
    let batches = [];
    api.client.post = async (_url, body) => { batches.push(body.identifiers); return misses(body.identifiers); };
    for (const [timezone, age, expected] of [
      ['America/New_York', ageLimit + 60 * 60 * 1000, 1],
      ['Asia/Tokyo', ageLimit - 60 * 60 * 1000, 0],
    ]) {
      process.env.TZ = timezone;
      batches = [];
      await db.run('UPDATE card_cache SET last_updated = ?', [timestamp(age)]);
      const cached = await search('Refresh A');
      assert.strictEqual(cached.cards[0].id, `mtg-${raw.id}`);
      await drain();
      assert.strictEqual(batches.length, expected, `${timezone} interprets SQLite timestamps as UTC`);
    }

    const other = { ...raw, id: '22222222-2222-4222-8222-222222222222', name: 'Refresh B', collector_number: '2' };
    await api.cacheCards([api.normalizeCard(other)]);
    await db.run('UPDATE card_cache SET last_updated = ?', [timestamp(ageLimit + 24 * 60 * 60 * 1000)]);
    batches = [];
    let release;
    const blocked = new Promise(resolve => { release = resolve; });
    api.client.post = async (_url, body) => {
      batches.push(body.identifiers);
      await blocked;
      return misses(body.identifiers);
    };
    await search('Refresh A');
    const overlapping = await Promise.all([search('Refresh'), search('Refresh'), search('Refresh A')]);
    assert.deepStrictEqual(overlapping[0].cards.map(card => card.name).sort(), ['Refresh A', 'Refresh B'],
      'cached searches finish while a refresh is blocked');
    release();
    await drain();
    assert.deepStrictEqual(batches, [[{ id: raw.id }], [{ id: other.id }]],
      'overlapping searches refresh each stale ID once, without suppressing newly encountered IDs');
    await search('Refresh A');
    await drain();
    assert.strictEqual(batches.length, 3, 'successful completion releases the ID for a later refresh');

    let attempts = 0;
    api.client.post = async () => { attempts++; throw new Error('offline fixture'); };
    await search('Refresh A');
    await drain();
    await search('Refresh A');
    await drain();
    assert.strictEqual(attempts, 2, 'failed refreshes release their IDs instead of blocking all future refreshes');

    const citadel = { ...raw, id: 'd5f88c3d-b17b-46aa-a573-449350f95d46', name: 'Asgardian Citadel',
      type_line: 'Land', colors: [], produced_mana: ['R', 'W'], color_identity: ['R', 'W'] };
    const citadelId = `mtg-${citadel.id}`;
    await api.cacheCards([api.normalizeCard(citadel)]);
    await db.run("UPDATE card_cache SET types = '[]', produced_mana = NULL WHERE id = ?", [citadelId]);
    await db.run('INSERT INTO collection (card_id, user_id, quantity) VALUES (?, 1, 1)', [citadelId]);
    await require('../src/utils/priceHelpers').markPricesSwept('mtg');
    assert.strictEqual(await require('../src/utils/priceHelpers').shouldSweepPrices('mtg'), false);
    let repairs = 0;
    api.client.post = async (_url, body) => {
      repairs++;
      assert.deepStrictEqual(body.identifiers, [{ id: citadel.id }], 'repair only requests lands missing production metadata');
      return { data: { data: [citadel], not_found: [] } };
    };
    await db.run('UPDATE app_settings SET price_refresh_days = 0 WHERE id = 1');
    await api.updateCollectionPrices();
    assert.strictEqual(repairs, 0, 'explicitly disabled automatic refresh stays disabled');
    await db.run('UPDATE app_settings SET price_refresh_days = 1 WHERE id = 1');
    await api.updateCollectionPrices();
    const repaired = await api.searchCards({ scope: 'collection', userId: 1, name: citadel.name });
    assert.deepStrictEqual(repaired.cards[0].types, ['Red', 'White'], 'collection matching sees repaired multicolor land metadata even when prices were just refreshed');
    assert.deepStrictEqual((await api.getCardById(citadelId)).produced_mana, ['R', 'W']);
    // Only a Scryfall UUID may reach the provider path; provider failures are not "not found".
    const requested = [];
    api.client.get = async url => { requested.push(url); return { data: {} }; };
    assert.strictEqual(await api.getCardById('mtg-search?q=e:lea'), null);
    assert.deepStrictEqual(requested, [], 'a non-UUID id is never interpolated into a provider path');
    api.client.get = async () => { throw new Error('Provider unavailable'); };
    await assert.rejects(api.getCardById('mtg-00000000-0000-4000-8000-00000000abcd'), /Provider unavailable/);
    api.client.get = async () => ({ data: {} });
    await api.updateCollectionPrices();
    assert.strictEqual(repairs, 1, 'successfully repaired lands do not repeatedly bypass the price interval');
    console.log('scryfallstalerefresh.test.js: UTC age and per-ID refresh lifecycle passed');
  } finally {
    api.client.post = originalPost;
    api.client.get = originalGet;
    Date.now = originalNow;
    if (originalTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimezone;
    await new Promise(resolve => db.dbConnection.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
