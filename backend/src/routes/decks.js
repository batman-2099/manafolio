const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const cardApi = require('../utils/cardApi');
const { parseCardRow, recordPrice } = require('../utils/priceHelpers');
const { deckCardSources, validateDeckSource, deckLocations, reserveDeckSources, deckMissingCards, checkedOutSources, freezeSources, planCardSources, moveContainerCopies, assertMoveCount, defaultCompartmentPlan } = require('../utils/collectionHelpers');
const { isCommanderFormat, MAX_DECK_QUANTITY, validDeckQuantity, validateDeckAddition } = require('../utils/deckRules');
const { FORMATS } = require('../utils/aiDecks');
const scryfallApi = require('../scryfallApi');
const { parseManaboxText } = require('../utils/csvMappers');
const mtgjsonApi = require('../mtgjsonApi');
const archidektApi = require('../archidektApi');
const { normalizeCardBack } = require('../utils/cardBack');
const { acquisitionPlan, acquisitionDeckNeeds } = require('../utils/acquisitionPlanner');
const { composition, recordRevision } = require('../utils/deckRevisions');
const { moveDeckCardChanges } = require('../utils/deckCardMoves');

const router = express.Router();

router.get('/:id/revisions', async (req, res) => {
  try {
    const deck = await db.get("SELECT id FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'", [req.params.id, req.user.id]);
    if (!deck) return res.status(404).json({ error: 'Deck not found' });
    const revisions = await db.all('SELECT id, created_at, kind, snapshot FROM deck_revisions WHERE deck_id = ? ORDER BY id DESC', [deck.id]);
    const cards = await db.all(`SELECT id, name, printed_name, set_name, number, image_url FROM card_cache WHERE id IN (
      SELECT json_extract(card.value, '$.card_id') FROM deck_revisions r, json_each(r.snapshot, '$.cards') card WHERE r.deck_id = ?
    )`, [deck.id]);
    res.json({ revisions: revisions.map(row => ({ ...row, snapshot: JSON.parse(row.snapshot) })), cards });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to retrieve deck history' });
  }
});

router.post('/:id/revisions/:revisionId/restore', async (req, res) => {
  try {
    const deck = await db.get("SELECT * FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'", [req.params.id, req.user.id]);
    if (!deck) return res.status(404).json({ error: 'Deck not found' });
    const revision = await db.get('SELECT snapshot FROM deck_revisions WHERE id = ? AND deck_id = ?', [req.params.revisionId, deck.id]);
    if (!revision) return res.status(404).json({ error: 'Revision not found' });
    const snapshot = JSON.parse(revision.snapshot);
    req.body = { ...deck, ...snapshot, cards: snapshot.cards.map(card => ({ ...card, pulled: false })) };
    req.restoringRevision = true;
    return saveDeckEditor(req, res);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to restore deck revision' });
  }
});

router.post('/acquisition-plan', async (req, res) => {
  try {
    res.json(await db.withTransaction(() => acquisitionPlan(req.user.id, req.body)));
  } catch (error) {
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not calculate the acquisition plan.' });
  }
});

router.post('/acquisition-plan/wishlist', async (req, res) => {
  if (req.body?.confirmed !== true || typeof req.body?.revision !== 'string') {
    return res.status(400).json({ error: 'Preview and confirm the plan before adding to Wishlist.' });
  }
  try {
    const result = await db.withTransaction(async () => {
      const plan = await acquisitionPlan(req.user.id, req.body);
      if (plan.inventory !== 'collection') throw Object.assign(new Error('Arena plans cannot be added to the physical Wishlist.'), { status: 400 });
      if (plan.revision !== req.body.revision) throw Object.assign(new Error('The plan changed. Preview it again before confirming.'), { status: 409 });
      let added = 0;
      for (const item of plan.items) {
        if (!item.to_add) continue;
        await db.run(`INSERT INTO collection (card_id, quantity, user_id, game, list_type, printing, language)
          VALUES (?, ?, ?, 'mtg', 'wishlist', 'Normal', ?)`, [item.card_id, item.to_add, req.user.id, item.language || 'English']);
        added += item.to_add;
      }
      return { added };
    });
    res.json(result);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not add the plan to Wishlist.' });
  }
});

// Share management stays account-scoped; the public capability only grants reading.
router.route('/:id/share').all((req, res, next) => {
  if (!/^[1-9]\d*$/.test(req.params.id) || !Number.isSafeInteger(Number(req.params.id))) {
    return res.status(400).json({ error: 'Invalid deck ID' });
  }
  next();
}).get(async (req, res) => {
  try {
    const deck = await db.get(`SELECT s.token FROM decks d LEFT JOIN deck_shares s ON s.deck_id = d.id
      WHERE d.id = ? AND d.user_id = ? AND d.game = 'mtg'`, [req.params.id, req.user.id]);
    if (!deck) return res.status(404).json({ error: 'Deck not found' });
    res.json({ url: deck.token ? `/share/deck/${deck.token}` : null });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to retrieve deck share' });
  }
}).post(async (req, res) => {
  if (req.body?.regenerate !== undefined && typeof req.body.regenerate !== 'boolean') {
    return res.status(400).json({ error: 'Invalid regenerate option' });
  }
  try {
    const share = await db.withTransaction(async () => {
      const deck = await db.get(`SELECT id FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`,
        [req.params.id, req.user.id]);
      if (!deck) return null;
      const existing = await db.get('SELECT token FROM deck_shares WHERE deck_id = ?', [deck.id]);
      if (existing && !req.body?.regenerate) return existing;
      const token = crypto.randomBytes(32).toString('hex');
      await db.run(`INSERT INTO deck_shares (deck_id, token) VALUES (?, ?)
        ON CONFLICT(deck_id) DO UPDATE SET token = excluded.token`, [deck.id, token]);
      return { token };
    });
    if (!share) return res.status(404).json({ error: 'Deck not found' });
    res.json({ url: `/share/deck/${share.token}` });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to share deck' });
  }
}).delete(async (req, res) => {
  try {
    const found = await db.withTransaction(async () => {
      const deck = await db.get(`SELECT id FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`,
        [req.params.id, req.user.id]);
      if (!deck) return false;
      await db.run('DELETE FROM deck_shares WHERE deck_id = ?', [deck.id]);
      return true;
    });
    if (!found) return res.status(404).json({ error: 'Deck not found' });
    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to revoke deck share' });
  }
});


// Get User Decks
router.get('/', async (req, res) => {
  if (req.query?.game !== undefined && req.query.game !== 'mtg') return res.status(400).json({ error: 'Unsupported game' });
  try {
    const query = `
      SELECT
        d.id,
        d.name,
        d.description,
        d.game,
        d.format,
        d.category,
        d.accent_color,
        d.target_size,
        d.commander_card_id,
        d.created_at,
        d.checked_out,
        d.inventory_type,
        d.container_id,
        container.name AS container_name,
        d.checked_out_at,
        d.wins,
        d.losses,
        d.sleeved,
        COUNT(dc.card_id) as total_card_types,
        COALESCE(SUM(dc.quantity), 0) as total_cards,
        COALESCE(SUM(CASE WHEN cc.color_identity LIKE '%"White"%' OR cc.color_identity LIKE '%"W"%' THEN dc.quantity ELSE 0 END), 0) AS white_cards,
        COALESCE(SUM(CASE WHEN cc.color_identity LIKE '%"Blue"%' OR cc.color_identity LIKE '%"U"%' THEN dc.quantity ELSE 0 END), 0) AS blue_cards,
        COALESCE(SUM(CASE WHEN cc.color_identity LIKE '%"Black"%' OR cc.color_identity LIKE '%"B"%' THEN dc.quantity ELSE 0 END), 0) AS black_cards,
        COALESCE(SUM(CASE WHEN cc.color_identity LIKE '%"Red"%' OR cc.color_identity LIKE '%"R"%' THEN dc.quantity ELSE 0 END), 0) AS red_cards,
        COALESCE(SUM(CASE WHEN cc.color_identity LIKE '%"Green"%' OR cc.color_identity LIKE '%"G"%' THEN dc.quantity ELSE 0 END), 0) AS green_cards,
        COALESCE(SUM(CASE WHEN cc.color_identity = '[]' THEN dc.quantity ELSE 0 END), 0) AS colorless_cards
      FROM decks d
      LEFT JOIN locations container ON container.id = d.container_id AND container.user_id = d.user_id
      LEFT JOIN deck_cards dc ON d.id = dc.deck_id
      LEFT JOIN card_cache cc ON dc.card_id = cc.id
      WHERE d.user_id = ? AND d.game = 'mtg'
      GROUP BY d.id
      ORDER BY d.created_at DESC
    `;
    const rows = await db.all(query, [req.user.id]);
    const missing = await deckMissingCards(rows, req.user.id);
    const purchases = await acquisitionDeckNeeds(req.user.id);
    res.json(rows.map(deck => ({ ...deck, missing_cards: missing.get(deck.id), purchase_needed: purchases.get(deck.id) || { exact: 0, any: 0 } })));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to retrieve decks' });
  }
});

router.post('/archidekt/preview', async (req, res) => {
  try {
    const { name, description, card_count, commander } = await archidektApi.getDeck(req.body?.url);
    res.json({ name, description, card_count, commander });
  } catch (error) {
    res.status(error.status || 502).json({ error: error.status ? error.message : 'Unable to load the Archidekt deck.' });
  }
});

// Create Deck
router.post('/', async (req, res) => {
  const { 
    name, 
    description = '', 
    game = 'mtg',
    format = 'Standard',
    category = 'Competitive',
    accent_color = '#eab308',
    target_size = 60,
    decklist_text = '',
    decklist_format = 'plain',
    precon_file = '',
    archidekt_url = '',
    inventory_type = 'collection',
    commander_card_id
  } = req.body;
  
  if (!name) {
    return res.status(400).json({ error: 'Deck name is required' });
  }
  if (game !== 'mtg') return res.status(400).json({ error: 'Unsupported game' });
  const deckGame = 'mtg';
  const targetSizeNum = Number(target_size);
  if (!Number.isInteger(targetSizeNum) || targetSizeNum < 1 || targetSizeNum > 300) {
    return res.status(400).json({ error: 'target_size must be between 1 and 300' });
  }
  if (!['collection', 'arena', 'graveyard'].includes(inventory_type)) {
    return res.status(400).json({ error: 'Invalid deck inventory type' });
  }
  const inventoryType = inventory_type;
  if (archidekt_url !== '' && (typeof archidekt_url !== 'string' || !archidekt_url.trim())) {
    return res.status(400).json({ error: 'archidekt_url must be a non-empty string' });
  }
  if (archidekt_url && (precon_file || decklist_text || commander_card_id !== undefined)) {
    return res.status(400).json({ error: 'Archidekt import cannot be combined with another deck import or commander selection' });
  }

  if (commander_card_id !== undefined) {
    if (typeof commander_card_id !== 'string' || !commander_card_id.trim()) {
      return res.status(400).json({ error: 'commander_card_id must be a non-empty string' });
    }
    if (!isCommanderFormat(format)) {
      return res.status(400).json({ error: 'Only Commander / EDH or Brawl decks can designate a commander' });
    }
    if (decklist_text || precon_file) {
      return res.status(400).json({ error: 'Commander creation cannot be combined with a decklist or precon import' });
    }
  }

  try {
    let preconPairs = null;
    if (archidekt_url) {
      const { rows } = await archidektApi.getDeck(archidekt_url);
      const { cards, pairs } = await scryfallApi.bulkFetchByIdentifier(rows, undefined, { localFirst: true });
      if (new Set(pairs.map(({ row }) => row)).size !== rows.length
        || pairs.some(({ row, card }) => scryfallApi.scryfallUuid(card.id)?.toLowerCase() !== row.id.toLowerCase())) {
        return res.status(422).json({ error: 'Every Archidekt card must resolve to its exact printing before creating the deck.' });
      }
      await scryfallApi.cacheCards(cards);
      preconPairs = pairs;
    } else if (precon_file) {
      const precon = await mtgjsonApi.getDeck(precon_file);
      if (!precon) return res.status(404).json({ error: 'MTGJSON deck not found' });
      const rows = mtgjsonApi.deckCardRows(precon).filter(row => !row.isToken);
      if (!rows.length) return res.status(422).json({ error: 'This MTGJSON deck has no importable cards' });
      const { cards, pairs } = await scryfallApi.bulkFetchByIdentifier(rows, undefined, { localFirst: true });
      if (!pairs.length) return res.status(422).json({ error: 'No MTGJSON cards matched Scryfall' });
      if (rows.some(row => row.isCommander) && !pairs.some(({ row }) => row.isCommander)) {
        return res.status(422).json({ error: 'The precon commander must resolve before creating a deck.' });
      }
      if (pairs.length !== rows.length || new Set(pairs.map(({ row }) => row)).size !== rows.length
        || pairs.some(({ row }) => !rows.includes(row))) {
        return res.status(422).json({ error: 'All MTGJSON cards must resolve before creating a deck.' });
      }
      await scryfallApi.cacheCards(cards);
      preconPairs = pairs;
    }


    const additions = new Map();
    const addPrinting = (cardId, quantity) => {
      const total = (additions.get(cardId) || 0) + quantity;
      if (!validDeckQuantity(quantity) || !validDeckQuantity(total)) {
        throw Object.assign(new Error('Invalid deck card quantity'), { status: 400 });
      }
      additions.set(cardId, total);
    };
    // Optional decklist import. ManaBox identifies a printing by set and
    // collector number, so resolve those identifiers in batches instead of
    // guessing from a card name shared by many printings.
    if (preconPairs) {
      for (const { row, card } of preconPairs) {
        addPrinting(card.id, row.quantity);
      }
    } else if (decklist_text && typeof decklist_text === 'string') {
      const manaBoxItems = deckGame === 'mtg' ? parseManaboxText(decklist_text) : [];
      if (manaBoxItems.length || decklist_format === 'manabox') {
        if (!manaBoxItems.length) {
          const error = new Error('No ManaBox cards found in the decklist');
          error.status = 422;
          throw error;
        }
        const { cards, pairs } = await scryfallApi.bulkFetchByIdentifier(manaBoxItems.map(item => ({
          ...item,
          set_id: item.set_code,
          number: item.collector_number
        })), undefined, { localFirst: true });
        if (pairs.length !== manaBoxItems.length) {
          const error = new Error(`Only ${pairs.length} of ${manaBoxItems.length} ManaBox cards matched Scryfall`);
          error.status = 422;
          throw error;
        }
        await scryfallApi.cacheCards(cards);
        for (const { row, card } of pairs) {
          addPrinting(card.id, row.quantity);
        }
      } else {
        const lines = decklist_text.split('\n');
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const match = trimmed.match(/^(\d+)x?\s+(.+)$/i);
          if (match) {
            const cardName = match[2].trim();
            const card = await db.get(`SELECT id FROM card_cache WHERE LOWER(name) = LOWER(?) AND game = ? LIMIT 1`, [cardName, deckGame]);
            if (card) {
              addPrinting(card.id, Number(match[1]));
            }
            else if (inventoryType === 'graveyard') {
              throw Object.assign(new Error(`${cardName} was not found in the card catalog`), { status: 400 });
            }
          }
        }
      }
    }
    const preconCommanderId = preconPairs?.find(({ row }) => row.isCommander)?.card.id || null;
    const result = await db.withTransaction(async () => {
      const deck = await db.run(
        `INSERT INTO decks (name, description, game, format, category, accent_color, target_size, inventory_type, user_id, commander_card_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [name, description, deckGame, preconCommanderId ? 'Commander / EDH' : format, category, accent_color, targetSizeNum, inventoryType, req.user.id, preconCommanderId]
      );
      if (commander_card_id !== undefined) {
        const check = await validateDeckAddition({ deckId: deck.lastID, userId: req.user.id, cardId: commander_card_id, newQty: 1, mode: 'draft' });
        if (!check.ok) throw Object.assign(new Error(check.error), { status: 400 });
        await db.run(`INSERT INTO deck_cards (deck_id, card_id, quantity) VALUES (?, ?, 1)`, [deck.lastID, commander_card_id]);
        await db.run(`UPDATE decks SET commander_card_id = ? WHERE id = ? AND user_id = ?`, [commander_card_id, deck.lastID, req.user.id]);
      }
      for (const [cardId, quantity] of additions) {
        if (inventoryType !== 'collection') {
          const check = await validateDeckAddition({ deckId: deck.lastID, userId: req.user.id, cardId, newQty: quantity, mode: 'draft' });
          if (!check.ok) throw Object.assign(new Error(check.error), { status: 400 });
        }
        await db.run(
          `INSERT INTO deck_cards (deck_id, card_id, quantity) VALUES (?, ?, ?)`,
          [deck.lastID, cardId, quantity]
        );
      }
      return deck;
    });

    res.status(201).json({ message: 'Deck created successfully', id: result.lastID });
  } catch (error) {
    if (!error.status) console.error(error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to create deck' });
  }
});

router.patch('/:id/container-link', async (req, res) => {
  const deckId = Number(req.params.id);
  const body = req.body;
  if (!Number.isSafeInteger(deckId) || deckId < 1) {
    return res.status(400).json({ error: 'Invalid deck ID' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => key !== 'container_id')
      || (body.container_id !== null && (!Number.isSafeInteger(body.container_id) || body.container_id < 1))) {
    return res.status(400).json({ error: 'container_id must be a positive integer or null' });
  }
  try {
    const result = await db.withTransaction(async () => {
      const deck = await db.get("SELECT inventory_type FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'", [deckId, req.user.id]);
      if (!deck) throw Object.assign(new Error('Deck not found'), { status: 404 });
      let container = null;
      if (body.container_id !== null) {
        if (!['collection', 'graveyard'].includes(deck.inventory_type)) {
          throw Object.assign(new Error('Only Physical and Graveyard decks can link containers'), { status: 400 });
        }
        container = await db.get('SELECT id, name, inventory_type, game FROM locations WHERE id = ? AND user_id = ?', [body.container_id, req.user.id]);
        if (!container) throw Object.assign(new Error('Container not found'), { status: 404 });
        if (container.inventory_type !== deck.inventory_type || !['mtg', 'any'].includes(container.game)) {
          throw Object.assign(new Error('Choose a Magic container in the same inventory as this deck'), { status: 400 });
        }
      }
      await db.run('UPDATE decks SET container_id = ? WHERE id = ? AND user_id = ?', [body.container_id, deckId, req.user.id]);
      return { container_id: container?.id ?? null, container_name: container?.name ?? null };
    });
    res.json(result);
  } catch (error) {
    if (!error.status) console.error(error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to link deck container' });
  }
});

// Both callers hold the transaction; standalone filing still permits shortages.
async function createDeckContainer(deck, userId, containerName, checkout = false) {
  const cards = await db.all(`
    SELECT dc.*, COALESCE(cc.name, dc.card_id) AS name FROM deck_cards dc
    LEFT JOIN card_cache cc ON cc.id = dc.card_id
    WHERE dc.deck_id = ? ORDER BY dc.card_id
  `, [deck.id]);
  if (!cards.length || cards.some(card => !Number.isSafeInteger(card.quantity) || card.quantity <= 0)) {
    throw Object.assign(new Error('Save a nonempty deck with positive card quantities first'), { status: 400 });
  }
  const requested = cards.reduce((total, card) => total + card.quantity, 0);
  if (!Number.isSafeInteger(requested) || requested > 2147483647) {
    throw Object.assign(new Error('Deck quantity is too large'), { status: 400 });
  }
  const duplicate = await db.get(`SELECT id FROM locations WHERE name = ? AND user_id = ? AND inventory_type = ?`,
    [containerName, userId, deck.inventory_type]);
  if (duplicate) throw Object.assign(new Error('A container with this name already exists in this inventory'), { status: 400 });
  // Include this deck's reservations, including legacy and archived allocations.
  const reservations = await checkedOutSources(userId);
  const allocated = new Set(reservations.map(source => source.entry_id));
  const candidates = await db.all(`
    SELECT c.*, c.id AS entry_id, l.locked AS location_locked, cp.locked AS compartment_locked
    FROM collection c JOIN card_cache cc ON cc.id = c.card_id AND cc.game = 'mtg'
    LEFT JOIN locations l ON l.id = c.location_id AND l.user_id = c.user_id
    LEFT JOIN compartments cp ON cp.id = c.compartment_id AND cp.location_id = l.id
    WHERE c.user_id = ? AND c.game = 'mtg' AND c.list_type = ?
      AND c.quantity > 0 AND COALESCE(c.missing, 0) = 0
      AND (c.location_id IS NULL OR (l.id IS NOT NULL AND l.inventory_type = ?))
      AND (c.compartment_id IS NULL OR cp.id IS NOT NULL)
    ORDER BY c.location_id, c.compartment_id, c.position, c.id
  `, [userId, deck.inventory_type, deck.inventory_type]);
  // Exclude whole reserved stacks; their exact return placements stay intact.
  const entries = candidates.filter(entry => !entry.location_locked && !entry.compartment_locked
    && !allocated.has(entry.id) && !(entry.quantity > 1 && entry.cert_number));
  const plans = planCardSources(entries, cards, deck.game);
  const items = cards.map((card, index) => {
    const moved = [...plans[index].values()].reduce((sum, quantity) => sum + quantity, 0);
    return { card_id: card.card_id, name: card.name, requested: card.quantity, moved, missing: card.quantity - moved };
  });
  const missing = items.filter(item => item.missing > 0);
  if (checkout && missing.length) {
    throw Object.assign(new Error('Not enough eligible cards available to move this deck into a new container. Check selected sources, locked storage, missing copies and other deck reservations.'),
      { status: 400, details: missing.map(card => `Missing ${card.missing}x ${card.name}`) });
  }
  const moves = entries.map(entry => ({ ...entry,
    available: plans.reduce((sum, plan) => sum + (plan.get(entry.entry_id) || 0), 0) })).filter(entry => entry.available);
  const count = items.reduce((total, item) => total + item.moved, 0);
  assertMoveCount(count);
  await freezeSources(reservations);
  const location = await db.run(`
    INSERT INTO locations (name, type, sort_order, rule_type, game, inventory_type, user_id)
    VALUES (?, 'Deck Box', 'custom', 'any', 'mtg', ?, ?)
  `, [containerName, deck.inventory_type, userId]);
  const compartment = await db.run(`INSERT INTO compartments (location_id, idx, capacity) VALUES (?, 1, ?)`,
    [location.lastID, Math.max(defaultCompartmentPlan('Deck Box').capacity, requested)]);
  const movedRows = await moveContainerCopies(userId, location.lastID, compartment.lastID, moves, count);
  if (checkout) {
    // Reserve the exact moved copies, not a fresh plan that could pick leftover stacks.
    const offsets = new Map();
    for (let index = 0; index < cards.length; index++) {
      const card = cards[index];
      let sourceEntryId = null;
      for (const [entryId, quantity] of plans[index]) {
        const ids = movedRows.get(entryId);
        const offset = offsets.get(entryId) || 0;
        for (let copy = offset; copy < offset + quantity; copy++) {
          sourceEntryId ??= ids[copy];
          await db.run(`INSERT INTO deck_card_allocations (deck_id, card_id, entry_id, quantity) VALUES (?, ?, ?, 1)`,
            [deck.id, card.card_id, ids[copy]]);
        }
        offsets.set(entryId, offset + quantity);
      }
      if (card.source_entry_id != null) {
        await db.run('UPDATE deck_cards SET source_entry_id = ? WHERE deck_id = ? AND card_id = ?',
          [sourceEntryId, deck.id, card.card_id]);
      }
    }
    await db.run('UPDATE decks SET container_id = ? WHERE id = ?', [location.lastID, deck.id]);
  }
  return { id: location.lastID, name: containerName, inventory_type: deck.inventory_type,
    requested, count, missing: requested - count, items };
}

// File existing copies from a saved deck without creating ownership or changing checkout.
router.post('/:id/container', async (req, res) => {
  const deckId = Number(req.params.id);
  const name = req.body?.name;
  if (!Number.isSafeInteger(deckId) || deckId < 1) {
    return res.status(400).json({ error: 'Deck ID must be a positive integer' });
  }
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) {
    return res.status(400).json({ error: 'Container name must be between 1 and 120 characters' });
  }
  const containerName = name.trim();
  try {
    const result = await db.withTransaction(async () => {
      const deck = await db.get(`SELECT * FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [deckId, req.user.id]);
      if (!deck) throw Object.assign(new Error('Deck not found'), { status: 404 });
      if (!['collection', 'graveyard'].includes(deck.inventory_type)) {
        throw Object.assign(new Error('Only Physical and Graveyard decks can create containers'), { status: 400 });
      }
      return createDeckContainer(deck, req.user.id, containerName);
    });
    res.status(201).json(result);
  } catch (error) {
    if (!error.status) console.error(error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to create container from deck' });
  }
});

// Save a container as a deck definition, without moving or reserving copies.
router.post('/from-container', async (req, res) => {
  const { location_id, name, format = 'Casual' } = req.body || {};
  if (!Number.isSafeInteger(location_id) || location_id < 1) {
    return res.status(400).json({ error: 'Container ID must be a positive integer' });
  }
  if (typeof name !== 'string' || !name.trim() || name.length > 120) {
    return res.status(400).json({ error: 'Deck name must be non-empty text of at most 120 characters' });
  }
  if (typeof format !== 'string' || !Object.hasOwn(FORMATS, format)) {
    return res.status(400).json({ error: 'Choose a supported Magic format' });
  }

  try {
    const id = await db.withTransaction(async () => {
      const location = await db.get("SELECT id, inventory_type FROM locations WHERE id = ? AND user_id = ? AND inventory_type IN ('collection', 'graveyard')", [location_id, req.user.id]);
      if (!location) throw Object.assign(new Error('Container not found'), { status: 404 });
      // Missing and checked-out copies still belong to the definition; checkout handles availability.
      const cards = await db.all(`
        SELECT c.card_id, SUM(c.quantity) AS quantity
        FROM collection c JOIN card_cache cc ON cc.id = c.card_id AND cc.game = 'mtg'
        WHERE c.location_id = ? AND c.user_id = ? AND c.game = 'mtg'
          AND c.list_type = ? AND c.quantity > 0
        GROUP BY c.card_id
      `, [location_id, req.user.id, location.inventory_type]);
      if (!cards.length) throw Object.assign(new Error('Container has no Magic cards'), { status: 400 });
      if (cards.some(card => !validDeckQuantity(card.quantity))) {
        throw Object.assign(new Error('Invalid deck card quantity'), { status: 400 });
      }
      const deck = await db.run(`
        INSERT INTO decks (user_id, name, description, game, format, inventory_type, target_size)
        VALUES (?, ?, '', 'mtg', ?, ?, ?)
      `, [req.user.id, name.trim(), format, location.inventory_type, cards.reduce((total, card) => total + card.quantity, 0)]);
      for (const card of cards) {
        await db.run('INSERT INTO deck_cards (deck_id, card_id, quantity) VALUES (?, ?, ?)', [deck.lastID, card.card_id, card.quantity]);
      }
      return deck.lastID;
    });
    res.status(201).json({ id });
  } catch (error) {
    if (!error.status) console.error(error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to create deck from container' });
  }
});

// Get Deck Details (with Cards)
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const deck = await db.get(`SELECT d.*, container.name AS container_name FROM decks d
      LEFT JOIN locations container ON container.id = d.container_id AND container.user_id = d.user_id
      WHERE d.id = ? AND d.user_id = ? AND d.game = 'mtg'`, [id, req.user.id]);
    if (!deck) {
      return res.status(404).json({ error: 'Deck not found' });
    }
    const inventoryType = deck.inventory_type || 'collection';

    const cardsQuery = `
      SELECT
        dc.quantity, dc.checked_out, dc.source_entry_id,
        cc.id,
        cc.name, cc.printed_name,
        cc.supertype,
        cc.subtypes,
        cc.types,
        cc.rarity,
        cc.set_id,
        cc.cmc,
        cc.set_name,
        cc.number,
        cc.image_url,
        cc.image_url_back, cc.name_back,
        cc.price_trend,
        (SELECT COALESCE(SUM(quantity), 0) FROM collection WHERE (card_id = cc.id OR reverse_card_id = cc.id)
          AND user_id = ? AND list_type = ? AND game = cc.game AND quantity > 0
          AND (list_type <> 'collection' OR COALESCE(missing, 0) = 0)) AS owned_qty,
        0 AS locked_qty, NULL AS locked_decks
      FROM deck_cards dc
      JOIN card_cache cc ON dc.card_id = cc.id
      WHERE dc.deck_id = ?
    `;
    const cards = await db.all(cardsQuery, [req.user.id, inventoryType, id]);
    if (inventoryType === 'collection') {
      const reservations = await checkedOutSources(req.user.id);
      const entries = await db.all(`SELECT id, card_id, reverse_card_id FROM collection WHERE user_id = ?
        AND game = 'mtg' AND list_type = 'collection' AND quantity > 0 AND COALESCE(missing, 0) = 0`, [req.user.id]);
      const deckNames = new Map((await db.all('SELECT id, name FROM decks WHERE user_id = ?', [req.user.id])).map(row => [row.id, row.name]));
      for (const card of cards) {
        const matching = new Set(entries.filter(entry => entry.card_id === card.id || entry.reverse_card_id === card.id).map(entry => entry.id));
        const locked = reservations.filter(source => source.deck_id !== Number(id) && matching.has(source.entry_id));
        card.locked_qty = locked.reduce((sum, source) => sum + source.quantity, 0);
        card.locked_decks = [...new Set(locked.map(source => deckNames.get(source.deck_id)))].join(', ') || null;
      }
    }
    const formatted = cards.map(parseCardRow);

    res.json({
      ...deck,
      cards: formatted
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to retrieve deck details' });
  }
});

// A source is the lead copy's current location/compartment, never a move operation.
router.get('/:id/cards/:cardId/sources', async (req, res) => {
  try {
    const deck = await db.get(`SELECT id, inventory_type FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [req.params.id, req.user.id]);
    if (!deck) return res.status(404).json({ error: 'Deck not found' });
    if (deck.inventory_type !== 'collection') return res.status(400).json({ error: 'Only Physical decks have physical card sources' });
    const card = await db.get(`SELECT id FROM card_cache WHERE id = ? AND game = 'mtg'`, [req.params.cardId]);
    if (!card) return res.status(404).json({ error: 'Card not found' });
    const saved = await db.get(`SELECT source_entry_id FROM deck_cards WHERE deck_id = ? AND card_id = ?`, [deck.id, card.id]);
    res.json({ source_entry_id: saved?.source_entry_id ?? null, sources: await deckCardSources(req.user.id, deck.id, card.id, saved?.source_entry_id) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to retrieve card sources' });
  }
});

router.get('/:id/locations', async (req, res) => {
  try {
    const deck = await db.get(`SELECT id, game, inventory_type, checked_out FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [req.params.id, req.user.id]);
    if (!deck) return res.status(404).json({ error: 'Deck not found' });
    if (deck.inventory_type !== 'collection') return res.status(400).json({ error: 'Only Physical decks have physical card locations' });
    res.json(await deckLocations(deck, req.user.id));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to retrieve card locations' });
  }
});

// Update Deck Metadata
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const { name, description, format, category, accent_color, target_size, inventory_type } = req.body;

  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'Deck name is required' });
  }
  const targetSize = target_size === undefined ? null : parseInt(target_size, 10);
  if (target_size !== undefined && (!Number.isInteger(targetSize) || targetSize < 1 || targetSize > 300)) {
    return res.status(400).json({ error: 'target_size must be between 1 and 300' });
  }

  try {
    await db.withTransaction(async () => {
      const deck = await db.get(`SELECT inventory_type, checked_out FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [id, req.user.id]);
      if (!deck) throw Object.assign(new Error('Deck not found or unauthorized'), { status: 404 });
      const inventoryType = inventory_type === undefined ? deck.inventory_type : inventory_type;
      if (!['collection', 'arena', 'graveyard'].includes(inventoryType)) {
        throw Object.assign(new Error('Invalid deck inventory type'), { status: 400 });
      }
      if (inventoryType !== deck.inventory_type) {
        if (deck.checked_out) throw Object.assign(new Error('Return this deck before changing its inventory type'), { status: 400 });
        if (inventoryType === 'graveyard') {
          await db.run('UPDATE deck_cards SET source_entry_id = NULL WHERE deck_id = ?', [id]);
          await db.run('DELETE FROM deck_card_allocations WHERE deck_id = ?', [id]);
        } else {
          const selected = await db.get(`SELECT 1 FROM deck_cards WHERE deck_id = ? AND source_entry_id IS NOT NULL LIMIT 1`, [id]);
          if (selected) throw Object.assign(new Error('Clear physical card sources before changing inventory type'), { status: 400 });
          const unavailable = await db.get(
            `SELECT cc.name
             FROM deck_cards dc
             JOIN card_cache cc ON cc.id = dc.card_id
             LEFT JOIN collection c ON (c.card_id = dc.card_id OR c.reverse_card_id = dc.card_id) AND c.user_id = ? AND c.list_type = ?
             WHERE dc.deck_id = ?
             GROUP BY dc.card_id
             HAVING COALESCE(SUM(c.quantity), 0) < dc.quantity
             LIMIT 1`,
            [req.user.id, inventoryType, id]
          );
          if (unavailable) throw Object.assign(new Error(`${unavailable.name} is not available in ${inventoryType === 'arena' ? 'Arena' : 'Physical'} inventory`), { status: 400 });
        }
      }

      await db.run(
        `UPDATE decks
         SET name = ?, description = COALESCE(?, description), format = COALESCE(?, format), category = COALESCE(?, category),
             accent_color = COALESCE(?, accent_color), target_size = COALESCE(?, target_size), inventory_type = ?,
             container_id = CASE WHEN inventory_type = ? THEN container_id ELSE NULL END,
             commander_card_id = CASE WHEN ? THEN NULL ELSE commander_card_id END
         WHERE id = ? AND user_id = ?`,
        [String(name).trim(), description, format, category, accent_color, targetSize, inventoryType, inventoryType,
          format != null && !isCommanderFormat(format), id, req.user.id]
      );
    });
    res.json({ message: 'Deck updated successfully' });
  } catch (error) {
    if (!error.status) console.error(error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to update deck' });
  }
});

// Replace the editor draft as one unit; failed validation rolls every change back.
async function saveDeckEditor(req, res) {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'A complete deck editor draft is required' });
  }
  const { name, description, notes, format, category, accent_color, target_size, inventory_type, cards, commander_card_id } = body;
  if (typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Deck name is required' });
  }
  if ([description, format, category, accent_color].some(value => typeof value !== 'string')) {
    return res.status(400).json({ error: 'Deck description, format, category and accent_color must be strings' });
  }
  if (notes !== undefined && typeof notes !== 'string') {
    return res.status(400).json({ error: 'Deck notes must be a string' });
  }
  if (!Number.isSafeInteger(target_size) || target_size < 1 || (!req.restoringRevision && target_size > 300)) {
    return res.status(400).json({ error: 'target_size must be between 1 and 300' });
  }
  if (!['collection', 'arena', 'graveyard'].includes(inventory_type)) {
    return res.status(400).json({ error: 'Invalid deck inventory type' });
  }
  if (!Array.isArray(cards)) {
    return res.status(400).json({ error: 'cards must be an array' });
  }
  const cardIds = new Set();
  for (const card of cards) {
    if (!card || typeof card.card_id !== 'string' || !card.card_id.trim()
        || !validDeckQuantity(card.quantity) || typeof card.pulled !== 'boolean') {
      return res.status(400).json({ error: 'Each card requires a card_id, positive integer quantity and boolean pulled flag' });
    }
    if (cardIds.has(card.card_id)) return res.status(400).json({ error: 'Duplicate card_id in deck draft' });
    if (card.source_entry_id != null && (!Number.isSafeInteger(card.source_entry_id) || card.source_entry_id === 0)) {
      return res.status(400).json({ error: 'source_entry_id must be a non-zero integer or null' });
    }
    if (inventory_type === 'arena' && card.source_entry_id != null) {
      return res.status(400).json({ error: 'Arena decks cannot select physical sources' });
    }
    cardIds.add(card.card_id);
  }
  if (commander_card_id !== null && (typeof commander_card_id !== 'string' || !commander_card_id.trim())) {
    return res.status(400).json({ error: 'commander_card_id must be a non-empty string or null' });
  }
  if (commander_card_id !== null) {
    if (!isCommanderFormat(format)) {
      return res.status(400).json({ error: 'Only Commander / EDH or Brawl decks can designate a commander' });
    }
    if (!cardIds.has(commander_card_id)) {
      return res.status(400).json({ error: 'Commander must be a card in this deck' });
    }
  }

  const { id } = req.params;
  try {
    await db.withTransaction(async () => {
      const deck = await db.get(`SELECT * FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [id, req.user.id]);
      if (!deck) throw Object.assign(new Error('Deck not found or unauthorized'), { status: 404 });
      if (req.restoringRevision && deck.checked_out) {
        throw Object.assign(new Error('Return this deck before restoring a revision'), { status: 400 });
      }
      const archiving = inventory_type === 'graveyard' && deck.inventory_type !== 'graveyard';
      if (inventory_type === 'graveyard' && !archiving && cards.some(card => card.source_entry_id != null)) {
        throw Object.assign(new Error('Graveyard decks cannot select physical sources'), { status: 400 });
      }
      const savedCards = await db.all(`SELECT card_id, quantity, source_entry_id FROM deck_cards WHERE deck_id = ? AND quantity > 0`, [id]);
      const before = composition(deck, savedCards);
      const saved = new Map(savedCards.map(card => [card.card_id, card]));
      if (deck.checked_out) {
        if (inventory_type !== deck.inventory_type) {
          throw Object.assign(new Error('Return this deck before changing its inventory type'), { status: 400 });
        }
        if (savedCards.length !== cards.length || cards.some(card => saved.get(card.card_id)?.quantity !== card.quantity
            || saved.get(card.card_id)?.source_entry_id !== (card.source_entry_id ?? null))) {
          throw Object.assign(new Error('Return this deck before changing its cards or sources'), { status: 400 });
        }
      }
      if (body.card_moves !== undefined && (inventory_type !== deck.inventory_type || req.restoringRevision)) {
        throw Object.assign(new Error('Save inventory changes separately before moving deck cards'), { status: 400 });
      }
      const cardsToSave = body.card_moves === undefined ? cards : await moveDeckCardChanges({
        userId: req.user.id, deck, beforeCards: savedCards, afterCards: cards, moves: body.card_moves,
      });
      await db.run(
        `UPDATE decks SET name = ?, description = ?, notes = COALESCE(?, notes), format = ?, category = ?, accent_color = ?,
          target_size = ?, inventory_type = ?, commander_card_id = ?,
          container_id = CASE WHEN inventory_type = ? THEN container_id ELSE NULL END WHERE id = ? AND user_id = ?`,
        [req.restoringRevision ? deck.name : name.trim(), req.restoringRevision ? deck.description : description,
          req.restoringRevision ? deck.notes : notes ?? null, format,
          req.restoringRevision ? deck.category : category, req.restoringRevision ? deck.accent_color : accent_color,
          target_size, inventory_type, commander_card_id, inventory_type, id, req.user.id]
      );
      if (deck.checked_out) {
        // Preserve the checked-out composition and its reservations, even if inventory has since changed.
        for (const card of cardsToSave) {
          await db.run(`UPDATE deck_cards SET checked_out = ? WHERE deck_id = ? AND card_id = ?`, [card.pulled ? 1 : 0, id, card.card_id]);
        }
      } else {
        if (archiving) await db.run('DELETE FROM deck_card_allocations WHERE deck_id = ?', [id]);
        await db.run(`DELETE FROM deck_cards WHERE deck_id = ?`, [id]);
        for (const card of cardsToSave) {
          // Archiving keeps the saved definition, including cards no longer owned.
          if (!archiving || saved.get(card.card_id)?.quantity !== card.quantity) {
            const mode = inventory_type !== deck.inventory_type && inventory_type !== 'graveyard' ? 'addition' : 'draft';
            const check = await validateDeckAddition({ deckId: id, userId: req.user.id, cardId: card.card_id, newQty: card.quantity, mode });
            if (!check.ok) throw Object.assign(new Error(check.error), { status: 400 });
          }
          const sourceEntryId = inventory_type === 'graveyard' ? null : card.source_entry_id ?? null;
          await validateDeckSource(req.user.id, Number(id), card.card_id, card.quantity, sourceEntryId,
            { mode: 'draft', savedSourceEntryId: saved.get(card.card_id)?.source_entry_id });
          await db.run(
            `INSERT INTO deck_cards (deck_id, card_id, quantity, checked_out, source_entry_id) VALUES (?, ?, ?, ?, ?)`,
            [id, card.card_id, card.quantity, card.pulled ? 1 : 0, sourceEntryId]
          );
        }
      }
      const updated = await db.get('SELECT * FROM decks WHERE id = ?', [id]);
      const updatedCards = await db.all('SELECT card_id, quantity, source_entry_id FROM deck_cards WHERE deck_id = ? AND quantity > 0', [id]);
      await recordRevision(id, before, composition(updated, updatedCards), req.restoringRevision ? 'restore' : 'save');
    });
    res.json({ message: 'Deck updated successfully' });
  } catch (error) {
    if (!error.status) console.error(error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to update deck' });
  }
}
router.put('/:id/editor', saveDeckEditor);

router.patch('/:id/record', async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => key !== 'result' && key !== 'delta')
      || !['win', 'loss'].includes(body.result) || ![1, -1].includes(body.delta)) {
    return res.status(400).json({ error: 'Record requires result win or loss and delta 1 or -1' });
  }

  const column = body.result === 'win' ? 'wins' : 'losses';
  try {
    const record = await db.get(
      `UPDATE decks SET ${column} = ${column} + ?
       WHERE id = ? AND user_id = ? AND game = 'mtg'
         AND ${column} + ? BETWEEN 0 AND 2147483647
       RETURNING wins, losses`,
      [body.delta, req.params.id, req.user.id, body.delta]
    );
    if (record) return res.json(record);
    const deck = await db.get(`SELECT id FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [req.params.id, req.user.id]);
    if (!deck) return res.status(404).json({ error: 'Deck not found' });
    return res.status(400).json({ error: 'Wins and losses must remain between 0 and 2147483647' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to update deck record' });
  }
});

router.patch('/:id/sleeved', async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => key !== 'sleeved')
      || !Number.isInteger(body.sleeved) || body.sleeved < 0 || body.sleeved > 3) {
    return res.status(400).json({ error: 'Sleeved must be an integer between 0 and 3' });
  }
  try {
    const deck = await db.get(
      `UPDATE decks SET sleeved = ? WHERE id = ? AND user_id = ? AND game = 'mtg' RETURNING sleeved`,
      [body.sleeved, req.params.id, req.user.id]
    );
    if (!deck) return res.status(404).json({ error: 'Deck not found' });
    res.json(deck);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to update deck sleeves' });
  }
});

router.patch('/:id/card-back', async (req, res) => {
  try {
    const owned = await db.get(`SELECT id FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [req.params.id, req.user.id]);
    if (!owned) return res.status(404).json({ error: 'Deck not found' });
    const back = await normalizeCardBack(req.body);
    const deck = await db.get(
      `UPDATE decks SET card_back_color = ?, card_back_image = ?
       WHERE id = ? AND user_id = ? AND game = 'mtg' RETURNING card_back_color, card_back_image`,
      [back.card_back_color, back.card_back_image, req.params.id, req.user.id]
    );
    if (!deck) return res.status(404).json({ error: 'Deck not found' });
    res.json(deck);
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    console.error(error);
    res.status(500).json({ error: 'Failed to update deck card back' });
  }
});

// Designate one existing card as commander; null clears the designation.
router.put('/:id/commander', async (req, res) => {
  const { id } = req.params;
  const cardId = req.body?.card_id;
  if (cardId !== null && (typeof cardId !== 'string' || !cardId.trim())) {
    return res.status(400).json({ error: 'card_id must be a non-empty string or null' });
  }

  try {
    const deck = await db.get(`SELECT format FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [id, req.user.id]);
    if (!deck) return res.status(404).json({ error: 'Deck not found or unauthorized' });
    if (!isCommanderFormat(deck.format)) {
      return res.status(400).json({ error: 'Only Commander / EDH or Brawl decks can designate a commander' });
    }
    const result = await db.run(
      `UPDATE decks SET commander_card_id = ?
       WHERE id = ? AND user_id = ? AND format = ? AND (? IS NULL OR EXISTS (
         SELECT 1 FROM deck_cards WHERE deck_id = decks.id AND card_id = ? AND quantity > 0
       ))`,
      [cardId, id, req.user.id, deck.format, cardId, cardId]
    );
    if (!result.changes) return res.status(400).json({ error: 'Commander must be a card in this deck' });
    res.json({ commander_card_id: cardId });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to update commander' });
  }
});

// Duplicate Deck
router.post('/:id/duplicate', async (req, res) => {
  const { id } = req.params;
  try {
    const deck = await db.get(
      `SELECT name, description, notes, game, format, category, accent_color, target_size, inventory_type, commander_card_id, sleeved, card_back_color, card_back_image
       FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`,
      [id, req.user.id]
    );
    if (!deck) return res.status(404).json({ error: 'Deck not found or unauthorized' });

    const duplicateId = await db.withTransaction(async () => {
      const invalid = await db.get(`SELECT 1 FROM deck_cards WHERE deck_id = ?
        AND (typeof(quantity) != 'integer' OR quantity NOT BETWEEN 0 AND ?) LIMIT 1`, [id, MAX_DECK_QUANTITY]);
      if (invalid) throw Object.assign(new Error('Invalid deck card quantity'), { status: 400 });
      const result = await db.run(
        `INSERT INTO decks (name, description, notes, game, format, category, accent_color, target_size, inventory_type, commander_card_id, sleeved, card_back_color, card_back_image, user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [`${deck.name} (Copy)`, deck.description, deck.notes ?? '', deck.game, deck.format, deck.category, deck.accent_color, deck.target_size, deck.inventory_type, deck.commander_card_id, deck.sleeved, deck.card_back_color, deck.card_back_image, req.user.id]
      );
      await db.run(
        `INSERT INTO deck_cards (deck_id, card_id, quantity, source_entry_id)
         SELECT ?, card_id, quantity, source_entry_id FROM deck_cards WHERE deck_id = ?`,
        [result.lastID, id]
      );
      return result.lastID;
    });

    res.status(201).json({ message: 'Deck duplicated successfully', id: duplicateId });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error(error);
    res.status(500).json({ error: 'Failed to duplicate deck' });
  }
});

// Delete Deck
router.delete('/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await db.run(`DELETE FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [id, req.user.id]);
    if (!result.changes) {
      return res.status(404).json({ error: 'Deck not found or unauthorized' });
    }

    res.json({ message: 'Deck deleted successfully' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to delete deck' });
  }
});

// Add/Update Card in Deck
router.post('/:id/cards', async (req, res) => {
  const { id } = req.params;
  const { card_id, quantity = 1, source_entry_id } = req.body;
  if (!validDeckQuantity(quantity, 0)) return res.status(400).json({ error: 'Invalid quantity' });
  if (source_entry_id != null && (!Number.isSafeInteger(source_entry_id) || source_entry_id === 0)) {
    return res.status(400).json({ error: 'source_entry_id must be a non-zero integer or null' });
  }

  if (!card_id) {
    return res.status(400).json({ error: 'card_id is required' });
  }
  if (typeof card_id !== 'string') {
    return res.status(400).json({ error: 'Unsupported card ID' });
  }

  try {
    // Verify deck ownership
    const deck = await db.get(`SELECT id FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [id, req.user.id]);
    if (!deck) {
      return res.status(404).json({ error: 'Deck not found or unauthorized' });
    }

    // Resolve uncached metadata through the provider that owns this card ID.
    let card = await db.get(`SELECT id, game FROM card_cache WHERE id = ?`, [card_id]);
    if (card && card.game !== 'mtg') return res.status(400).json({ error: 'Unsupported game' });
    if (!card) {
      if (!card_id.startsWith('mtg-')) return res.status(400).json({ error: 'Unsupported card ID' });
      console.log(`Card ${card_id} not in cache. Fetching...`);
      const apiCard = await cardApi.getCardById(card_id);
      if (!apiCard) {
        return res.status(404).json({ error: `Card ${card_id} not found on Scryfall.` });
      }
    }

    await db.withTransaction(async () => {
      // Validate and change composition under the same lock as checkout.
      if (source_entry_id !== undefined) {
        const currentDeck = await db.get('SELECT checked_out FROM decks WHERE id = ?', [id]);
        const current = await db.get('SELECT source_entry_id FROM deck_cards WHERE deck_id = ? AND card_id = ?', [id, card_id]);
        if (currentDeck.checked_out && (current?.source_entry_id ?? null) !== source_entry_id) {
          throw Object.assign(new Error('Return this deck before changing its sources'), { status: 400 });
        }
        await validateDeckSource(req.user.id, id, card_id, quantity, source_entry_id);
        if (current) await db.run('UPDATE deck_cards SET source_entry_id = ? WHERE deck_id = ? AND card_id = ?', [source_entry_id, id, card_id]);
      }
      const check = await validateDeckAddition({ deckId: id, userId: req.user.id, cardId: card_id, newQty: quantity, sourceEntryId: source_entry_id });
      if (!check.ok) throw Object.assign(new Error(check.error), { status: 400 });
      await db.run(`
        INSERT INTO deck_cards (deck_id, card_id, quantity, source_entry_id)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(deck_id, card_id) DO UPDATE SET quantity = excluded.quantity
      `, [id, card_id, quantity, source_entry_id ?? null]);
      if (quantity === 0) {
        await db.run(`UPDATE decks SET commander_card_id = NULL WHERE id = ? AND commander_card_id = ?`, [id, card_id]);
      }
      const cacheCard = await db.get(`SELECT price_trend FROM card_cache WHERE id = ?`, [card_id]);
      await recordPrice(card_id, cacheCard.price_trend);
    });

    res.json({ message: 'Card added/updated in deck successfully' });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error(error);
    res.status(500).json({ error: 'Failed to add card to deck' });
  }
});

// Mark an individual deck card as physically pulled.
router.put('/:id/cards/:card_id/pulled', async (req, res) => {
  const { id, card_id } = req.params;
  const { pulled } = req.body || {};
  if (typeof pulled !== 'boolean') return res.status(400).json({ error: 'pulled must be a boolean' });

  try {
    const deck = await db.get(`SELECT id FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [id, req.user.id]);
    if (!deck) return res.status(404).json({ error: 'Deck not found or unauthorized' });

    const result = await db.run(
      `UPDATE deck_cards SET checked_out = ? WHERE deck_id = ? AND card_id = ?`,
      [pulled ? 1 : 0, id, card_id]
    );
    if (result.changes === 0) return res.status(404).json({ error: 'Card not found in deck' });
    res.json({ pulled });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to update pull status' });
  }
});

// Remove Card from Deck
router.delete('/:id/cards/:card_id', async (req, res) => {
  const { id, card_id } = req.params;
  try {
    await db.withTransaction(async () => {
      const deck = await db.get(`SELECT id, checked_out FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [id, req.user.id]);
      if (!deck) throw Object.assign(new Error('Deck not found or unauthorized'), { status: 404 });
      if (deck.checked_out) throw Object.assign(new Error('Return this deck before changing its cards'), { status: 400 });
      await db.run(`DELETE FROM deck_cards WHERE deck_id = ? AND card_id = ?`, [id, card_id]);
      await db.run(`UPDATE decks SET commander_card_id = NULL WHERE id = ? AND commander_card_id = ?`, [id, card_id]);
    });
    res.json({ message: 'Card removed from deck successfully' });
  } catch (error) {
    if (!error.status) console.error(error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to remove card from deck' });
  }
});

// Checkout Deck (mark as in play)
router.put('/:id/checkout', async (req, res) => {
  const { id } = req.params;
  const name = req.body?.container_name;
  const createContainer = name !== undefined;
  if (createContainer && (typeof name !== 'string' || !name.trim() || name.trim().length > 120)) {
    return res.status(400).json({ error: 'Container name must be between 1 and 120 characters' });
  }
  try {
    const container = await db.withTransaction(async () => {
      const deck = await db.get(`SELECT id, game, inventory_type, checked_out, container_id FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [id, req.user.id]);
      if (!deck) throw Object.assign(new Error('Deck not found or unauthorized'), { status: 404 });
      if (deck.inventory_type !== 'collection') throw Object.assign(new Error('Only Physical decks can be checked out'), { status: 400 });
      if (createContainer && deck.container_id != null) {
        throw Object.assign(new Error('This deck already has a linked container'), { status: 409 });
      }
      if (deck.checked_out) {
        if (createContainer) throw Object.assign(new Error('Return this deck before creating a checkout container'), { status: 409 });
        return;
      }
      const created = createContainer ? await createDeckContainer(deck, req.user.id, name.trim(), true) : null;
      if (!created) await reserveDeckSources(deck, req.user.id);
      await db.run(`UPDATE decks SET checked_out = 1, checked_out_at = CURRENT_TIMESTAMP WHERE id = ?`, [id]);
      return created;
    });
    res.json({ message: 'Deck checked out successfully', ...(container ? { container_id: container.id, container_name: container.name } : {}) });
  } catch (error) {
    if (!error.status) console.error(error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to checkout deck', ...(error.details ? { details: error.details } : {}) });
  }
});

// Return Deck (mark as returned to storage)
router.put('/:id/return', async (req, res) => {
  const { id } = req.params;
  try {
    const deck = await db.get(`SELECT id FROM decks WHERE id = ? AND user_id = ? AND game = 'mtg'`, [id, req.user.id]);
    if (!deck) {
      return res.status(404).json({ error: 'Deck not found or unauthorized' });
    }
    await db.withTransaction(async () => {
      await db.run(`UPDATE decks SET checked_out = 0, checked_out_at = NULL WHERE id = ?`, [id]);
      await db.run(`DELETE FROM deck_card_allocations WHERE deck_id = ?`, [id]);
    });
    res.json({ message: 'Deck returned to storage successfully' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to return deck' });
  }
});

module.exports = router;
