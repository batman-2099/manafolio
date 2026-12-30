const express = require('express');
const router = express.Router();
const db = require('../db');
const { importLimiter } = require('../middleware/auth');
const { parseThirdPartyCSV, parseManaboxText, suggestedCsvMapping } = require('../utils/csvMappers');
const scryfallApi = require('../scryfallApi');
const { generateExportCSV } = require('../utils/csvExporters');
const { resolveCardPrice } = require('../utils/priceHelpers');
const { isBinderType } = require('../utils/compartmentSort');
const { assertStorageInventory, checkedOutSources, freezeSources, moveContainerCopies, assertMoveCount } = require('../utils/collectionHelpers');
const { normalizeCardBack } = require('../utils/cardBack');
const { isCommanderFormat, validDeckQuantity } = require('../utils/deckRules');
const { normalizeUploadedImage } = require('../utils/uploadedImage');
const storageUnitTypes = require('../../../shared/storageUnitTypes.json');
const { assertTokenPair, validateReverseCard } = require('../utils/tokenPairing');
const cardApi = require('../utils/cardApi');
const { resolveFoilTreatment } = require('../utils/foilTreatments');
const foilTreatments = require('../../../shared/foilTreatments.json');
const validImportQuantity = quantity => Number.isSafeInteger(quantity) && quantity > 0 && quantity <= 2147483647;

function parseCsvRows(data) {
  const rows = [];
  const lines = [];
  let headers;
  let line = 1;
  let start = 1;
  let values = [];
  let value = '';
  let quoted = false;
  let wasQuoted = false;
  const finishValue = () => {
    values.push(wasQuoted ? value : value.trim());
    value = '';
    wasQuoted = false;
  };
  const finishRecord = () => {
    finishValue();
    if (values.some(cell => cell !== '')) {
      if (!headers) headers = values;
      else {
        if (values.length !== headers.length) {
          throw Object.assign(new Error(`Row ${start}: Expected ${headers.length} columns, found ${values.length}.`), { status: 400 });
        }
        rows.push(Object.fromEntries(headers.map((header, index) => [header, values[index]])));
        lines.push(start);
      }
    }
    values = [];
  };
  for (let index = 0; index < (typeof data === 'string' ? data.length : 0); index++) {
    const char = data[index];
    if (char === '\r' || (char === '\n' && data[index - 1] !== '\r')) line++;
    if (char === '"') {
      if (quoted && data[index + 1] === '"') {
        value += '"';
        index++;
      } else {
        quoted = !quoted;
        wasQuoted = true;
      }
    } else if (char === ',' && !quoted) finishValue();
    else if ((char === '\n' || char === '\r') && !quoted) {
      finishRecord();
      start = line;
      if (char === '\r' && data[index + 1] === '\n') index++;
    } else value += char;
  }
  if (quoted) throw Object.assign(new Error('CSV contains an unterminated quoted field'), { status: 400 });
  finishRecord();
  if (!rows.length) throw Object.assign(new Error('CSV file is empty or missing headers'), { status: 400 });
  return { headers, rows, lines };
}
function csvFormat(headers, format) {
  const names = headers.map(header => header.toLowerCase());
  if (['name', 'set code', 'card number'].every(header => names.includes(header))) return 'manabox';
  if (['count', 'name', 'edition', 'collector number'].every(header => names.includes(header))) return 'arena';
  return format;
}


function parseJsonInput(data) {
  if (typeof data !== 'string') return data;
  try { return JSON.parse(data); } catch { throw Object.assign(new Error('Invalid JSON data'), { status: 400 }); }
}

async function parseCompleteBackup(data) {
  const backup = parseJsonInput(data);
  const arrays = ['collection', 'card_cache', 'locations', 'compartments', 'compartment_assignments', 'decks', 'deck_cards'];
  if (!backup || backup.format !== 'manafolio-backup' || backup.version !== 1 || !arrays.every(key => Array.isArray(backup[key]))) {
    throw new Error('Invalid backup file');
  }
  const indexRows = key => {
    const index = new Map();
    for (const row of backup[key]) {
      const id = row?.id;
      const valid = key === 'card_cache' ? typeof id === 'string' : Number.isSafeInteger(id) && id > 0;
      if (!valid || index.has(id)) throw new Error(`Invalid backup ${key === 'card_cache' ? 'card' : key} IDs`);
      index.set(id, row);
    }
    return index;
  };
  const entries = indexRows('collection');
  const locations = indexRows('locations');
  const compartments = indexRows('compartments');
  const decks = indexRows('decks');
  const cachedCards = indexRows('card_cache');
  const allowedValues = {
    printing_treatments: ['regular', 'borderless', 'extendedart', 'showcase', 'retro', 'fullart'],
    produced_mana: ['W', 'U', 'B', 'R', 'G', 'C'],
    finishes: ['nonfoil', 'foil', 'etched']
  };
  const fields = ['types', 'subtypes', 'color_identity', 'promo_types', ...Object.keys(allowedValues)];
  for (const card of backup.card_cache) {
    for (const field of fields) {
      if (card[field] == null) continue;
      let values;
      try { values = typeof card[field] === 'string' ? JSON.parse(card[field]) : null; } catch {}
      const allowed = allowedValues[field];
      if (!Array.isArray(values) || values.some(value => typeof value !== 'string' || (allowed && !allowed.includes(value)))) {
        throw new Error(`Invalid backup ${field.replace('_', ' ')}`);
      }
    }
  }
  if (backup.collection.some(card => card.foil_treatment != null &&
      (card.printing !== 'Holofoil' || typeof card.foil_treatment !== 'string' || !Object.hasOwn(foilTreatments, card.foil_treatment)))) {
    throw new Error('Invalid backup foil treatment');
  }
  if (backup.collection.some(card => !Number.isSafeInteger(card.quantity) || card.quantity < 1)
      || backup.deck_cards.some(card => !card || !validDeckQuantity(card.quantity, 0))) {
    throw new Error('Invalid backup quantities');
  }
  const trades = backup.completed_trades ?? [];
  if (!Array.isArray(trades) || trades.some(trade => !trade
      || typeof trade.trade_id !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(trade.trade_id)
      || typeof trade.request_hash !== 'string' || !/^[a-f0-9]{64}$/.test(trade.request_hash)
      || !Number.isSafeInteger(trade.given) || trade.given < 1
      || !Number.isSafeInteger(trade.received) || trade.received < 1
      || typeof trade.completed_at !== 'string')
      || new Set(trades.map(trade => trade.trade_id)).size !== trades.length) {
    throw new Error('Invalid backup completed trades');
  }
  const storageUnits = backup.storage_units === undefined ? [] : backup.storage_units;
  if (!Array.isArray(storageUnits) || storageUnits.some(unit => !unit
      || !Number.isSafeInteger(unit.id) || unit.id < 1
      || typeof unit.name !== 'string' || !unit.name.trim()
      || (unit.type !== undefined && !storageUnitTypes.includes(unit.type))
      || (unit.cover_card_id != null && typeof unit.cover_card_id !== 'string'))
      || new Set(storageUnits.map(unit => unit.id)).size !== storageUnits.length) {
    throw new Error('Invalid backup storage units');
  }
  for (const unit of storageUnits) {
    if (unit.cover_image != null && unit.cover_card_id != null) throw new Error('Invalid backup storage unit cover');
    unit.cover_image = unit.cover_image == null ? null : await normalizeUploadedImage(unit.cover_image, 980, 700, true);
  }
  const storageUnitIds = new Set(storageUnits.map(unit => unit.id));
  if (backup.locations.some(location => location.storage_unit_id != null && !storageUnitIds.has(location.storage_unit_id))) {
    throw new Error('Invalid backup storage unit references');
  }
  if (backup.locations.some(location => location.last_checked_at != null
      && (typeof location.last_checked_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(location.last_checked_at)
        || !Number.isFinite(Date.parse(location.last_checked_at))))) {
    throw new Error('Invalid backup container stocktake date');
  }
  if (backup.collection.some(card => card.last_verified_at != null
      && (typeof card.last_verified_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(card.last_verified_at)
        || !Number.isFinite(Date.parse(card.last_verified_at))))) {
    throw new Error('Invalid backup card verification date');
  }
  if (backup.locations.some(location => Object.hasOwn(location, 'sleeved')
      && (!Number.isInteger(location.sleeved) || location.sleeved < 0 || location.sleeved > 3))) {
    throw new Error('Invalid backup container sleeves');
  }
  for (const deck of backup.decks) {
    const inventory = deck.inventory_type ?? 'collection';
    if (!['collection', 'arena', 'graveyard'].includes(inventory)
        || (inventory !== 'collection' && (deck.checked_out || deck.checked_out_at != null))) {
      throw new Error('Invalid backup deck inventory or checkout state');
    }
    if (['wins', 'losses'].some(key => Object.hasOwn(deck, key)
        && (!Number.isInteger(deck[key]) || deck[key] < 0 || deck[key] > 2147483647))) {
      throw new Error('Invalid backup deck record');
    }
    if (Object.hasOwn(deck, 'sleeved') && (!Number.isInteger(deck.sleeved) || deck.sleeved < 0 || deck.sleeved > 3)) {
      throw new Error('Invalid backup deck sleeves');
    }
    if (deck.notes != null && typeof deck.notes !== 'string') throw new Error('Invalid backup deck notes');
    Object.assign(deck, await normalizeCardBack({
      color: Object.hasOwn(deck, 'card_back_color') ? deck.card_back_color : null,
      image: Object.hasOwn(deck, 'card_back_image') ? deck.card_back_image : null
    }, true));
  }
  if (['card_cache', 'collection', 'decks'].some(key =>
    backup[key].some(row => row.game != null && row.game !== 'mtg'))
    || backup.locations.some(location => location.game != null && !['any', 'mtg'].includes(location.game))
    || backup.card_cache.some(card => typeof card.id !== 'string'
      || (card.game !== 'mtg' && !card.id.startsWith('mtg-')))) {
    throw Object.assign(new Error('Unsupported backup card ID or game'), { status: 400 });
  }

  const validPreference = (card, inventory) => card.source_entry_id == null ||
    (inventory === 'collection' && Number.isSafeInteger(card.source_entry_id) && card.source_entry_id !== 0);
  const revisions = backup.deck_revisions ?? [];
  if (!Array.isArray(revisions)) throw new Error('Invalid backup deck history');
  const history = [];
  for (const revision of revisions) {
    let snapshot;
    try { snapshot = typeof revision?.snapshot === 'string' ? JSON.parse(revision.snapshot) : null; }
    catch { throw new Error('Invalid backup deck history'); }
    if (!decks.has(revision?.deck_id) || !['baseline', 'save', 'restore'].includes(revision.kind)
        || typeof revision.created_at !== 'string' || !Number.isFinite(Date.parse(revision.created_at))
        || !snapshot || typeof snapshot.format !== 'string'
        || !Number.isSafeInteger(snapshot.target_size) || snapshot.target_size < 1
        || !['collection', 'arena', 'graveyard'].includes(snapshot.inventory_type)
        || !Array.isArray(snapshot.cards)
        || new Set(snapshot.cards.map(card => card?.card_id)).size !== snapshot.cards.length
        || snapshot.cards.some(card => !card || !cachedCards.has(card.card_id)
          // A corrected legacy deck can have an oversized baseline. Applying it still goes through the editor.
          || !Number.isSafeInteger(card.quantity) || card.quantity < 1
          || !validPreference(card, snapshot.inventory_type))
        || (snapshot.commander_card_id !== null && (!isCommanderFormat(snapshot.format)
          || !snapshot.cards.some(card => card.card_id === snapshot.commander_card_id)))) {
      throw new Error('Invalid backup deck history');
    }
    history.push({ ...revision, snapshot });
  }
  const deckCards = new Map();
  for (const card of backup.deck_cards) {
    const deck = decks.get(card.deck_id);
    if (!deck || !cachedCards.has(card.card_id)) throw new Error('Invalid backup references');
    if (!validPreference(card, deck.inventory_type ?? 'collection')) throw new Error('Invalid backup deck sources');
    if (!deckCards.has(deck.id)) deckCards.set(deck.id, new Map());
    const cards = deckCards.get(deck.id);
    if (cards.has(card.card_id)) throw new Error('Invalid backup deck cards');
    cards.set(card.card_id, { quantity: card.quantity, reserved: 0 });
  }
  const allocations = backup.deck_card_allocations ?? [];
  if (!Array.isArray(allocations)) throw new Error('Invalid backup deck sources');
  const reservedByEntry = new Map();
  for (const source of allocations) {
    const deck = decks.get(source?.deck_id);
    const card = deckCards.get(source?.deck_id)?.get(source.card_id);
    if (!card || deck.checked_out !== 1 || (deck.inventory_type ?? 'collection') !== 'collection'
        || !Number.isSafeInteger(source.entry_id) || source.entry_id === 0
        || !validDeckQuantity(source.quantity) || card.reserved + source.quantity > card.quantity) {
      throw new Error('Invalid backup deck sources');
    }
    // Deleted entries become tombstones, but still count against this card's demand.
    const entry = entries.get(source.entry_id);
    const entryId = entry ? entry.id : -Math.abs(source.entry_id);
    card.sources ??= new Set();
    if (card.sources.has(entryId)) throw new Error('Invalid backup deck sources');
    card.sources.add(entryId);
    card.reserved += source.quantity;
    if (!entry) continue;
    // Archived copies retain their return location. Both faces share one physical stock.
    const reserved = (reservedByEntry.get(entry.id) || 0) + source.quantity;
    if (!['collection', 'graveyard'].includes(entry.list_type ?? 'collection')
        || (source.card_id !== entry.card_id && source.card_id !== entry.reverse_card_id)
        || reserved > entry.quantity) {
      throw new Error('Invalid backup deck sources');
    }
    reservedByEntry.set(entry.id, reserved);
  }
  if (backup.card_cache.some(card => !card.id || !card.name)
    || backup.locations.some(location => !location.name || !location.type || !['collection', 'graveyard'].includes(location.inventory_type ?? 'collection'))
    || backup.compartments.some(compartment => !locations.has(compartment.location_id))
    || backup.compartment_assignments.some(assignment => !compartments.has(assignment?.compartment_id))
    || backup.decks.some(deck => deck.commander_card_id != null && (
      typeof deck.commander_card_id !== 'string'
      || deck.game !== 'mtg'
      || !isCommanderFormat(deck.format)
      || !deckCards.get(deck.id)?.get(deck.commander_card_id)?.quantity
    ))
  ) {
    throw new Error('Invalid backup references');
  }
  for (const deck of backup.decks) {
    if (deck.container_id == null) continue;
    const location = locations.get(deck.container_id);
    if (!Number.isSafeInteger(deck.container_id) || deck.container_id < 1 || !location
        || !['collection', 'graveyard'].includes(deck.inventory_type ?? 'collection')
        || (deck.inventory_type ?? 'collection') !== (location.inventory_type ?? 'collection')
        || !['mtg', 'any'].includes(location.game ?? 'any')) {
      throw new Error('Invalid backup deck container link');
    }
  }
  for (const card of backup.collection) {
    const location = locations.get(card.location_id);
    if (!cachedCards.has(card.card_id) || (card.location_id != null && !location)
        || (card.compartment_id != null && !compartments.has(card.compartment_id))) {
      throw new Error('Invalid backup references');
    }
    if (card.reverse_card_id != null) assertTokenPair(cachedCards.get(card.card_id), cachedCards.get(card.reverse_card_id), card.list_type);
    if (location) assertStorageInventory(location, card.list_type ?? 'collection');
    if (card.compartment_id != null && compartments.get(card.compartment_id).location_id !== card.location_id) {
      throw new Error('Invalid backup compartment placement');
    }
  }
  return { ...backup, deck_revisions: history };
}

async function restoreCompleteBackup(backup, userId) {
  const storageUnitIds = new Map();
  const locationIds = new Map();
  const compartmentIds = new Map();
  const deckIds = new Map();
  const entryIds = new Map();
  // A deleted or reprinted preferred copy must not bind to a different card.
  const restoredEntryId = (id, cardId) => {
    const entry = entryIds.get(id);
    return entry && (entry.card_id === cardId || entry.reverse_card_id === cardId) ? entry.id : -Math.abs(id);
  };

  await db.withTransaction(async () => {
    const unsupported = await db.get(`
      SELECT id FROM collection WHERE user_id = ? AND game NOT IN ('mtg')
      UNION ALL SELECT id FROM decks WHERE user_id = ? AND game NOT IN ('mtg')
      UNION ALL SELECT id FROM locations WHERE user_id = ? AND game NOT IN ('mtg', 'any')
      UNION ALL SELECT c.id FROM collection c JOIN card_cache cc ON cc.id = c.card_id
        WHERE c.user_id = ? AND cc.game NOT IN ('mtg')
      UNION ALL SELECT d.id FROM decks d JOIN deck_cards dc ON dc.deck_id = d.id
        JOIN card_cache cc ON cc.id = dc.card_id WHERE d.user_id = ? AND cc.game NOT IN ('mtg')
      LIMIT 1
    `, [userId, userId, userId, userId, userId]);
    if (unsupported) {
      throw Object.assign(new Error('Restore would replace unsupported stored records; export them before restoring into a separate account'), { status: 400 });
    }
    for (const card of backup.card_cache) {
      const cached = await db.get('SELECT game FROM card_cache WHERE id = ?', [card.id]);
      if (cached && cached.game !== card.game) {
        throw Object.assign(new Error('Backup card identity conflicts with stored data'), { status: 400 });
      }
    }
    await db.run('DELETE FROM deck_cards WHERE deck_id IN (SELECT id FROM decks WHERE user_id = ?)', [userId]);
    await db.run('DELETE FROM decks WHERE user_id = ?', [userId]);
    await db.run('DELETE FROM collection WHERE user_id = ?', [userId]);
    await db.run('DELETE FROM locations WHERE user_id = ?', [userId]);
    await db.run('DELETE FROM storage_units WHERE user_id = ?', [userId]);
    // Keep existing retry tombstones even when restoring an older account snapshot.
    for (const trade of backup.completed_trades ?? []) {
      const existing = await db.get('SELECT request_hash FROM completed_trades WHERE user_id = ? AND trade_id = ?', [userId, trade.trade_id]);
      if (existing && existing.request_hash !== trade.request_hash) throw new Error('Conflicting completed trade ID');
      await db.run(`INSERT OR IGNORE INTO completed_trades (user_id, trade_id, request_hash, given, received, completed_at)
        VALUES (?, ?, ?, ?, ?, ?)`, [userId, trade.trade_id, trade.request_hash, trade.given, trade.received, trade.completed_at]);
    }

    for (const card of backup.card_cache) {
      await db.run(`
        INSERT INTO card_cache (
          id, name, supertype, subtypes, types, rarity, set_id, set_name, number, image_url,
          price_trend, price_normal, price_holofoil, price_avg1, price_avg7,
          price_avg30, price_currency, price_source, cmc, color_identity, game,
          language, printed_name, tcgplayer_product_id, last_updated, image_url_back, name_back,
          tcgplayer_url, cardmarket_url, printing_treatments, produced_mana, finishes, promo_types
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          printing_treatments = COALESCE(card_cache.printing_treatments, excluded.printing_treatments),
          produced_mana = COALESCE(card_cache.produced_mana, excluded.produced_mana),
          finishes = COALESCE(card_cache.finishes, excluded.finishes),
          promo_types = CASE WHEN card_cache.finishes IS NULL THEN excluded.promo_types ELSE card_cache.promo_types END
      `, [
        card.id, card.name, card.supertype, card.subtypes, card.types, card.rarity, card.set_id, card.set_name, card.number, card.image_url,
        card.price_trend, card.price_normal, card.price_holofoil, card.price_avg1, card.price_avg7,
        card.price_avg30, card.price_currency, card.price_source, card.cmc, card.color_identity, card.game,
        card.language, card.printed_name, card.tcgplayer_product_id, card.last_updated, card.image_url_back ?? null, card.name_back ?? null,
        card.tcgplayer_url ?? null, card.cardmarket_url ?? null, card.printing_treatments ?? null, card.produced_mana ?? null,
        card.finishes ?? null, card.promo_types ?? null
      ]);
    }

    for (const unit of backup.storage_units ?? []) {
      const result = await db.run('INSERT INTO storage_units (user_id, name, type, cover_card_id, cover_image) VALUES (?, ?, ?, ?, ?)', [userId, unit.name, unit.type ?? 'Other', unit.cover_card_id ?? null, unit.cover_image ?? null]);
      storageUnitIds.set(unit.id, result.lastID);
    }

    for (const location of backup.locations) {
      const result = await db.run(`
        INSERT INTO locations (name, type, sort_order, foil_sorting, rule_type, rule_config, game, user_id, locked, allow_stacking, cover_card_id, inventory_type, sleeved, storage_unit_id, last_checked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        location.name, location.type, location.sort_order, location.foil_sorting, location.rule_type, location.rule_config,
        location.game, userId, location.locked || 0, location.allow_stacking || 0, location.cover_card_id || null, location.inventory_type ?? 'collection',
        location.sleeved ?? 0, location.storage_unit_id == null ? null : storageUnitIds.get(location.storage_unit_id), location.last_checked_at ?? null
      ]);
      locationIds.set(location.id, result.lastID);
    }

    for (const compartment of backup.compartments) {
      const result = await db.run(`
        INSERT INTO compartments (location_id, idx, label, capacity, rule_config, locked)
        VALUES (?, ?, ?, ?, ?, ?)
      `, [
        locationIds.get(compartment.location_id), compartment.idx, compartment.label, compartment.capacity,
        compartment.rule_config, compartment.locked || 0
      ]);
      compartmentIds.set(compartment.id, result.lastID);
    }

    for (const assignment of backup.compartment_assignments) {
      await db.run('INSERT INTO compartment_assignments (compartment_id, filter_value) VALUES (?, ?)', [
        compartmentIds.get(assignment.compartment_id), assignment.filter_value
      ]);
    }

    for (const card of backup.collection) {
      const result = await db.run(`
        INSERT INTO collection (
          card_id, quantity, condition, printing, language, purchase_price, location_id, compartment_id,
          position, favorite, is_trade, list_type, game, added_at, notes, grader, grade, cert_number,
          market_value, market_value_source, market_value_at, missing, user_id, last_verified_at, reverse_card_id, foil_treatment
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        card.card_id, card.quantity, card.condition, card.printing, card.language, card.purchase_price,
        card.location_id == null ? null : locationIds.get(card.location_id),
        card.compartment_id == null ? null : compartmentIds.get(card.compartment_id),
        card.position, card.favorite || 0, card.is_trade || 0, card.list_type, card.game, card.added_at,
        card.notes || '', card.grader || 'Raw', card.grade, card.cert_number, card.market_value,
        card.market_value_source, card.market_value_at, card.missing || 0, userId, card.last_verified_at ?? null, card.reverse_card_id ?? null, card.foil_treatment ?? null
      ]);
      entryIds.set(card.id, { id: result.lastID, card_id: card.card_id, reverse_card_id: card.reverse_card_id });
    }

    for (const deck of backup.decks) {
      const result = await db.run(`
        INSERT INTO decks (
          name, description, notes, checked_out, checked_out_at, game, created_at, format, category,
          accent_color, target_size, commander_card_id, inventory_type, wins, losses, sleeved, card_back_color, card_back_image, user_id, container_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        deck.name, deck.description, deck.notes ?? '', deck.checked_out || 0, deck.checked_out_at, deck.game, deck.created_at,
        deck.format, deck.category, deck.accent_color, deck.target_size, deck.commander_card_id ?? null,
        deck.inventory_type ?? 'collection', deck.wins ?? 0, deck.losses ?? 0, deck.sleeved ?? 0, deck.card_back_color, deck.card_back_image, userId,
        deck.container_id == null ? null : locationIds.get(deck.container_id)
      ]);
      deckIds.set(deck.id, result.lastID);
    }

    for (const card of backup.deck_cards) {
      await db.run('INSERT INTO deck_cards (deck_id, card_id, quantity, checked_out, source_entry_id) VALUES (?, ?, ?, ?, ?)', [
        deckIds.get(card.deck_id), card.card_id, card.quantity, card.checked_out || 0,
        card.source_entry_id == null ? null : restoredEntryId(card.source_entry_id, card.card_id)
      ]);
    }
    for (const revision of backup.deck_revisions) {
      const { snapshot } = revision;
      for (const card of snapshot.cards) {
        if (card.source_entry_id != null) card.source_entry_id = restoredEntryId(card.source_entry_id, card.card_id);
      }
      await db.run('INSERT INTO deck_revisions (deck_id, created_at, kind, snapshot) VALUES (?, ?, ?, ?)',
        [deckIds.get(revision.deck_id), revision.created_at, revision.kind, JSON.stringify(snapshot)]);
    }
    for (const source of backup.deck_card_allocations ?? []) {
      await db.run(`INSERT INTO deck_card_allocations (deck_id, card_id, entry_id, quantity) VALUES (?, ?, ?, ?)`,
        [deckIds.get(source.deck_id), source.card_id, restoredEntryId(source.entry_id, source.card_id), source.quantity]);
    }
    await freezeSources(await checkedOutSources(userId));
  });

  return { cards: backup.collection.length, locations: backup.locations.length, decks: backup.decks.length };
}

// Export endpoint
router.get('/export', async (req, res) => {
  try {
    const { format = 'csv', ecosystem = 'internal' } = req.query;
    if (typeof format !== 'string' || typeof ecosystem !== 'string') {
      return res.status(400).json({ error: 'Invalid export format or ecosystem' });
    }
    const targetFormat = (ecosystem || format || 'internal').toLowerCase();
    if (format.toLowerCase() === 'backup') {
      const backup = await db.withTransaction(async () => {
        const [collection, locations, compartments, compartmentAssignments, decks, deckCards, cardCache] = await Promise.all([
          db.all('SELECT * FROM collection WHERE user_id = ? ORDER BY id', [req.user.id]),
          db.all('SELECT * FROM locations WHERE user_id = ? ORDER BY id', [req.user.id]),
          db.all('SELECT cp.* FROM compartments cp JOIN locations l ON l.id = cp.location_id WHERE l.user_id = ? ORDER BY cp.location_id, cp.idx', [req.user.id]),
          db.all('SELECT ca.* FROM compartment_assignments ca JOIN compartments cp ON cp.id = ca.compartment_id JOIN locations l ON l.id = cp.location_id WHERE l.user_id = ? ORDER BY ca.compartment_id, ca.filter_value', [req.user.id]),
          db.all('SELECT * FROM decks WHERE user_id = ? ORDER BY id', [req.user.id]),
          db.all('SELECT dc.* FROM deck_cards dc JOIN decks d ON d.id = dc.deck_id WHERE d.user_id = ? ORDER BY dc.deck_id, dc.card_id', [req.user.id]),
          db.all(`
            SELECT * FROM card_cache WHERE id IN (
              SELECT card_id FROM collection WHERE user_id = ?
              UNION
              SELECT reverse_card_id FROM collection WHERE user_id = ?
              UNION
              SELECT dc.card_id FROM deck_cards dc JOIN decks d ON d.id = dc.deck_id WHERE d.user_id = ?
              UNION
              SELECT json_extract(card.value, '$.card_id') FROM deck_revisions r
                JOIN decks d ON d.id = r.deck_id, json_each(r.snapshot, '$.cards') card WHERE d.user_id = ?
            ) ORDER BY id
          `, [req.user.id, req.user.id, req.user.id, req.user.id])
        ]);
        return {
          format: 'manafolio-backup',
          version: 1,
          exported_at: new Date().toISOString(),
          collection,
          card_cache: cardCache,
          locations,
          storage_units: await db.all('SELECT id, name, type, cover_card_id, cover_image FROM storage_units WHERE user_id = ? ORDER BY id', [req.user.id]),
          completed_trades: await db.all('SELECT trade_id, request_hash, given, received, completed_at FROM completed_trades WHERE user_id = ? ORDER BY completed_at, trade_id', [req.user.id]),
          compartments,
          compartment_assignments: compartmentAssignments,
          decks,
          deck_cards: deckCards,
          deck_revisions: await db.all('SELECT r.* FROM deck_revisions r JOIN decks d ON d.id = r.deck_id WHERE d.user_id = ? ORDER BY r.id', [req.user.id]),
          deck_card_allocations: await checkedOutSources(req.user.id)
        };
      });
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename=manafolio_backup_${new Date().toISOString().slice(0, 10)}.json`);
      return res.json(backup);
    }

    const query = `
      SELECT 
        c.quantity,
        c.condition,
        c.printing,
        c.foil_treatment,
        c.language,
        c.purchase_price,
        c.added_at,
        cc.id as card_id,
        c.reverse_card_id,
        cc.name as name,
        cc.supertype,
        cc.types,
        cc.rarity,
        cc.set_id as set_code,
        cc.set_name,
        cc.number as collector_number,
        cc.image_url,
        c.grader,
        c.grade,
        c.market_value,
        cc.price_trend,
        cc.price_normal,
        cc.price_holofoil,
        l.name as location_name,
        l.type as location_type,
        cp.idx as compartment_idx,
        cp.label as compartment_label,
        c.position
      FROM collection c
      JOIN card_cache cc ON c.card_id = cc.id
      LEFT JOIN locations l ON c.location_id = l.id
      LEFT JOIN compartments cp ON c.compartment_id = cp.id
      WHERE c.user_id = ?
    `;
    const raw = await db.all(query, [req.user.id]);
    // CSV exporters must see the resolved per-copy price, not the raw trend.
    const rows = raw.map(({ price_trend, price_normal, price_holofoil, ...keep }) => ({
      ...keep,
      market_price: resolveCardPrice({ price_trend, price_normal, price_holofoil, ...keep }),
      sub_location_1: keep.compartment_idx == null
        ? ''
        : (keep.compartment_label || `${isBinderType(keep.location_type) ? 'Page' : 'Row'} ${keep.compartment_idx}`),
      sub_location_2: keep.position >= 1000 ? String(Math.floor(keep.position / 1000)) : '',
    }));

    if (format.toLowerCase() === 'json') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename=pokedexrr_collection_${targetFormat}.json`);
      return res.json(rows);
    }

    const csvContent = generateExportCSV(rows, targetFormat);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename=pokedexrr_collection_${targetFormat}.csv`);
    res.send(csvContent);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Export failed' });
  }
});


router.post('/import/preview', (req, res) => {
  const { format = 'internal', data, mapping } = req.body;
  if (!data || typeof format !== 'string') return res.status(400).json({ error: 'Invalid import format or data' });

  if (format.toLowerCase() === 'manabox') {
    const items = parseManaboxText(data);
    if (!items.length) return res.status(400).json({ error: 'No ManaBox cards found' });
    const summary = items.reduce((out, item) => {
      out.cards += item.quantity;
      if (item.printing === 'Holofoil') out.foils += item.quantity;
      else out.normal += item.quantity;
      return out;
    }, { printings: items.length, cards: 0, normal: 0, foils: 0 });
    return res.json(summary);
  }

  try {
    const { headers, rows, lines } = parseCsvRows(data);
    const previewMapping = req.body.suggestMapping === true && format === 'internal' && !mapping
      ? suggestedCsvMapping(headers) : mapping;
    const items = parseThirdPartyCSV(rows, csvFormat(headers, format), previewMapping);
    const errors = items.flatMap((item, index) => {
      const row = lines[index];
      return [
        ...(!item.name ? [`Row ${row}: Name is required.`] : []),
        ...(!validImportQuantity(item.quantity) ? [`Row ${row}: Quantity must be an integer from 1 to 2147483647.`] : [])
      ];
    });
    return res.json({
      headers,
      ...(previewMapping !== mapping ? { mapping: previewMapping } : {}),
      cards: items.length,
      quantity: items.reduce((total, item) => total + (validImportQuantity(item.quantity) ? item.quantity : 0), 0),
      errors
    });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});
// Import endpoint
router.post('/import', importLimiter, (req, res) => handleImport(req, res, req.body));
router.post('/import/backup', importLimiter, (req, res) => handleImport(req, res, { format: 'backup', data: req.body }));

async function handleImport(req, res, { format = 'internal', data, list_type = 'collection', mapping, game }) {
  if (game !== undefined && game !== 'mtg') {
    return res.status(400).json({ error: 'Unsupported game' });
  }
  if (!data || typeof format !== 'string') {
    return res.status(400).json({ error: 'Invalid import format or data' });
  }

  const streaming = req.accepts(['application/json', 'application/x-ndjson']) === 'application/x-ndjson';
  let streamStarted = false;
  const canWrite = () => !res.destroyed && !res.writableEnded;
  const sendEvent = event => {
    if (!canWrite()) return;
    if (!streamStarted) {
      res.set({
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no'
      });
      streamStarted = true;
      res.flushHeaders();
    }
    res.write(`${JSON.stringify(event)}\n`);
    res.flush?.();
  };
  const onProgress = streaming ? progress => sendEvent({ type: 'progress', ...progress }) : undefined;
  const respond = (status, payload) => {
    if (!canWrite()) return;
    if (streamStarted) {
      sendEvent(status >= 400 ? { type: 'error', ...payload } : { type: 'complete', data: payload });
      if (canWrite()) res.end();
      return;
    }
    return res.status(status).json(payload);
  };

  try {
    let rawItems = [];
    let unmatchedCount = 0;
    let manaBoxItems = null;
    const formatKey = format.toLowerCase();
    if (!['collection', 'arena'].includes(list_type)) {
      return res.status(400).json({ error: 'Invalid list_type' });
    }
    if (formatKey === 'backup') {
      const backup = await parseCompleteBackup(data);
      onProgress?.({ stage: 'parsed', total: backup.collection.length });
      onProgress?.({ stage: 'saving', current: 0, total: backup.collection.length });
      const restored = await restoreCompleteBackup(backup, req.user.id);
      onProgress?.({ stage: 'saved', current: restored.cards, total: restored.cards });
      return respond(200, {
        success: true,
        ...restored,
        message: `Restored ${restored.cards} cards, ${restored.locations} containers, and ${restored.decks} decks.`
      });
    }

    if (formatKey === 'json') {
      rawItems = parseJsonInput(data);
    } else if (formatKey === 'manabox') {
      rawItems = parseManaboxText(data);
      if (rawItems.length === 0) {
        return res.status(400).json({ error: 'No ManaBox cards found' });
      }
      manaBoxItems = rawItems;
    } else {
      const { headers, rows } = parseCsvRows(data);
      const parsedFormat = csvFormat(headers, format);
      rawItems = parseThirdPartyCSV(rows, parsedFormat, mapping);
      if (parsedFormat === 'manabox') manaBoxItems = rawItems;
    }

    if (!Array.isArray(rawItems)) {
      return res.status(400).json({ error: 'Invalid data payload' });
    }
    if (rawItems.some(item => !item || (item.game !== undefined && item.game !== 'mtg'))) {
      return res.status(400).json({ error: 'Unsupported game' });
    }
    const inputIds = [...new Set(rawItems.map(item => item.card_id || item.id).filter(Boolean))];
    for (let offset = 0; offset < inputIds.length; offset += 500) {
      const ids = inputIds.slice(offset, offset + 500);
      const cached = await db.all(`SELECT id, game FROM card_cache WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
      const identities = new Map(cached.map(card => [card.id, card.game]));
      if (ids.some(id => typeof id !== 'string'
        || (identities.has(id) ? identities.get(id) !== 'mtg' : !id.startsWith('mtg-')))) {
        return res.status(400).json({ error: 'Unsupported card ID or game' });
      }
    }
    onProgress?.({ stage: 'parsed', total: rawItems.length });

    // Resolve Magic CSV rows through the same Scryfall bulk path as ManaBox
    // text. Card IDs in exported Arena CSVs are Manafolio-local, not Scryfall
    // UUIDs, so writing them straight to card_cache made incomplete placeholder
    // cards instead of real normalized printings.
    const failedItem = item => ({
      name: item.name || item.card_id || 'Unknown card',
      quantity: item.quantity,
      set_code: item.set_code || item.set_id || '',
      collector_number: item.collector_number || item.number || ''
    });
    let failedItems = [];
    rawItems = rawItems.filter(item => {
      const quantity = item.quantity === undefined ? 1
        : typeof item.quantity === 'string' && item.quantity.trim() !== '' ? Number(item.quantity) : item.quantity;
      if (!validImportQuantity(quantity)) {
        failedItems.push({ ...failedItem(item), error: 'Quantity must be an integer from 1 to 2147483647' });
        return false;
      }
      item.quantity = quantity;
      return true;
    });
    const magicItems = manaBoxItems ? rawItems : (formatKey !== 'json' && rawItems.filter(item => item.game === 'mtg'));
    if (magicItems?.length) {
      const { cards, pairs, unmatchedRows = [] } = await scryfallApi.bulkFetchByIdentifier(magicItems.map(item => ({
        ...item,
        set_id: item.set_code,
        number: item.collector_number
      })), onProgress, { localFirst: true });
      onProgress?.({ stage: 'caching', total: cards.length });
      await scryfallApi.cacheCards(cards);

      unmatchedCount = magicItems.length - pairs.length;
      failedItems.push(...unmatchedRows.map(failedItem));
      rawItems = [];
      for (const { row, card } of pairs) {
        // Explicit printing IDs stay authoritative; identifier fallbacks follow the copy's language.
        const localized = scryfallApi.scryfallUuid(row.id || row.card_id) ? null
          : await cardApi.printingInLanguage(card, row.language || 'English');
        rawItems.push({ ...row, card_id: localized?.id || card.id });
      }
      if (rawItems.length === 0) {
        return respond(400, { error: 'No Magic cards matched Scryfall', summary: {
          added: { cards: 0, copies: 0, items: [] },
          failed: { cards: failedItems.length, copies: failedItems.reduce((total, item) => total + (validImportQuantity(item.quantity) ? item.quantity : 0), 0), items: failedItems }
        } });
      }
    } else {
      onProgress?.({ stage: 'resolved', matched: rawItems.length, unmatched: 0 });
    }
    for (const reverseId of new Set(rawItems.map(item => item.reverse_card_id).filter(id => id != null))) {
      if (typeof reverseId !== 'string' || !cardApi.isMtgId(reverseId)) {
        throw Object.assign(new Error('Invalid reverse_card_id'), { status: 400 });
      }
      if (!await db.get('SELECT id FROM card_cache WHERE id = ?', [reverseId])) {
        await cardApi.getCardById(reverseId, { game: 'mtg' });
      }
    }
    for (const item of rawItems.filter(item => item.reverse_card_id != null)) {
      const frontId = item.card_id || item.id;
      if (!await db.get('SELECT id FROM card_cache WHERE id = ?', [frontId])) {
        await cardApi.getCardById(frontId, { game: 'mtg' });
      }
    }
    for (const item of rawItems) {
      item.foil_treatment = resolveFoilTreatment(item.printing || 'Normal', item.foil_treatment);
    }

    let importedCount = 0;
    let addedItems = [];
    onProgress?.({ stage: 'saving', current: 0, total: rawItems.length });

    await db.withTransaction(async () => {
      // A disconnected client stops notifications, not the atomic import.
      for (const item of rawItems) {
        const cardId = item.card_id || item.id;
        const cached = typeof cardId === 'string'
          ? await db.get(`SELECT * FROM card_cache WHERE id = ?`, [cardId]) : null;
        const idGame = cached ? cached.game : (typeof cardId === 'string' && cardId.startsWith('mtg-') ? 'mtg' : null);
        if (idGame !== 'mtg' || (item.game !== undefined && item.game !== idGame)) {
          throw Object.assign(new Error('Unsupported card ID or game'), { status: 400 });
        }
        const game = idGame;
        if (!cached) {
          const types = parseJsonInput(item.types ?? []);
          if (!Array.isArray(types) || types.some(type => typeof type !== 'string')) {
            throw Object.assign(new Error('Invalid card types'), { status: 400 });
          }
          await db.run(
            `INSERT OR IGNORE INTO card_cache 
             (id, name, supertype, subtypes, types, rarity, set_id, set_name, number, image_url, price_trend, game)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              cardId,
              item.name || 'Imported Card',
              item.supertype || 'Card',
              '[]',
              JSON.stringify(types),
              item.rarity || 'Common',
              item.set_code || item.set_id || '',
              item.set_name || item.set_code || 'Imported Set',
              item.collector_number || item.number || '',
              item.image_url || '',
              item.market_price || item.purchase_price || 0,
              game
            ]
          );
        }
        const reverseCardId = await validateReverseCard(cached || await db.get('SELECT * FROM card_cache WHERE id = ?', [cardId]), item.reverse_card_id, list_type);

        await db.run(
          `INSERT INTO collection 
           (card_id, user_id, quantity, condition, printing, language, purchase_price, list_type, game, reverse_card_id, foil_treatment, added_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
          [
            cardId,
            req.user.id,
            item.quantity,
            item.condition || 'Near Mint',
            item.printing || 'Normal',
            item.language || 'English',
            item.purchase_price || 0,
            list_type,
            game,
            reverseCardId,
            item.foil_treatment
          ]
        );
        importedCount++;
        addedItems.push({ name: item.name || cardId, quantity: item.quantity });
        if (importedCount % 100 === 0) {
          onProgress?.({ stage: 'saving', current: importedCount, total: rawItems.length });
        }
      }
      if (importedCount % 100 !== 0) {
        onProgress?.({ stage: 'saving', current: importedCount, total: rawItems.length });
      }
    });
    onProgress?.({ stage: 'saved', current: importedCount, total: importedCount });

    const unmatched = unmatchedCount ? ` ${unmatchedCount} unmatched Magic printings were skipped.` : '';
    const copies = items => items.reduce((total, item) => total + (validImportQuantity(item.quantity) ? item.quantity : 0), 0);
    return respond(200, {
      success: true,
      count: importedCount,
      message: `Successfully imported ${importedCount} items.${unmatched}`,
      summary: {
        added: { cards: addedItems.length, copies: copies(addedItems), items: addedItems },
        failed: { cards: failedItems.length, copies: copies(failedItems), items: failedItems }
      }
    });
  } catch (error) {
    const status = error.status || (error.message.startsWith('Invalid backup') ? 400 : 500);
    if (status >= 500) console.error(error);
    return respond(status, {
      error: status === 400 ? error.message : 'Import failed',
      message: streamStarted || status >= 500 ? undefined : error.message
    });
  }
}

// Storage reassignment preserves deck checkout state and owned copy counts.
async function movableContainerEntries(userId, cardId, printing, locationId) {
  const entries = await db.all(`
    SELECT c.* FROM collection c
    JOIN card_cache cc ON cc.id = c.card_id AND cc.game = 'mtg'
    LEFT JOIN locations l ON l.id = c.location_id AND l.user_id = c.user_id
    LEFT JOIN compartments cp ON cp.id = c.compartment_id AND cp.location_id = l.id
    WHERE c.user_id = ? AND c.card_id = ?
      AND c.game = 'mtg' AND c.list_type = 'collection'
      AND COALESCE(c.missing, 0) = 0 AND c.quantity > 0
      AND (c.location_id IS NULL OR (c.location_id != ? AND l.id IS NOT NULL AND l.locked = 0))
      AND (c.compartment_id IS NULL OR (cp.id IS NOT NULL AND cp.locked = 0))
    ORDER BY CASE WHEN ? != 'Any' AND c.printing = ? THEN 0 ELSE 1 END,
      c.location_id, c.compartment_id, c.position, c.id
  `, [userId, cardId, locationId, printing, printing]);
  return entries.map(entry => ({
    ...entry,
    // A certified slab is one physical copy; a legacy certified stack cannot be
    // split without inventing duplicate certificates or discarding its metadata.
    available: entry.quantity > 1 && entry.cert_number
      ? 0 : entry.quantity
  })).filter(entry => entry.available > 0);
}

async function containerQuantity(userId, cardId, locationId) {
  const current = await db.get(`
    SELECT COALESCE(SUM(quantity), 0) AS quantity FROM collection
    WHERE user_id = ? AND card_id = ? AND location_id = ?
      AND game = 'mtg' AND list_type = 'collection' AND COALESCE(missing, 0) = 0 AND quantity > 0
  `, [userId, cardId, locationId]);
  return current.quantity;
}

async function containerItemReport(userId, cardId, printing, requested, locationId) {
  const finishes = await db.all(`
    SELECT printing, SUM(quantity) AS quantity FROM collection
    WHERE user_id = ? AND card_id = ? AND location_id = ?
      AND game = 'mtg' AND list_type = 'collection' AND COALESCE(missing, 0) = 0 AND quantity > 0
    GROUP BY printing
    ORDER BY CASE WHEN ? != 'Any' AND printing = ? THEN 0 ELSE 1 END, printing
  `, [userId, cardId, locationId, printing, printing]);
  let unmoved = requested;
  const movedFinishes = [];
  for (const finish of finishes) {
    if (unmoved === 0) break;
    const quantity = Math.min(unmoved, finish.quantity);
    movedFinishes.push({ printing: finish.printing, quantity });
    unmoved -= quantity;
  }
  const entries = await movableContainerEntries(userId, cardId, printing, locationId);
  const locations = await db.all(`
    SELECT c.location_id, l.name AS location_name, su.name AS storage_unit_name, c.list_type, c.printing,
      SUM(c.quantity) AS quantity, c.missing
    FROM collection c
    LEFT JOIN locations l ON l.id = c.location_id AND l.user_id = c.user_id
    LEFT JOIN storage_units su ON su.id = l.storage_unit_id AND su.user_id = c.user_id
    WHERE c.user_id = ? AND c.card_id = ? AND c.quantity > 0
      AND (c.location_id IS NULL OR (c.location_id != ? AND l.id IS NOT NULL))
    GROUP BY c.location_id, l.name, su.name, c.list_type, c.printing, c.missing
    ORDER BY c.location_id, c.list_type, c.printing, c.missing
  `, [userId, cardId, locationId]);
  return {
    card_id: cardId, printing, requested, moved: requested - unmoved, unmoved,
    moved_finishes: movedFinishes,
    movable: Math.min(unmoved, entries.reduce((total, entry) => total + entry.available, 0)),
    locations
  };
}


// Build a physical box from matching, unfiled cards the user already owns.
router.post('/import-container', async (req, res) => {
  const { data, name } = req.body;
  const containerName = String(name || '').trim();
  if (!data || !containerName) {
    return res.status(400).json({ error: 'Container name and ManaBox data are required' });
  }

  try {
    const items = parseManaboxText(data);
    if (items.length === 0) return res.status(400).json({ error: 'No ManaBox cards found' });
    if (items.some(item => !Number.isSafeInteger(item.quantity) || item.quantity <= 0 || item.quantity > 2147483647)) {
      return res.status(400).json({ error: 'Card quantities must be positive integers up to 2147483647' });
    }
    const duplicate = await db.get(`SELECT id FROM locations WHERE name = ? AND user_id = ?`, [containerName, req.user.id]);
    if (duplicate) return res.status(400).json({ error: 'A location with this name already exists' });

    const rows = items.map(item => ({
      ...item,
      set_id: item.set_code,
      number: item.collector_number
    }));
    const { pairs } = await scryfallApi.bulkFetchByIdentifier(rows, undefined, { localFirst: true });
    const resolved = new Map(pairs.map(({ row, card }) => [row, card]));
    const report = [];
    const byCardId = new Map();
    for (const row of rows) {
      const cardId = resolved.get(row)?.id || null;
      const existing = cardId && byCardId.get(cardId);
      if (existing) {
        existing.requested += row.quantity;
        existing.unmoved = existing.requested;
        if (existing.printing !== row.printing) existing.printing = 'Any';
        continue;
      }
      const item = {
        card_id: cardId,
        name: row.name,
        set_code: row.set_code,
        collector_number: row.collector_number,
        printing: row.printing,
        requested: row.quantity,
        moved: 0,
        unmoved: row.quantity,
        movable: 0,
        moved_finishes: [],
        status: cardId ? 'resolved' : 'unresolved',
        locations: []
      };
      report.push(item);
      if (cardId) byCardId.set(cardId, item);
    }
    if (report.some(item => item.requested > 2147483647)) {
      return res.status(400).json({ error: 'Card quantities must be positive integers up to 2147483647' });
    }
    const requested = items.reduce((total, item) => total + item.quantity, 0);
    if (byCardId.size === 0) {
      return res.status(400).json({
        error: 'No ManaBox cards matched Scryfall',
        id: null, name: containerName, requested, count: 0, missing: requested,
        items: report, message: 'No ManaBox cards matched Scryfall; no container was created.'
      });
    }

    let locationId;
    let count = 0;
    await db.withTransaction(async () => {
      const moves = [];
      for (const item of byCardId.values()) {
        let remaining = item.requested;
        // A NULL destination excludes all filed rows (id != NULL is never true).
        const entries = await movableContainerEntries(req.user.id, item.card_id, item.printing, null);
        for (const entry of entries) {
          entry.available = Math.min(entry.available, remaining);
          moves.push(entry);
          count += entry.available;
          assertMoveCount(count);
          remaining -= entry.available;
          if (!remaining) break;
        }
      }
      const location = await db.run(`
        INSERT INTO locations (name, type, sort_order, foil_sorting, rule_type, game, user_id)
        VALUES (?, 'Box', 'custom', 'normals_first', 'any', 'mtg', ?)
      `, [containerName, req.user.id]);
      locationId = location.lastID;
      const compartment = await db.run(
        `INSERT INTO compartments (location_id, idx, capacity) VALUES (?, 1, ?)`,
        [locationId, Math.max(1, count)]
      );

      await moveContainerCopies(req.user.id, locationId, compartment.lastID, moves, count);
      for (const item of byCardId.values()) {
        Object.assign(item, await containerItemReport(
          req.user.id, item.card_id, item.printing, item.requested, locationId
        ));
      }
    });

    const missing = requested - count;
    const skipped = missing ? ` ${missing} card${missing === 1 ? '' : 's'} not found in Unsorted.` : '';
    res.status(201).json({
      id: locationId, name: containerName, requested, count, missing, items: report,
      message: `Created ${containerName} with ${count} cards.${skipped}`
    });
  } catch (error) {
    if (!error.status) console.error(error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to import container' });
  }
});

router.post('/import-container/move', async (req, res) => {
  const { location_id, card_id, printing, requested } = req.body || {};
  if (!Number.isSafeInteger(location_id) || location_id <= 0 ||
      typeof card_id !== 'string' || !card_id.trim() ||
      !['Normal', 'Holofoil', 'Any'].includes(printing) ||
      !Number.isSafeInteger(requested) || requested <= 0 || requested > 2147483647) {
    return res.status(400).json({ error: 'A valid container, card, finish, and requested quantity are required' });
  }
  try {
    const result = await db.withTransaction(async () => {
      const destination = await db.get(`SELECT * FROM locations WHERE id = ? AND user_id = ?`, [location_id, req.user.id]);
      if (!destination) throw Object.assign(new Error('Container not found'), { status: 404 });
      assertStorageInventory(destination);
      const compartment = await db.get(`
        SELECT cp.* FROM compartments cp JOIN locations l ON l.id = cp.location_id
        WHERE cp.location_id = ? AND l.user_id = ? ORDER BY cp.idx, cp.id LIMIT 1
      `, [location_id, req.user.id]);
      if (destination.type !== 'Box' || destination.locked || destination.sort_order !== 'custom' ||
          destination.rule_type !== 'any' || destination.game !== 'mtg' || destination.allow_stacking ||
          !compartment || compartment.locked || compartment.rule_config) {
        throw Object.assign(new Error('Container settings changed; cards cannot be moved into this import'), { status: 409 });
      }
      const card = await db.get(`SELECT id FROM card_cache WHERE id = ? AND game = 'mtg'`, [card_id]);
      if (!card) throw Object.assign(new Error('Magic card not found'), { status: 404 });
      const remaining = requested - await containerQuantity(req.user.id, card_id, location_id);
      if (remaining > 0) {
        const entries = await movableContainerEntries(req.user.id, card_id, printing, location_id);
        await moveContainerCopies(req.user.id, location_id, compartment.id, entries, remaining);
      }
      return containerItemReport(req.user.id, card_id, printing, requested, location_id);
    });
    res.json(result);
  } catch (error) {
    if (!error.status) console.error(error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to move matching cards' });
  }
});

module.exports = router;
