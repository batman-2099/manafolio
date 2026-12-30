const axios = require('axios');
const db = require('./db');
const { parseCardRow, parseSqliteUtc, recordPrice, shouldSweepPrices, markPricesSwept, priceRefreshDays } = require('./utils/priceHelpers');
const { parseSetList } = require('./utils/setQuery');
const cardSearchSql = require('./utils/cardSearchSql');
const languages = require('./utils/languages');
const { cacheNormalizedCards } = require('./utils/cardCache');
const { BASIC_LAND_COLORS, normalizeMtgColorIdentity } = require('./utils/mtgColors');
const scryfallBulk = require('./scryfallBulk');

// Scryfall needs no API key but asks callers to identify themselves and accept
// JSON. See https://scryfall.com/docs/api. IDs from Scryfall are UUIDs / set-num
// slugs; prefix them with "mtg-" to keep provider namespaces distinct.
const client = axios.create({
  baseURL: 'https://api.scryfall.com',
  timeout: 6000,
  headers: { 'User-Agent': 'Manafolio/1.0', 'Accept': 'application/json' }
});

// Search, per-set fetches and the background price sweep all hit Scryfall and
// can run concurrently, so every request goes through one serialized queue —
// a global limiter beats per-caller delays that can't see each other.
//
// Scryfall publishes HARD, PER-ENDPOINT limits, and the card endpoints this app
// leans on are the strict ones — not the 10/second that applies to everything
// else. From https://scryfall.com/docs/api/rate-limits:
//   /cards/search, /cards/named, /cards/random, /cards/collection — 2/second
//   /cards/manifest — 10/minute
//   all other methods — 10/second
// A single 120ms gap was ~4x over the limit on exactly the endpoints search and
// the price sweep use, which is what earned the 429s.
// SCRYFALL_GAP_SCALE exists so the e2e suite, which stubs the HTTP layer
// entirely, isn't paced against a real API it never contacts. Never set it
// below 1 against api.scryfall.com — exceeding these limits risks a ban.
const GAP_SCALE = Number.isFinite(Number(process.env.SCRYFALL_GAP_SCALE))
  ? Number(process.env.SCRYFALL_GAP_SCALE)
  : 1;
const ENDPOINT_GAPS = [
  [/^\/cards\/(search|named|random|collection)\b/, 500 * GAP_SCALE],
  [/^\/cards\/manifest\b/, 10000 * GAP_SCALE],
];
const SCRYFALL_MIN_GAP_MS = 100 * GAP_SCALE; // floor for "all other methods" (10/second)
// A 429 says "everything you are sending is too much", so backing off only the
// request that got it is useless — the queue behind it keeps firing at full rate
// and keeps the penalty alive. `cooldownUntil` pauses EVERY request until the
// window Scryfall asked for has passed. Default 60s: that is what its 429 body
// asks for when no Retry-After header is sent.
const SCRYFALL_DEFAULT_COOLDOWN_MS = 60000;
let scryfallQueue = Promise.resolve();
let lastScryfallAt = 0;
let cooldownUntil = 0;
// Per-endpoint clocks. The limits are per endpoint, so a search and a /sets call
// don't have to wait on each other beyond the global 10/second floor.
const lastByEndpoint = new Map();
const refreshingPriceIds = new Set();

// Which bucket a URL falls in. Callers pass both relative ('/cards/search?...')
// and absolute (Scryfall's own next_page links) URLs, so read just the path.
function endpointGap(url) {
  let path = String(url || '');
  if (/^https?:\/\//i.test(path)) {
    try { path = new URL(path).pathname; } catch { /* fall through to raw */ }
  }
  path = path.split('?')[0];
  for (const [pattern, gap] of ENDPOINT_GAPS) {
    if (pattern.test(path)) return { key: pattern.source, gap };
  }
  return { key: 'default', gap: SCRYFALL_MIN_GAP_MS };
}

// How long this request must wait: its own endpoint's gap, the global floor,
// and any active 429 cooldown — whichever is longest.
function waitFor(url) {
  const now = Date.now();
  const { key, gap } = endpointGap(url);
  return {
    key,
    ms: Math.max(
      cooldownUntil - now,
      gap - (now - (lastByEndpoint.get(key) || 0)),
      SCRYFALL_MIN_GAP_MS - (now - lastScryfallAt),
      0
    )
  };
}

function noteRateLimit(error) {
  if (!error.response || error.response.status !== 429) return false;
  const ra = parseInt(error.response.headers?.['retry-after'], 10);
  const waitMs = Number.isFinite(ra) ? ra * 1000 : SCRYFALL_DEFAULT_COOLDOWN_MS;
  const until = Date.now() + waitMs;
  if (until > cooldownUntil) {
    cooldownUntil = until;
    console.warn(`Scryfall rate-limited us — pausing all Scryfall traffic for ${Math.round(waitMs / 1000)}s.`);
  }
  return true;
}

// ponytail: GET and POST share one queue and cooldown, including retries.
function scryRequest(url, request, onProgress) {
  const run = scryfallQueue.then(async () => {
    // Re-check after waiting: a 429 may have armed the cooldown while queued.
    for (let w = waitFor(url); w.ms > 0; w = waitFor(url)) {
      if (cooldownUntil > Date.now()) {
        onProgress?.({ stage: 'retry', seconds: Math.ceil((cooldownUntil - Date.now()) / 1000) });
      }
      await new Promise(r => setTimeout(r, w.ms));
    }
    const { key } = endpointGap(url);
    lastScryfallAt = Date.now();
    lastByEndpoint.set(key, lastScryfallAt);
    try {
      return await request();
    } catch (error) {
      noteRateLimit(error);
      throw error;
    }
  });
  // Keep the chain alive regardless of this request's outcome.
  scryfallQueue = run.then(() => {}, () => {});
  return run;
}

function scryGet(url, config, onProgress) {
  return scryRequest(url, () => client.get(url, config), onProgress);
}

async function scryRequestRetried(url, request, retries = 4, onProgress) {
  let lastError;
  for (let i = 0; i < retries; i++) {
    try {
      return await scryRequest(url, request, onProgress);
    } catch (error) {
      lastError = error;
      if (error.response && error.response.status === 429 && i < retries - 1) continue;
      throw error;
    }
  }
  throw lastError;
}

// Queue + 429 retry, returning the raw axios response with paging metadata.
// The shared cooldown handles the wait; retries re-queue behind it.
function scryGetRetried(url, config, retries = 4, onProgress) {
  return scryRequestRetried(url, () => client.get(url, config), retries, onProgress);
}

function scryPostRetried(url, body, config, retries = 4, onProgress) {
  return scryRequestRetried(url, () => client.post(url, body, config), retries, onProgress);
}

// Every /cards/search page from `url` on. next_page is provider-supplied, so it is
// followed only on Scryfall's search path, never twice, and never through a redirect.
async function* searchPages(url, onProgress) {
  const visited = new Set();
  while (url) {
    const parsed = new URL(url, 'https://api.scryfall.com');
    if (parsed.origin !== 'https://api.scryfall.com' || parsed.pathname !== '/cards/search' || visited.has(parsed.href)) {
      throw new Error('Invalid set catalog pagination');
    }
    visited.add(parsed.href);
    let response;
    try {
      response = await scryGetRetried(url, { maxRedirects: 0 }, undefined, onProgress);
    } catch (error) {
      // Only the first search can be empty. A missing continuation is a failed lookup.
      if (visited.size === 1 && error.response?.status === 404 && error.response.data?.object === 'error'
          && error.response.data.code === 'not_found') return;
      throw error;
    }
    const { data } = response;
    if (!Array.isArray(data?.data) || !data.data.length || typeof data.has_more !== 'boolean') {
      throw new Error('Incomplete set catalog page');
    }
    if (data.has_more && (typeof data.next_page !== 'string' || !data.next_page)) {
      throw new Error('Incomplete set catalog pagination');
    }
    yield data;
    url = data.has_more ? data.next_page : null;
  }
}

// Scryfall's bulk lookup takes at most 75 identifiers per request.
const COLLECTION_BATCH = 75;

const COLOR_NAMES = { W: 'White', U: 'Blue', B: 'Black', R: 'Red', G: 'Green' };
const CACHE_AGE_LIMIT_MS = 1000 * 60 * 60 * 24 * 3; // 3 days

// Scryfall has NO `lang` query parameter. Language is a search keyword, and
// non-English printings stay hidden unless include_multilingual is set —
// verified: `q=!"Lightning Bolt" unique:prints&lang=ja` returns 64 English
// prints, while `q=!"Lightning Bolt" lang:ja unique:prints` with
// include_multilingual=true returns the 18 Japanese ones. Passing lang as a
// parameter (what this file did before) is silently ignored, so every "foreign"
// search quietly came back in English.
// English adds nothing to the query: that is already Scryfall's default, and
// staying on the exact old query string keeps the English path byte-identical.
function langSearch(q, lang) {
  const code = languages.resolve(lang).scryfall;
  if (code === 'en') return { q, params: '' };
  return { q: `${q} lang:${code}`, params: '&include_multilingual=true' };
}

// Normalize Scryfall cards, using the front face when metadata lives on card_faces.
function normalizeCard(raw, lang) {
  const face = (!raw.image_uris && Array.isArray(raw.card_faces) && raw.card_faces.length)
    ? raw.card_faces[0]
    : raw;
  // The response's own `lang` is authoritative — a printing only exists in one
  // language, and trusting the requested one mislabels the English fallbacks
  // Scryfall returns when a card was never printed in the language asked for.
  const language = languages.toName(raw.lang || lang);
  const imgSrc = raw.image_uris || face.image_uris || {};
  const typeLine = raw.type_line || face.type_line || '';
  const name = face.name || raw.name || '';
  const producedColors = /\bLand\b/.test(typeLine)
    ? [...new Set((raw.produced_mana || face.produced_mana || []).filter(color => Object.hasOwn(COLOR_NAMES, color)))]
    : [];
  const colors = Object.hasOwn(BASIC_LAND_COLORS, name)
    ? [BASIC_LAND_COLORS[name]] : producedColors.length > 1 ? producedColors : raw.colors || face.colors || [];
  // USD first, then EUR — and never a mix of the two in one row.
  //
  // Scryfall quotes `usd` from TCGplayer and `eur` from Cardmarket, and which one it
  // has depends on where the printing is actually sold. TCGplayer lists English
  // Magic almost completely (96,090 of 103,656 English rows here carry a usd price)
  // and non-English barely at all, which is why reading usd alone left whole
  // languages at $0.00: Spanish 241 of 1,205 priced, Italian 53 of 194, Simplified
  // Chinese 11 of 61. Those are European and Asian printings sold on Cardmarket,
  // where a eur price usually does exist.
  //
  // The currency is recorded per row (price_currency) rather than converted, because
  // an exchange rate is a live number this app has no source for, and a stale
  // hardcoded one silently misprices a collection. Falling back per row also keeps
  // every column in a row in ONE currency — a normal price in USD next to a foil
  // price in EUR would make the pair meaningless.
  const prices = raw.prices || {};
  const money = (v) => (v != null ? parseFloat(v) : null);
  const eurOnly = money(prices.usd) == null && money(prices.usd_foil) == null
    && (money(prices.eur) != null || money(prices.eur_foil) != null);
  const currency = eurOnly ? 'EUR' : 'USD';
  const usd = eurOnly ? money(prices.eur) : money(prices.usd);
  const usdFoil = eurOnly ? money(prices.eur_foil) : money(prices.usd_foil);
  const cmc = raw.cmc != null ? parseFloat(raw.cmc) : null;
  const colorIdentity = normalizeMtgColorIdentity(raw.color_identity || face.color_identity, typeLine, raw.name || face.name);

  // Missing metadata stays unknown; ordinary legendary crowns are still regular.
  let printingTreatments = null;
  if (typeof raw.frame === 'string' && raw.frame
      && ['black', 'white', 'borderless', 'silver', 'gold', 'yellow'].includes(raw.border_color)
      && typeof raw.full_art === 'boolean') {
    const effects = Array.isArray(raw.frame_effects) ? raw.frame_effects : [];
    const treatments = [];
    if (raw.border_color === 'borderless') treatments.push('borderless');
    if (effects.includes('extendedart')) treatments.push('extendedart');
    if (effects.includes('showcase')) treatments.push('showcase');
    if (['1993', '1997'].includes(raw.frame)) treatments.push('retro');
    if (raw.full_art) treatments.push('fullart');
    printingTreatments = treatments.length ? treatments
      : ['2003', '2015'].includes(raw.frame) ? ['regular'] : null;
  }

  return {
    id: `mtg-${raw.id}`,
    name,
    // The card game itself lives in the dedicated `game` column; `supertype`
    // just tags these as Magic cards for UI that keys off it.
    supertype: 'MTG',
    subtypes: typeLine.split(/[^A-Za-z]+/).filter(Boolean),
    types: colors.map(c => COLOR_NAMES[c] || c),
    rarity: raw.rarity ? raw.rarity.charAt(0).toUpperCase() + raw.rarity.slice(1) : 'Common',
    set_id: raw.set || '',
    set_name: raw.set_name || '',
    number: raw.collector_number || '',
    image_url: imgSrc.normal || imgSrc.large || imgSrc.small || '',
    image_url_back: raw.card_faces?.[1]?.image_uris?.normal || raw.card_faces?.[1]?.image_uris?.large || null,
    name_back: raw.card_faces?.[1]?.printed_name || raw.card_faces?.[1]?.name || null,
    price_trend: usd != null ? usd : (usdFoil != null ? usdFoil : 0),
    price_normal: usd,
    price_holofoil: usdFoil,
    price_avg1: null,
    price_avg7: null,
    price_avg30: null,
    cmc: cmc,
    color_identity: colorIdentity,
    printing_treatments: printingTreatments,
    produced_mana: raw.produced_mana || face.produced_mana || [],
    finishes: Array.isArray(raw.finishes) && raw.finishes.every(value => typeof value === 'string') ? raw.finishes : null,
    promo_types: Array.isArray(raw.promo_types) && raw.promo_types.every(value => typeof value === 'string')
      ? raw.promo_types : raw.promo_types == null && Array.isArray(raw.finishes) ? [] : null,
    game: 'mtg',
    // Which printing this row IS. The quick-add form defaults the copy's language
    // to it, so adding a Japanese card no longer files it as English.
    language,
    // The name as actually printed on a non-English card ("稲妻"). `name` above
    // stays English on purpose: it is what deck lists, marketplace links and the
    // next Scryfall lookup need. Null for English printings, which have none.
    printed_name: raw.printed_name || face.printed_name || null,
    // Scryfall's own marketplace links for THIS printing. Worth storing rather
    // than rebuilding: they search the English name, which is what TCGplayer and
    // Cardmarket actually index, so they resolve for a Japanese printing too.
    tcgplayer_url: raw.purchase_uris?.tcgplayer || null,
    cardmarket_url: raw.purchase_uris?.cardmarket || null,
    // The TCGplayer product id, which `purchase_uris.tcgplayer` only sometimes
    // contains: when Scryfall has no product for a printing it wraps a name
    // SEARCH in the same affiliate link, indistinguishable from the outside
    // without parsing the URL. The id says so plainly — a card either has one or
    // is not listed on TCGplayer.
    //
    // `tcgplayer_etched_id` is the fallback because an etched-only printing (some
    // Commander foils) carries no plain id, and etched is still the right product
    // to link at: it is the one TCGplayer actually sells for that printing.
    tcgplayer_product_id: raw.tcgplayer_id ?? raw.tcgplayer_etched_id ?? null,
    // Scryfall's `prices.usd` is TCGplayer's number and `prices.eur` Cardmarket's,
    // so the currency names the marketplace too (see the fallback above).
    price_source: 'scryfall',
    price_currency: currency
  };
}

const cacheCards = (cards) => cacheNormalizedCards(cards, 'mtg');


// Look up many known cards in as few requests as possible. Rows are matched by
// Scryfall id when we hold one, else set_id + number, else name. Returns
// normalized cards plus, for each, the row it came from, so callers can write
// back against their own ids without trusting the response to preserve order.
//
// The id form matters for more than precision: /cards/collection identifiers
// have no language field, so a {set, collector_number} lookup always answers
// with the ENGLISH printing. Every row here came from card_cache, whose id IS
// that printing's own Scryfall id — including for a Japanese card — so asking by
// id is the only way a non-English row gets its own prices refreshed instead of
// silently re-fetching the English one.
const scryfallUuid = (id) => {
  const raw = String(id || '').replace(/^mtg-/, '');
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw) ? raw : null;
};

const rowName = row => String(row.name || '').toLowerCase();

async function fetchSetScopedRows(rows, onProgress) {
  const bySet = new Map();
  for (const row of rows) {
    const set = String(row.set_id || '').toLowerCase();
    if (!bySet.has(set)) bySet.set(set, new Map());
    const names = bySet.get(set);
    const name = rowName(row);
    if (!names.has(name)) names.set(name, []);
    names.get(name).push(row);
  }

  const cards = [];
  const pairs = [];
  let processed = 0;
  for (const [set, names] of bySet) {
    const entries = [...names.entries()];
    for (let i = 0; i < entries.length; i += 30) {
      const chunk = entries.slice(i, i + 30);
      onProgress?.({ stage: 'lookup', current: processed, total: rows.length, set });
      const exactNames = chunk.map(([name]) => `!"${name.replace(/"/g, '\\"')}"`).join(' or ');
      const url = `/cards/search?q=${encodeURIComponent(`e:${set} (${exactNames})`)}`;
      const resolved = new Set();
      for await (const data of searchPages(url, onProgress)) {
        for (const raw of data.data) {
          const norm = normalizeCard(raw);
          const name = [norm.name, raw.name].map(value => String(value || '').toLowerCase()).find(value => names.has(value));
          if (!name || resolved.has(name)) continue;
          resolved.add(name);
          cards.push(norm);
          for (const row of names.get(name)) pairs.push({ row, card: norm });
        }
      }
      if (onProgress) {
        processed += chunk.reduce((count, [, matchingRows]) => count + matchingRows.length, 0);
        onProgress({ stage: 'lookup', current: processed, total: rows.length, set });
      }
    }
  }
  return { cards, pairs };
}

async function bulkFetchByIdentifier(rows, onProgress, { localFirst = false } = {}) {
  // Imports may use the daily snapshot; price sweeps and stale-cache refreshes
  // deliberately keep the API-only default.
  if (localFirst) {
    onProgress?.({ stage: 'local-lookup', total: rows.length });
    const local = await scryfallBulk.resolveRows(rows);
    const byId = new Map();
    const pairs = local.pairs.map(({ row, raw }) => {
      if (!byId.has(raw.id)) byId.set(raw.id, normalizeCard(raw));
      return { row, card: byId.get(raw.id) };
    });
    onProgress?.({ stage: 'local-resolved', matched: pairs.length, unmatched: local.unmatchedRows.length });
    let remote = { cards: [], pairs: [], notFound: 0, unmatchedRows: [] };
    if (local.unmatchedRows.length) {
      onProgress?.({ stage: 'api-fallback', total: local.unmatchedRows.length });
      remote = await bulkFetchByIdentifier(local.unmatchedRows, onProgress && (event => {
        if (event.stage !== 'resolved') onProgress(event);
      }));
    }
    pairs.push(...remote.pairs);
    onProgress?.({ stage: 'resolved', current: rows.length, total: rows.length, matched: pairs.length, unmatched: remote.unmatchedRows.length });
    return { cards: [...byId.values(), ...remote.cards], pairs, notFound: remote.notFound, unmatchedRows: remote.unmatchedRows };
  }
  const cards = [];
  const pairs = [];
  let notFound = 0;
  const collectionRows = [];
  const setScopedRows = [];
  onProgress?.({ stage: 'lookup', current: 0, total: rows.length });

  for (const row of rows) {
    const uuid = scryfallUuid(row.id || row.card_id);
    const setId = row.set_id != null ? String(row.set_id).toLowerCase() : '';
    const num = row.number != null ? String(row.number) : '';
    if (!uuid && setId && !num) setScopedRows.push(row);
    else collectionRows.push(row);
  }

  for (let i = 0; i < collectionRows.length; i += COLLECTION_BATCH) {
    const chunk = collectionRows.slice(i, i + COLLECTION_BATCH);
    const byKey = new Map();
    const identifiers = [];
    for (const row of chunk) {
      const uuid = scryfallUuid(row.id || row.card_id);
      const setId = row.set_id != null ? String(row.set_id).toLowerCase() : '';
      const num = row.number != null ? String(row.number) : '';
      const key = uuid ? `id:${uuid.toLowerCase()}`
        : setId && num ? `sn:${setId}|${num.toLowerCase()}`
          : `n:${rowName(row)}`;
      if (!byKey.has(key)) {
        byKey.set(key, []);
        identifiers.push(uuid ? { id: uuid } : setId && num
          ? { set: setId, collector_number: num } : { name: row.name || '' });
      }
      byKey.get(key).push(row);
    }

    const { data } = await scryPostRetried('/cards/collection', { identifiers }, undefined, undefined, onProgress);
    if (!Array.isArray(data?.data) || !Array.isArray(data.not_found)
        || (data.has_more !== undefined && data.has_more !== false)
        || data.not_found.some(item => !item?.id && !item?.name && !(item?.set && item.collector_number))) {
      throw new Error('Incomplete Scryfall collection response');
    }
    notFound += data.not_found.length;
    for (const raw of data.data) {
      if (!raw?.id || !raw.name || !raw.set || !raw.collector_number) throw new Error('Incomplete Scryfall collection card');
      const norm = normalizeCard(raw);
      let matched = false;
      for (const key of [
        `id:${String(raw.id).toLowerCase()}`,
        `sn:${String(norm.set_id).toLowerCase()}|${String(norm.number).toLowerCase()}`,
        `n:${rowName(raw)}`,
        `n:${rowName(norm)}`,
      ]) {
        const matchingRows = byKey.get(key);
        if (!matchingRows) continue;
        for (const row of matchingRows) pairs.push({ row, card: norm });
        byKey.delete(key);
        matched = true;
      }
      if (matched) cards.push(norm);
    }
    // One printing can satisfy several identifiers, even when returned only once.
    if (byKey.size > data.not_found.length && data.data.length + data.not_found.length < identifiers.length) {
      throw new Error('Incomplete Scryfall collection results');
    }
    onProgress?.({ stage: 'lookup', current: i + chunk.length, total: rows.length });
  }

  const scoped = await fetchSetScopedRows(setScopedRows, onProgress && (event => onProgress(
    event.stage === 'lookup' ? { ...event, current: collectionRows.length + event.current, total: rows.length } : event
  )));
  cards.push(...scoped.cards);
  pairs.push(...scoped.pairs);
  const matchedRows = new Set(pairs.map(({ row }) => row));
  const unmatchedRows = rows.filter(row => !matchedRows.has(row));
  onProgress?.({ stage: 'resolved', current: rows.length, total: rows.length, matched: matchedRows.size, unmatched: unmatchedRows.length });
  return { cards, pairs, notFound, unmatchedRows };
}

// Scryfall pages are a fixed 175 cards. Pull the caller's [offset, offset+limit)
// window out of them so search can page by its own limit instead of being capped
// at one Scryfall page. Returns the raw cards plus whether more exist after them.
const SCRY_PAGE_SIZE = 175;
async function fetchWindow(q, lang, offset, limit, order) {
  let page = Math.floor(offset / SCRY_PAGE_SIZE) + 1;
  let skip = offset % SCRY_PAGE_SIZE;
  const out = [];
  let hasMore = false;
  let total = null;
  const scoped = langSearch(q, lang);
  while (out.length < limit) {
    let url = `/cards/search?q=${encodeURIComponent(scoped.q)}&page=${page}${scoped.params}`;
    if (order) url += `&order=${order}`;
    const resp = await scryGetRetried(url);
    if (resp.data && resp.data.total_cards != null) total = resp.data.total_cards;
    out.push(...(((resp.data && resp.data.data) || []).slice(skip)));
    skip = 0;
    hasMore = !!(resp.data && resp.data.has_more);
    if (!hasMore) break;
    page++;
  }
  return { cards: out.slice(0, limit), hasMore: hasMore || out.length > limit, total };
}

// Public entry point. Returns { cards, total } — `total` is how many matches
// exist upstream in all (null when the answer came from cache, which has no
// such count). Wrapping keeps the many early returns in the body unchanged.
async function searchCards({
  name = '', number = '', set = '', scope = 'database', userId = null,
  lang = null, allPrints = false, page = 1, limit = 60, listType = 'collection',
} = {}) {
  const meta = { total: null };
  const cards = await runSearch(meta, name, number, set, scope, userId, lang, allPrints, page, limit, listType);
  return { cards, total: meta.total };
}

// Search MTG cards: local card_cache first (game='mtg'), then Scryfall.
// `page` is 1-based over `limit`-sized pages; the caller keeps asking for the
// next page while a full page comes back.
async function runSearch(meta, nameQuery = '', numberQuery = '', setQuery = '', scope = 'database', userId = null, lang = null, allPrints = false, page = 1, limit = 60, listType = 'collection') {
  const offset = (page - 1) * limit;
  const cleanName = (nameQuery || '').trim();
  const cleanNumber = (numberQuery || '').trim().replace(/^#/, '').split('/')[0].trim();
  // Scryfall expects "488" rather than a zero-padded collector number.
  const strippedNumber = cleanNumber.replace(/^0+/, '') || cleanNumber;
  // Set field may list several sets ("ltr, ltc") — match any of them. Scryfall
  // uses `(set:ltr or set:ltc)`; a single set stays the plain `set:ltr` form.
  const setList = parseSetList(setQuery);
  const scrySet = setList.length === 1 ? `set:${setList[0]}` : `(${setList.map(s => `set:${s}`).join(' or ')})`;

  // Scanner path: identify-by-image knows the card but not the printing, so it
  // asks for every printing of an exact name (Scryfall collapses to one printing
  // by default — `unique:prints` returns them all) and lets the user pick the set.
  if (allPrints && cleanName && scope !== 'collection') {
    try {
      // A set code narrows to that printing (exact, usually one result -> fast
      // path in the scanner); without it, return every printing to pick from.
      const q = `!"${cleanName}"${setList.length ? ` ${scrySet}` : ''}${strippedNumber ? ` cn:${strippedNumber}` : ''} unique:prints`;
      const { cards: raw, total } = await fetchWindow(q, lang, offset, limit);
      if (raw.length || total > 0) {
        const cards = raw.map(c => normalizeCard(c, lang));
        await cacheCards(cards);
        meta.total = total;
        return cards;
      }
    } catch (e) {
      // No exact-name match / error — fall through to the normal search below.
    }
  }
  // Every cache read below is scoped to the requested language, so a cached
  // English printing can't shadow the localized card that was asked for — and,
  // unlike bypassing the cache outright, a repeat Japanese search still gets to
  // answer locally.
  const langName = languages.toName(lang);

  // 1. Collection-only search. What the user owns, in every language they own it
  // in — filtering by the picker's language here would hide their Japanese copies
  // from a deck search. See utils/cardSearchSql.
  if (scope === 'collection') {
    if (!userId) return [];
    const { sql, params } = cardSearchSql.collectionQuery('mtg', {
      userId, name: cleanName, number: cleanNumber, setList, limit, offset, listType,
    });
    return (await db.all(sql, params)).map(parseCardRow);
  }

  // 2. Local cache first. Kept as a closure because an internet-scope search
  // skips it here but still needs it as a fallback when Scryfall is unreachable.
  const queryLocal = async () => {
    // language is part of the identity of a cached printing, so a Japanese search
    // must not be answered with the English rows sitting next to it.
    const { sql, params } = cardSearchSql.localCacheQuery('mtg', {
      language: langName, name: cleanName, number: cleanNumber, setList, limit, offset,
    });
    return db.all(sql, params);
  };

  let localResults = [];
  if (scope !== 'internet') {
    localResults = await queryLocal();
    if (localResults.length > 0) {
      // Refresh stale prices in the background; return the cached rows instantly.
      const stale = localResults.filter(r => !refreshingPriceIds.has(r.id)
        && (Date.now() - parseSqliteUtc(r.last_updated).getTime()) > CACHE_AGE_LIMIT_MS);
      if (stale.length > 0) {
        for (const row of stale) refreshingPriceIds.add(row.id);
        // Batched: a page is now up to 250 rows, and one request per stale row
        // was a 250-call burst behind a single search.
        (async () => {
          try {
            const { cards: fresh } = await bulkFetchByIdentifier(stale);
            if (fresh.length) await cacheCards(fresh);
          } catch (e) {
            console.error('MTG background refresh failed:', e.message);
          } finally {
            for (const row of stale) refreshingPriceIds.delete(row.id);
          }
        })();
      }
      return localResults.map(parseCardRow);
    }
  }

  // Run specific query (set+cn or name+cn) AND the broad name-only query, then
  // merge results: exact matches first, remaining alternatives sorted by cn.
  // This way the user always sees the likely match at top with other printings below.
  // Scryfall collapses printings to one card per name by default, so a plain
  // "Sol Ring" only ever returned a single arbitrary printing. Manual add needs
  // every printing to pick the one actually being added. Digital-only prints
  // (Alchemy rebalances) are dropped — there is no physical card to own, same
  // rule the scan index uses.
  const PRINTS = ' unique:prints -is:digital';
  const specificQuery = (setList.length && strippedNumber) ? `${scrySet} cn:${strippedNumber}`
    : (cleanName && strippedNumber) ? `${cleanName} cn:${strippedNumber}`
    : null;
  // Constrain the name search to the chosen set(s) so a multi-set search
  // ("ltr, ltc") returns only those sets, not every printing. Set-only (no
  // name) falls back to browsing the set(s).
  const setConstraint = setList.length ? ` ${scrySet}` : '';
  const broadQuery = cleanName ? `${cleanName}${setConstraint}${PRINTS}` : (setList.length ? `${scrySet}${PRINTS}` : null);
  // Last resort: first word only (e.g. "Adamant" from "Adamant Will")
  const firstWord = cleanName.split(/\s+/)[0];
  const fallbackQuery = (firstWord && firstWord !== cleanName) ? `${firstWord}${setConstraint}${PRINTS}` : null;

  // Helper: try a Scryfall query window, return [] on 404/error.
  // Browsing a whole set pages by collector number; a name search keeps
  // Scryfall's relevance order so the card you typed stays on page 1.
  const order = (!cleanName && setList.length) ? 'set' : undefined;
  const tryQuery = async (q, off = 0) => {
    if (!q) return [];
    try {
      const { cards, total } = await fetchWindow(q, lang, off, limit, order);
      // The broad query is the one that defines "how many matches exist"; the
      // specific set+cn probe would report its own tiny count.
      if (q === broadQuery && total != null) meta.total = total;
      return cards.map(c => normalizeCard(c, lang));
    } catch (err) {
      // 404 = no cards matched; 422 = asked for a page past the last one.
      if (err.response && (err.response.status === 404 || err.response.status === 422)) return [];
      throw err; // real error (rate limit, network) — bubble up
    }
  };

  try {
    // The specific (set+cn) query yields at most a printing or two and only
    // makes sense as the head of the first page — later pages just walk the
    // broad query. Overlap from that shift is deduped by the caller on id.
    let exact = page === 1 ? await tryQuery(specificQuery) : [];

    // A set + collector number identifies ONE card. Pairing it with the broad
    // set browse would bury that card under the other 800 in the set, so the
    // browse only runs as a fallback when the number found nothing. With a name
    // typed, the broad query is still wanted — it surfaces other printings.
    const numberPinnedIt = !cleanName && strippedNumber && exact.length > 0;
    let broad = (!numberPinnedIt && broadQuery && broadQuery !== specificQuery)
      ? await tryQuery(broadQuery, offset)
      : [];
    if (numberPinnedIt) meta.total = exact.length;

    // If both empty, try first-word fallback.
    if (exact.length === 0 && broad.length === 0 && fallbackQuery) {
      broad = await tryQuery(fallbackQuery, offset);
    }

    // Merge: exact matches first, then broad alternatives deduped.
    const seen = new Set(exact.map(c => c.id));
    const merged = [...exact, ...broad.filter(c => !seen.has(c.id))];
    if (merged.length === 0) return localResults.map(parseCardRow);

    const cards = merged.slice(0, limit);
    // Sort alternatives (after exact) by collector number. A set browse has no
    // exact match to hoist and is already in set order — re-sorting it per page
    // would only shuffle non-numeric collector numbers to the top of each page.
    const exactIds = new Set(exact.map(c => c.id));
    if (cleanName || strippedNumber) cards.sort((a, b) => {
      // Exact matches always first.
      const aExact = exactIds.has(a.id) ? 0 : 1;
      const bExact = exactIds.has(b.id) ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      const na = parseInt(a.number, 10) || 0;
      const nb = parseInt(b.number, 10) || 0;
      return na - nb;
    });

    await cacheCards(cards);
    return cards;
  } catch (err) {
    console.error('Scryfall search failed:', err.message);
    // Serve whatever the cache already knows before giving up. With nothing
    // cached, say the upstream is down rather than "no such card" — a throttled
    // or broken Scryfall is indistinguishable from an empty result otherwise,
    // and reporting it as "no results" is what made #22 look like a search bug.
    const cached = scope === 'internet' ? await queryLocal() : localResults;
    if (cached.length > 0) {
      console.warn(`Scryfall unavailable — serving ${cached.length} cached match(es).`);
      return cached.map(parseCardRow);
    }
    const status = err.response && err.response.status;
    if (status === 429) throw new Error('RATE_LIMIT_EXCEEDED');
    throw new Error('UPSTREAM_UNAVAILABLE');
  }
}

// Completion must never treat a cached subset (or a failed later page) as a set.
async function getSetChecklist(setCode) {
  const rawCards = new Map();
  let total = null;
  const url = `/cards/search?q=${encodeURIComponent(`set:${setCode}`)}&unique=prints&include_extras=true&order=set`;
  for await (const data of searchPages(url)) {
    if (total === null) total = data.total_cards;
    if (!Number.isInteger(total) || total <= 0 || data.total_cards !== total) throw new Error('Incomplete set catalog total');
    for (const raw of data.data) {
      if (!raw.id || raw.set !== setCode || !raw.collector_number || !Array.isArray(raw.finishes) || !Array.isArray(raw.games)) {
        throw new Error('Incomplete set card metadata');
      }
      rawCards.set(raw.id, raw);
    }
  }
  if (rawCards.size !== total) throw new Error('Incomplete set catalog count');
  const cards = [...rawCards.values()].map(raw => ({
    ...normalizeCard(raw), oracle_id: raw.oracle_id || raw.id, games: raw.games,
  }));
  await cacheCards(cards);
  return cards;
}

// Cache Scryfall sets under game-prefixed IDs. Force refreshes an existing catalog.
async function fetchAndCacheSets(force = false) {
  try {
    const existing = await db.get(`SELECT COUNT(*) as count FROM sets WHERE game = 'mtg'`);
    if (!force && existing && existing.count > 0) {
      console.log(`MTG sets already populated (${existing.count} sets). Skipping fetch.`);
      return;
    }
    console.log('Fetching sets from Scryfall...');
    const resp = await scryGet('/sets');
    const sets = (resp.data && resp.data.data) || [];
    for (const s of sets) {
      await db.run(
        `INSERT OR REPLACE INTO sets (id, name, series, printed_total, total, release_date, symbol_url, logo_url, game)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'mtg')`,
        [
          `mtg-${s.code}`, s.name, s.set_type || '', s.card_count || 0, s.card_count || 0,
          s.released_at || '', s.icon_svg_uri || '', s.icon_svg_uri || ''
        ]
      );
    }
    require('./cardSets').rememberScryfallSets(sets);
    console.log(`Cached ${sets.length} MTG sets.`);
    return true;
  } catch (error) {
    console.error('Error fetching MTG sets from Scryfall:', error.message);
    return false;
  }
}

// Refresh owned/decked MTG prices from Scryfall and record price history.
// `force` bypasses the once-a-day gate (used by the scheduled daily run, which
// is already on the right cadence by construction).
async function updateCollectionPrices(force = false) {
  try {
    let cards = await db.all(`
      SELECT DISTINCT c.card_id, cc.set_id, cc.number, cc.name, cc.subtypes, cc.produced_mana FROM collection c
      JOIN card_cache cc ON c.card_id = cc.id WHERE cc.game = 'mtg'
      UNION
      SELECT DISTINCT d.card_id, cc.set_id, cc.number, cc.name, cc.subtypes, cc.produced_mana FROM deck_cards d
      JOIN card_cache cc ON d.card_id = cc.id WHERE cc.game = 'mtg'
    `);
    if (cards.length === 0) return;
    if (!force && await priceRefreshDays() === 0) return;
    const pricesDue = force || await shouldSweepPrices('mtg');
    if (!pricesDue) {
      cards = cards.filter(card => card.produced_mana == null && JSON.parse(card.subtypes || '[]').includes('Land'));
      if (!cards.length) return;
    }
    console.log(`Starting MTG price update for ${cards.length} unique cards...`);

    // One request PER CARD is what got this app rate-limited: a 200-card
    // collection meant 200 Scryfall calls every boot, and nodemon reboots on
    // every code edit. /cards/collection takes 75 identifiers at a time, so the
    // same sweep is a handful of calls. Verified contract: { data, not_found }.
    try {
      const { cards: fresh, pairs, notFound } = await bulkFetchByIdentifier(cards);
      if (fresh.length) await cacheCards(fresh);
      for (const { row, card } of pairs) {
        await recordPrice(row.card_id, card.price_trend);
      }
      if (pricesDue) await markPricesSwept('mtg');
      console.log(`MTG price update complete: ${pairs.length} priced, ${notFound} not found on Scryfall.`);
    } catch (e) {
      console.error('MTG price update failed:', e.message);
    }
  } catch (err) {
    console.error('Error during MTG price update:', err.message);
  }
}

// The same printing in another language, or null.
//
// Scanning identifies a card from ARTWORK, which is identical in every language,
// so a Japanese card is matched against the English catalog and comes back as the
// English printing (cvScan.load says so outright, and leaves re-expressing the
// answer to the caller — this is that). Set code and collector number ARE
// language-invariant, so they address the printing; /cards/:code/:number/:lang is
// the one Scryfall endpoint that takes a language, unlike /cards/collection.
//
// Returns null rather than throwing when the card was never printed in that
// language (Japanese has no Alpha), so callers keep the printing they had.
async function getPrintingInLang(setCode, number, lang) {
  const code = languages.resolve(lang).scryfall;
  if (!setCode || !number) return null;
  const name = languages.toName(code);
  const cached = await db.get(
    `SELECT * FROM card_cache WHERE game = 'mtg' AND set_id = ? AND number = ? AND language = ? LIMIT 1`,
    [String(setCode).toLowerCase(), String(number), name]
  );
  if (cached) return parseCardRow(cached);
  try {
    const resp = await scryGet(`/cards/${encodeURIComponent(String(setCode).toLowerCase())}/${encodeURIComponent(number)}/${code}`);
    if (!resp.data) return null;
    const norm = normalizeCard(resp.data, name);
    // Only keep it if Scryfall really answered in that language. A 404 is the
    // usual "not printed in it" signal, but the endpoint can also fall back, and
    // caching an English row under a Japanese query would poison the lookup above.
    if (languages.toCode(norm.language) !== languages.toCode(code)) return null;
    await cacheCards([norm]);
    return norm;
  } catch (error) {
    if (error.response?.status === 404) return null;
    throw error;
  }
}

async function getCardById(cardId) {
  const rawId = scryfallUuid(cardId);
  const cached = await db.get(`SELECT * FROM card_cache WHERE id = ?`, [cardId]);
  if (cached && cached.game !== 'mtg') {
    throw Object.assign(new Error('Unsupported card ID or game'), { status: 400 });
  }
  if (cached) return parseCardRow(cached);
  if (!rawId) return null;
  try {
    // Reuse the downloaded snapshot before spending a rate-limited request.
    let raw;
    if (await scryfallBulk.storedMetadata()) {
      const { pairs } = await scryfallBulk.resolveRows([{ id: rawId }]);
      raw = pairs[0]?.raw;
    }
    raw ||= (await scryGet(`/cards/${rawId}`)).data;
    if (raw) {
      const norm = normalizeCard(raw);
      await cacheCards([norm]);
      return norm;
    }
  } catch (error) {
    if (error.response?.status !== 404) throw error;
  }
  return null;
}

async function getRelatedTokens(cardIds) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!Array.isArray(cardIds) || cardIds.length > 500
    || cardIds.some(id => typeof id !== 'string' || !id.startsWith('mtg-') || !uuid.test(id.slice(4)))) {
    throw Object.assign(new Error('card_ids must be an array of at most 500 mtg-UUID IDs'), { status: 400 });
  }
  const sourceIds = [...new Set(cardIds.map(id => id.slice(4).toLowerCase()))];
  if (!sourceIds.length) return [];

  // card_cache omits all_parts: even previously cached cards need raw data.
  // Reference tokens never enter that cache or the user's inventory.
  async function rawCards(ids) {
    const { pairs } = await scryfallBulk.resolveRows(ids.map(id => ({ id })));
    const cards = new Map(pairs.map(({ row, raw }) => [row.id, raw]));
    for (const id of ids) {
      if (!cards.has(id)) {
        try {
          const { data } = await scryGetRetried(`/cards/${id}`);
          cards.set(id, data);
        } catch (error) {
          if (error.response?.status === 404) {
            throw Object.assign(new Error(`Card not found: mtg-${id}`), { status: 404 });
          }
          throw error;
        }
      }
      const raw = cards.get(id);
      if (!raw || raw.object !== 'card' || raw.id?.toLowerCase() !== id || typeof raw.name !== 'string') {
        throw new Error('Invalid Scryfall card response');
      }
    }
    return cards;
  }

  const sources = await rawCards(sourceIds);
  const producers = new Map();
  for (const id of sourceIds) {
    const source = sources.get(id);
    if (source.layout === 'token' || source.layout === 'double_faced_token' || /\btokens?\b/i.test(source.set_name)
      || /\bToken\b/.test(source.type_line) || source.card_faces?.some(face => /\bToken\b/.test(face.type_line))) continue;
    const parts = source.all_parts;
    if (parts != null && !Array.isArray(parts)) throw new Error('Invalid Scryfall related parts');
    for (const part of parts || []) {
      if (part?.component !== 'token') continue;
      if (typeof part.id !== 'string' || !uuid.test(part.id)) throw new Error('Invalid Scryfall token ID');
      const tokenId = part.id.toLowerCase();
      if (tokenId === id) continue;
      if (!producers.has(tokenId)) producers.set(tokenId, new Set());
      producers.get(tokenId).add(`mtg-${id}`);
    }
  }
  if (!producers.size) return [];
  const tokens = await rawCards([...producers.keys()]);
  return [...producers].map(([id, sourceIds]) => {
    const raw = tokens.get(id);
    const face = raw.card_faces?.[0];
    const images = raw.image_uris || face?.image_uris || {};
    return {
      id: `mtg-${id}`,
      name: raw.name,
      image_url: images.normal || images.large || images.small || null,
      set_id: raw.set ?? face?.set ?? null,
      number: raw.collector_number ?? face?.collector_number ?? null,
      type_line: raw.type_line ?? face?.type_line ?? null,
      power: raw.power ?? face?.power ?? null,
      toughness: raw.toughness ?? face?.toughness ?? null,
      oracle_text: raw.oracle_text ?? face?.oracle_text ?? null,
      source_cards: [...sourceIds].map(sourceId => ({ id: sourceId, name: sources.get(sourceId.slice(4)).name })),
    };
  });
}

// Export the client and fetchWindow for adapter-based tests.
module.exports = { searchCards, normalizeCard, cacheCards, getSetChecklist, fetchAndCacheSets, updateCollectionPrices, getCardById, getRelatedTokens, getPrintingInLang, scryGetRetried, searchPages, bulkFetchByIdentifier, scryfallUuid, client, fetchWindow };
