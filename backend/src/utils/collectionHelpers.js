// Shared helpers for the collection/storage/import routes. Kept in one neutral
// module so the split route files (collection, storage, importExport) never have
// to import each other.
const db = require('../db');
const { recommendSlot, compartmentLabel, locationAcceptsCard, RULE_CARD_COLUMNS, STACK_KEY_SQL,
  stackKey, isBinderType, rebalanceCompartmentByScheme } = require('./compartmentSort');

// Default compartment plan by container type — used when a caller doesn't
// specify one at creation time (see POST /locations).
function defaultCompartmentPlan(type) {
  if (type === 'Binder') return { count: 10, capacity: 9 };
  if (type === 'Toploader Binder') return { count: 8, capacity: 4 };
  if (type === 'Box') return { count: 2, capacity: 400 };
  if (type === 'Toploader Box') return { count: 1, capacity: 100 };
  if (type === 'Graded Slab Box') return { count: 1, capacity: 40 };
  if (type === 'Display Shelf / Stand') return { count: 1, capacity: 10 };
  if (type === 'Deck Box') return { count: 1, capacity: 60 };
  if (type === 'Tin / Case') return { count: 1, capacity: 200 };
  return { count: 1, capacity: 500 };
}

async function physicalCardEntries(userId, cardId = null, legacyCheckout = false) {
  return db.all(`
    SELECT c.id AS entry_id, c.card_id, c.reverse_card_id, c.quantity, c.position, c.location_id, c.compartment_id,
      c.printing, c.foil_treatment, c.language, c.condition, c.game,
      cc.name AS card_name, cc.printed_name, cc.set_name, cc.number, cc.image_url,
      su.name AS storage_unit_name,
      l.name AS location_name, l.type AS location_type, cp.label AS compartment_label, cp.idx AS compartment_idx
    FROM collection c JOIN card_cache cc ON cc.id = c.card_id
    LEFT JOIN locations l ON l.id = c.location_id AND l.user_id = c.user_id
    LEFT JOIN storage_units su ON su.id = l.storage_unit_id AND su.user_id = c.user_id
    LEFT JOIN compartments cp ON cp.id = c.compartment_id AND cp.location_id = l.id
    WHERE c.user_id = ? AND c.list_type = 'collection' AND (? OR COALESCE(c.missing, 0) = 0)
      AND c.quantity > 0 AND c.game = cc.game AND (? IS NULL OR c.card_id = ? OR c.reverse_card_id = ?)
      AND (c.location_id IS NULL OR (l.id IS NOT NULL AND l.inventory_type = 'collection'))
      AND (c.compartment_id IS NULL OR cp.id IS NOT NULL)
    ORDER BY c.card_id, (c.location_id IS NOT NULL) DESC, c.added_at DESC, c.id ${legacyCheckout ? 'ASC' : 'DESC'}
  `, [userId, legacyCheckout ? 1 : 0, cardId, cardId, cardId]);
}

function sourceEntries(entries, card, game) {
  const matching = entries.filter(entry => (entry.card_id === card.card_id || entry.reverse_card_id === card.card_id) && entry.game === game);
  if (card.source_entry_id == null) return matching;
  const lead = matching.find(entry => entry.entry_id === card.source_entry_id);
  if (!lead) return [];
  return [lead, ...matching.filter(entry => entry.entry_id !== lead.entry_id
    && entry.location_id === lead.location_id && entry.compartment_id === lead.compartment_id)];
}

// Allocate physical rows, not faces. Reassign earlier choices when a paired
// token is the only source for a later face, rather than reporting a false shortage.
function planCardSources(entries, cards, game, allocated = new Map(), selectSources = sourceEntries) {
  const remaining = new Map(entries.map(entry => [entry.entry_id, Math.max(0, entry.quantity - (allocated.get(entry.entry_id) || 0))]));
  const candidates = cards.map(card => selectSources(entries, card, card.game || game));
  const plans = cards.map(() => new Map());
  function assign(index, needed, seen) {
    if (seen.has(index)) return 0;
    seen.add(index);
    for (const entry of candidates[index]) {
      const free = remaining.get(entry.entry_id);
      if (free > 0) {
        const take = Math.min(needed, free);
        remaining.set(entry.entry_id, free - take);
        plans[index].set(entry.entry_id, (plans[index].get(entry.entry_id) || 0) + take);
        return take;
      }
    }
    for (const entry of candidates[index]) {
      for (let other = 0; other < cards.length; other++) {
        const used = plans[other].get(entry.entry_id) || 0;
        if (!used || seen.has(other)) continue;
        const moved = assign(other, Math.min(needed, used), seen);
        if (!moved) continue;
        plans[other].set(entry.entry_id, used - moved);
        plans[index].set(entry.entry_id, (plans[index].get(entry.entry_id) || 0) + moved);
        return moved;
      }
    }
    return 0;
  }
  for (let index = 0; index < cards.length; index++) {
    let needed = cards[index].quantity;
    while (needed > 0) {
      const take = assign(index, needed, new Set());
      if (!take) break;
      needed -= take;
    }
  }
  return plans;
}

// New checkouts retain exact entries. Legacy checkouts are allocated once at
// startup; the fallback also supports old backups without allocation records.
async function checkedOutSources(userId) {
  const sources = await db.all(`
    SELECT a.* FROM deck_card_allocations a JOIN decks d ON d.id = a.deck_id
    WHERE d.user_id = ? AND d.checked_out = 1 AND d.inventory_type = 'collection'
  `, [userId]);
  const legacy = await db.all(`
    SELECT dc.*, d.game FROM deck_cards dc JOIN decks d ON d.id = dc.deck_id
    WHERE d.user_id = ? AND d.checked_out = 1 AND d.inventory_type = 'collection'
      AND dc.quantity > 0 AND NOT EXISTS (
        SELECT 1 FROM deck_card_allocations a WHERE a.deck_id = dc.deck_id AND a.card_id = dc.card_id
      )
    ORDER BY (dc.source_entry_id IS NOT NULL) DESC, d.id, dc.card_id
  `, [userId]);
  if (!legacy.length) return sources;
  const entries = await physicalCardEntries(userId, null, true);
  const allocated = new Map();
  for (const row of sources) allocated.set(row.entry_id, (allocated.get(row.entry_id) || 0) + row.quantity);
  const plans = planCardSources(entries, legacy, 'mtg', allocated);
  for (let index = 0; index < legacy.length; index++) {
    const card = legacy[index];
    for (const [entry_id, quantity] of plans[index]) {
      if (quantity > 0) sources.push({ deck_id: card.deck_id, card_id: card.card_id, entry_id, quantity });
    }
  }
  return sources;
}

// Persist reservations as exact entries. Callers freeze legacy fallback sources
// before a change can make the fallback pick different physical copies.
async function freezeSources(sources) {
  for (const source of sources) {
    await db.run(`INSERT OR IGNORE INTO deck_card_allocations (deck_id, card_id, entry_id, quantity) VALUES (?, ?, ?, ?)`,
      [source.deck_id, source.card_id, source.entry_id, source.quantity]);
  }
}

// Shared display allocation: pulled copies are shown, but never reserved.
async function cardDeckAllocations(userId, sources) {
  const alloc = new Map();
  const inDeck = new Map();
  const deckAllocations = new Map();
  const deckNames = new Map((await db.all(
    "SELECT id, name FROM decks WHERE user_id = ? AND inventory_type = 'collection'", [userId]
  )).map(deck => [deck.id, deck.name]));
  function recordAllocation(entryId, deckId, quantity, checkedOut) {
    if (!deckAllocations.has(entryId)) deckAllocations.set(entryId, []);
    const allocations = deckAllocations.get(entryId);
    const existing = allocations.find(item => item.deck_id === deckId && item.checked_out === checkedOut);
    if (existing) existing.quantity += quantity;
    else allocations.push({ deck_id: deckId, name: deckNames.get(deckId), quantity, checked_out: checkedOut });
    inDeck.set(entryId, (inDeck.get(entryId) || 0) + quantity);
  }
  for (const source of sources) {
    alloc.set(source.entry_id, (alloc.get(source.entry_id) || 0) + source.quantity);
    recordAllocation(source.entry_id, source.deck_id, source.quantity, true);
  }
  const pulled = await db.all(`
    SELECT dc.*, d.game FROM deck_cards dc JOIN decks d ON d.id = dc.deck_id
    WHERE d.user_id = ? AND d.inventory_type = 'collection'
      AND d.checked_out = 0 AND dc.checked_out = 1 AND dc.quantity > 0
    ORDER BY (dc.source_entry_id IS NOT NULL) DESC, d.id, dc.card_id
  `, [userId]);
  const entries = pulled.length ? await physicalCardEntries(userId) : [];
  for (const card of pulled) {
    let needed = card.quantity;
    for (const entry of sourceEntries(entries, card, card.game)) {
      const take = Math.min(needed, Math.max(0, entry.quantity - (inDeck.get(entry.entry_id) || 0)));
      if (take > 0) recordAllocation(entry.entry_id, card.deck_id, take, false);
      needed -= take;
      if (needed <= 0) break;
    }
  }
  return { alloc, inDeck, deckAllocations };
}

async function checkedOutAllocation(userId, excludeDeckId = null) {
  const allocated = new Map();
  for (const source of await checkedOutSources(userId)) {
    if (Number(excludeDeckId) === source.deck_id) continue;
    allocated.set(source.entry_id, (allocated.get(source.entry_id) || 0) + source.quantity);
  }
  return allocated;
}

// List status uses usable inventory, not the return guide (which keeps archived sources).
async function deckMissingCards(decks, userId) {
  const missing = new Map(decks.map(deck => [deck.id, 0]));
  if (!decks.length) return missing;
  const cards = await db.all(`SELECT dc.* FROM deck_cards dc JOIN decks d ON d.id = dc.deck_id
    WHERE d.user_id = ? AND d.game = 'mtg' AND dc.quantity > 0`, [userId]);
  const entries = await physicalCardEntries(userId);
  const allocated = new Map();
  const ownAllocations = new Map();
  for (const source of await checkedOutSources(userId)) {
    allocated.set(source.entry_id, (allocated.get(source.entry_id) || 0) + source.quantity);
    const key = `${source.deck_id}:${source.card_id}:${source.entry_id}`;
    ownAllocations.set(key, (ownAllocations.get(key) || 0) + source.quantity);
  }
  const nonphysical = await db.all(`SELECT c.id AS entry_id, c.card_id, c.reverse_card_id, c.quantity, c.game, c.list_type
    FROM collection c JOIN card_cache cc ON cc.id = c.card_id AND cc.game = c.game
    WHERE c.user_id = ? AND c.list_type IN ('arena', 'graveyard') AND c.game = 'mtg' AND c.quantity > 0`, [userId]);
  for (const deck of decks) {
    const deckCards = cards.filter(card => card.deck_id === deck.id);
    const physical = (deck.inventory_type || 'collection') === 'collection';
    const candidates = physical ? entries : nonphysical.filter(entry => entry.list_type === deck.inventory_type);
    const plans = !physical || !deck.checked_out
      ? planCardSources(candidates, deckCards, deck.game, physical ? allocated : new Map()) : null;
    for (let index = 0; index < deckCards.length; index++) {
      const card = deckCards[index];
      const available = plans
        ? [...plans[index].values()].reduce((sum, quantity) => sum + quantity, 0)
        : candidates.reduce((sum, entry) => sum + Math.min(entry.quantity,
          ownAllocations.get(`${deck.id}:${card.card_id}:${entry.entry_id}`) || 0), 0);
      missing.set(deck.id, missing.get(deck.id) + Math.max(0, card.quantity - available));
    }
  }
  return missing;
}

function sourcePlacement(entry) {
  return {
    ...entry,
    location_name: entry.location_name || 'Unassigned Pile',
    compartment_display: entry.compartment_idx != null
      ? compartmentLabel({ label: entry.compartment_label, idx: entry.compartment_idx }, entry.location_type)
      : entry.compartment_label,
    position: entry.location_id == null ? null : entry.position
  };
}

async function deckCardSources(userId, deckId, cardId, sourceEntryId = null) {
  const allocated = await checkedOutAllocation(userId, deckId);
  const groups = new Map();
  for (const entry of await physicalCardEntries(userId, cardId)) {
    if (entry.game !== 'mtg') continue;
    const key = `${entry.location_id}:${entry.compartment_id}`;
    let group = groups.get(key);
    if (!group) {
      group = { entry_id: entry.entry_id, location_id: entry.location_id, compartment_id: entry.compartment_id,
        location_name: entry.location_name || 'Unassigned Pile',
        storage_unit_name: entry.storage_unit_name,
        compartment_display: sourcePlacement(entry).compartment_display,
        position: entry.location_id == null ? null : entry.position, quantity: 0, available: 0, entry_count: 0 };
      groups.set(key, group);
    }
    if (entry.entry_id === sourceEntryId) group.entry_id = sourceEntryId;
    group.quantity += entry.quantity;
    group.available += Math.max(0, entry.quantity - (allocated.get(entry.entry_id) || 0));
    if (++group.entry_count > 1) group.position = null;
  }
  return [...groups.values()];
}

async function validateDeckSource(userId, deckId, cardId, quantity, sourceEntryId, { mode = 'addition', savedSourceEntryId = null } = {}) {
  if (sourceEntryId == null) return;
  const deck = await db.get('SELECT inventory_type FROM decks WHERE id = ? AND user_id = ?', [deckId, userId]);
  if (!deck || (deck.inventory_type || 'collection') !== 'collection') {
    throw Object.assign(new Error('Only Physical decks can select physical sources'), { status: 400 });
  }
  if (mode === 'draft') {
    // Saved preferences can outlive inventory, including deleted-entry restore tombstones.
    if (sourceEntryId === savedSourceEntryId) return;
    const source = await db.get(`SELECT id FROM collection
      WHERE id = ? AND user_id = ? AND (card_id = ? OR reverse_card_id = ?) AND list_type = 'collection' AND game = 'mtg'`,
    [sourceEntryId, userId, cardId, cardId]);
    if (!source) {
      throw Object.assign(new Error('Selected source must belong to this card in your Physical inventory.'), { status: 400 });
    }
    return;
  }
  const source = (await deckCardSources(userId, deckId, cardId, sourceEntryId)).find(entry => entry.entry_id === sourceEntryId);
  if (!source || source.available < quantity) {
    throw Object.assign(new Error('Selected source is unavailable or does not have enough copies. Choose another source or Automatic.'), { status: 400 });
  }
}

// The pull list and checkout share this plan. A return reads the recorded
// entries, including missing copies, instead of allocating different cards.
async function deckLocations(deck, userId) {
  if ((deck.inventory_type || 'collection') !== 'collection') {
    throw Object.assign(new Error('Only Physical decks have physical card locations'), { status: 400 });
  }
  const cards = await db.all(`SELECT dc.*, cc.name, cc.printed_name FROM deck_cards dc
    JOIN card_cache cc ON cc.id = dc.card_id WHERE dc.deck_id = ? AND dc.quantity > 0`, [deck.id]);
  const entries = deck.checked_out
    ? await db.all(`
        SELECT c.id AS entry_id, c.card_id, c.reverse_card_id, c.position, c.location_id, c.compartment_id,
          cc.name AS card_name, cc.printed_name, cc.set_name, cc.number, cc.image_url,
          su.name AS storage_unit_name,
          l.name AS location_name, l.type AS location_type, cp.label AS compartment_label, cp.idx AS compartment_idx
        FROM collection c JOIN card_cache cc ON cc.id = c.card_id
        LEFT JOIN locations l ON l.id = c.location_id AND l.user_id = c.user_id
        LEFT JOIN storage_units su ON su.id = l.storage_unit_id AND su.user_id = c.user_id
        LEFT JOIN compartments cp ON cp.id = c.compartment_id AND cp.location_id = l.id
        WHERE c.user_id = ?
      `, [userId])
    : await physicalCardEntries(userId);
  const allocated = deck.checked_out ? null : await checkedOutAllocation(userId, deck.id);
  const actual = deck.checked_out ? (await checkedOutSources(userId)).filter(row => row.deck_id === deck.id) : [];
  const plans = deck.checked_out ? null : planCardSources(entries, cards, deck.game, allocated);
  return cards.map((card, index) => {
    let needed = card.quantity;
    const locations = [];
    const candidates = deck.checked_out ? entries : sourceEntries(entries, card, deck.game);
    for (const entry of candidates) {
      if (needed <= 0) break;
      let take;
      if (deck.checked_out) {
        take = actual.find(row => row.card_id === card.card_id && row.entry_id === entry.entry_id)?.quantity || 0;
      } else {
        take = plans[index].get(entry.entry_id) || 0;
      }
      if (!take) continue;
      needed -= take;
      locations.push({ ...sourcePlacement(entry), take, card_name: entry.printed_name || entry.card_name });
    }
    return { card_id: card.card_id, card_name: card.printed_name || card.name,
      source_entry_id: card.source_entry_id, required: card.quantity,
      found: card.quantity - needed, missing: needed, locations };
  });
}

async function reserveDeckSources(deck, userId) {
  const plan = await deckLocations(deck, userId);
  const missing = plan.filter(card => card.missing > 0);
  if (missing.length) {
    throw Object.assign(new Error(missing.some(card => card.source_entry_id != null)
      ? 'Selected source is unavailable or does not have enough copies. Choose another source or Automatic.'
      : 'Not enough cards available to check out this deck.'),
    { status: 400, details: missing.map(card => `Missing ${card.missing}x ${card.card_name}`) });
  }
  for (const card of plan) {
    for (const location of card.locations) {
      await db.run(`INSERT INTO deck_card_allocations (deck_id, card_id, entry_id, quantity) VALUES (?, ?, ?, ?)`,
        [deck.id, card.card_id, location.entry_id, location.take]);
    }
  }
}

function assertStorageInventory(location, listType = 'collection') {
  if ((location.inventory_type || 'collection') !== listType) {
    throw Object.assign(new Error('Cards and containers must belong to the same inventory.'), { status: 400 });
  }
}

// Append after the last occupied slot, including gaps and all copies of an unstacked row.
async function appendPosition(compartmentId, userId, listType, twinKey = null, excludeEntryId = null) {
  const row = await db.get(`
    SELECT MAX(MAX(1, ROUND(COALESCE(position, 0) / 1000.0)) + ${twinKey ? '1' : 'quantity'}) AS next_slot
      ${twinKey ? `, MIN(CASE WHEN position > 0 AND ${STACK_KEY_SQL} = ? THEN position END) AS twin` : ''}
    FROM collection WHERE compartment_id = ? AND user_id = ? AND COALESCE(list_type, 'collection') = ? AND id IS NOT ?
  `, [...(twinKey ? [twinKey] : []), compartmentId, userId, listType, excludeEntryId]);
  return row.twin ?? (row.next_slot || 1) * 1000;
}

async function rebalanceAfterMove(compartmentId, userId, location) {
  if (!compartmentId) return;
  location ??= await db.get(`SELECT l.type, l.sort_order, l.foil_sorting FROM locations l
    JOIN compartments cp ON cp.location_id = l.id WHERE cp.id = ? AND l.user_id = ?`, [compartmentId, userId]);
  if (!location || (location.sort_order === 'custom' && isBinderType(location.type))) return;
  await rebalanceCompartmentByScheme(db, compartmentId, location.sort_order, location.foil_sorting);
}

// Resolves where a card should actually land.
async function resolveCompartmentAndPosition(opts) {
  const {
    locationId: locId,
    compartmentId,
    position,
    userId: uId,
    cardId: cId,
    printing,
    foilTreatment = null,
    reverseCardId = null,
    language,
    listType = 'collection',
    quantity = 1,
    excludeEntryId
  } = opts;

  if (compartmentId !== undefined && compartmentId !== null) {
    const compartment = await db.get(`
      SELECT c.id, c.idx, c.label, c.capacity, l.id as loc_id, l.type as loc_type, l.name as loc_name, l.allow_stacking, l.inventory_type
      FROM compartments c JOIN locations l ON c.location_id = l.id
      WHERE c.id = ? AND l.user_id = ?
    `, [compartmentId, uId]);
    if (!compartment) throw Object.assign(new Error('Invalid compartment'), { status: 400 });
    assertStorageInventory(compartment, listType);
    if (locId && Number(locId) !== compartment.loc_id) throw Object.assign(new Error('Compartment does not belong to this container'), { status: 400 });

    const label = `${compartmentLabel(compartment, compartment.loc_type)} (in ${compartment.loc_name})`;
    const resolved = position !== undefined ? position : await appendPosition(compartmentId, uId, listType,
      compartment.allow_stacking ? stackKey({ card_id: cId, reverse_card_id: reverseCardId, printing, foil_treatment: foilTreatment, language }) : null,
      excludeEntryId);
    return { compartment_id: compartmentId, position: resolved, label, location_id: compartment.loc_id };
  }
  if (!locId) {
    return { compartment_id: null, position: position !== undefined ? position : 0 };
  }

  const location = await db.get(`SELECT * FROM locations WHERE id = ? AND user_id = ?`, [locId, uId]);
  if (!location) throw Object.assign(new Error('Invalid location ID'), { status: 400 });
  assertStorageInventory(location, listType);

  let cardMetadata = await db.get(`SELECT ${RULE_CARD_COLUMNS} FROM card_cache cc WHERE cc.id = ?`, [cId]);
  if (!cardMetadata) cardMetadata = { name: cId || '', types: [] };
  // card_cache has no id column selected above, and a stacking container matches
  // a copy against its twin by card id — so carry it on explicitly.
  cardMetadata.card_id = cId;
  cardMetadata.reverse_card_id = reverseCardId;
  cardMetadata.list_type = listType;
  cardMetadata.quantity = quantity;
  cardMetadata.entry_id = excludeEntryId;
  cardMetadata.printing = printing || 'Normal';
  cardMetadata.foil_treatment = foilTreatment;
  cardMetadata.language = language || 'English';
  try { cardMetadata.types = JSON.parse(cardMetadata.types || '[]'); } catch { cardMetadata.types = []; }

  if (!locationAcceptsCard(location, cardMetadata)) {
    return { compartment_id: null, position: 0, rejected: true };
  }

  const recommended = await recommendSlot(db, location, cardMetadata);
  if (!recommended) return { compartment_id: null, position: 0, rejected: true };
  return { compartment_id: recommended.compartment_id, position: recommended.position, location_id: recommended.location_id, label: recommended.label };
}

async function describePlacement(database, entryId, userId) {
  const row = await database.get(`
    SELECT c.compartment_id, c.position, c.location_id,
           cp.idx, cp.label, l.type as loc_type, l.name as loc_name
    FROM collection c
    JOIN compartments cp ON c.compartment_id = cp.id
    JOIN locations l ON cp.location_id = l.id
    WHERE c.id = ? AND c.user_id = ?
  `, [entryId, userId]);
  if (!row) return null;
  const seq = Math.max(1, Math.round((row.position || 0) / 1000));
  const label = `${compartmentLabel(row, row.loc_type)}, Pos ${seq} (in ${row.loc_name})`;
  return { location_id: row.location_id, compartment_id: row.compartment_id, position: row.position, label };
}

function normalizeRuleConfig(rule_config) {
  if (rule_config === undefined || rule_config === null || rule_config === '') return null;
  if (typeof rule_config === 'string') { JSON.parse(rule_config); return rule_config; }
  return JSON.stringify(rule_config);
}

// Reservations occupy consecutive copies in deck order. Each segment keeps
// the intersection of its original copy range with each reservation.
async function redistributeAllocations(reservations, segments) {
  reservations.sort((a, b) => a.deck_id - b.deck_id || a.card_id.localeCompare(b.card_id));
  let offset = 0;
  for (const source of reservations) {
    await db.run('DELETE FROM deck_card_allocations WHERE deck_id = ? AND card_id = ? AND entry_id = ?',
      [source.deck_id, source.card_id, source.entry_id]);
    for (const segment of segments) {
      const quantity = Math.min(offset + source.quantity, segment.offset + segment.quantity)
        - Math.max(offset, segment.offset);
      if (quantity > 0) {
        await db.run(`INSERT INTO deck_card_allocations (deck_id, card_id, entry_id, quantity) VALUES (?, ?, ?, ?)`,
          [source.deck_id, source.card_id, segment.id, quantity]);
      }
    }
    offset += source.quantity;
  }
}

function assertMoveCount(count) {
  if (!Number.isSafeInteger(count) || count > 10000) {
    throw Object.assign(new Error('Move at most 10000 copies at a time.'), { status: 400 });
  }
}

// The caller holds a transaction. Reuse whole single copies, split only the
// selected quantity from legacy stacks, and leave remaining source copies intact.
// Return moved row IDs by original entry so callers can follow split copies.
async function moveContainerCopies(userId, locationId, compartmentId, entries, quantity, placement = null, frozenSources = null) {
  const moved = new Map();
  if (quantity <= 0 || entries.length === 0) return moved;
  assertMoveCount(Math.min(quantity, entries.reduce((sum, entry) => sum + entry.available, 0)));
  // Linked deck edits freeze and exclude reservations before their first move.
  if (!frozenSources) {
    frozenSources = await checkedOutSources(userId);
    await freezeSources(frozenSources);
  }
  const reservations = new Map();
  for (const source of frozenSources) {
    if (!reservations.has(source.entry_id)) reservations.set(source.entry_id, []);
    reservations.get(source.entry_id).push(source);
  }
  // Batch destinations are nonstacking boxes. Automatic filing resolves each copy separately.
  const start = placement ? placement.position : await appendPosition(compartmentId, userId, entries[0].list_type || 'collection');
  let offset = 0;
  const sources = new Set();
  for (const entry of entries) {
    if (quantity <= 0) break;
    const copies = Math.min(quantity, entry.available);
    quantity -= copies;
    const originalUsed = copies === entry.quantity;
    const retainedQuantity = originalUsed ? 1 : entry.quantity - copies;
    const movedIds = originalUsed ? [entry.id] : [];
    moved.set(entry.id, movedIds);
    const reserved = reservations.get(entry.id);
    const segments = reserved && entry.quantity > 1 ? [{ id: entry.id, offset: 0, quantity: retainedQuantity }] : null;
    if (originalUsed) {
      await db.run(`
        UPDATE collection SET quantity = 1, location_id = ?, compartment_id = ?, position = ?
        WHERE id = ? AND user_id = ?
      `, [locationId, compartmentId, start + offset++ * 1000, entry.id, userId]);
    } else {
      await db.run(`UPDATE collection SET quantity = quantity - ? WHERE id = ? AND user_id = ?`, [copies, entry.id, userId]);
    }
    for (let copy = originalUsed ? 1 : 0; copy < copies; copy++) {
      const inserted = await db.run(`
        INSERT INTO collection (
          card_id, user_id, quantity, condition, printing, language, purchase_price,
          favorite, is_trade, list_type, game, added_at, notes, grader, grade,
          cert_number, market_value, market_value_source, market_value_at, missing,
          location_id, compartment_id, position, last_verified_at, reverse_card_id, foil_treatment
        ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        entry.card_id, userId, entry.condition, entry.printing, entry.language, entry.purchase_price,
        entry.favorite, entry.is_trade, entry.list_type, entry.game, entry.added_at, entry.notes, entry.grader,
        entry.grade, entry.cert_number, entry.market_value, entry.market_value_source, entry.market_value_at, entry.missing,
        locationId, compartmentId, start + offset++ * 1000, entry.last_verified_at, entry.reverse_card_id || null, entry.foil_treatment ?? null
      ]);
      segments?.push({ id: inserted.lastID, offset: entry.quantity - copies + copy, quantity: 1 });
      movedIds.push(inserted.lastID);
    }
    if (segments) await redistributeAllocations(reserved, segments);
    if (!placement && entry.compartment_id) sources.add(entry.compartment_id);
  }
  for (const source of sources) await rebalanceAfterMove(source, userId);
  return moved;
}
module.exports = {
  defaultCompartmentPlan,
  physicalCardEntries,
  sourceEntries,
  planCardSources,
  moveContainerCopies,
  assertMoveCount,
  rebalanceAfterMove,
  redistributeAllocations,
  freezeSources,
  checkedOutAllocation,
  checkedOutSources,
  cardDeckAllocations,
  deckMissingCards,
  deckCardSources,
  validateDeckSource,
  deckLocations,
  reserveDeckSources,
  assertStorageInventory,
  resolveCompartmentAndPosition,
  describePlacement,
  normalizeRuleConfig,
};
