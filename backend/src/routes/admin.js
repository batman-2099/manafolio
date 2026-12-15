const express = require('express');
const { createLocalUser } = require('../utils/authHelpers');
const { CARD_PRICE_SQL } = require('../utils/priceHelpers');
const path = require('path');
const db = require('../db');
const codex = require('../codexDeckClient');
const catalog = require('../catalog');
const languages = require('../utils/languages');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const { BACKUP_DIR, backupInfo, listBackups, createBackup } = require('../backup');

const router = express.Router();

router.use(authenticateToken, requireAdmin);

// Get all users with their statistics
router.get('/users', async (req, res) => {
  try {
    const users = await db.all(`
      SELECT u.id, u.username, u.role, u.share_enabled, u.created_at,
             COALESCE(s.unique_cards, 0) AS unique_cards,
             COALESCE(s.total_cards, 0) AS total_cards,
             COALESCE(s.total_value, 0) AS total_value
      FROM users u
      LEFT JOIN (
        SELECT c.user_id, COUNT(DISTINCT c.card_id) AS unique_cards,
               SUM(c.quantity) AS total_cards, SUM(c.quantity * ${CARD_PRICE_SQL}) AS total_value
        FROM collection c
        JOIN card_cache cc ON c.card_id = cc.id
        WHERE COALESCE(c.list_type, 'collection') != 'graveyard'
        GROUP BY c.user_id
      ) s ON s.user_id = u.id
      ORDER BY u.username ASC
    `);
    for (const user of users) user.total_value = Number(user.total_value.toFixed(2));
    res.json(users);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to retrieve users list' });
  }
});

// Create a new user from Admin Panel
router.post('/users', async (req, res) => {
  const { role = 'member' } = req.body || {};
  if (role !== 'member' && role !== 'admin') {
    return res.status(400).json({ error: 'Invalid role specification' });
  }

  try {
    const account = await createLocalUser(req.body || {}, role);
    if (account.error) return res.status(400).json(account);
    res.status(201).json({ message: `User "${account.username}" created successfully.` });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to create user' });
  }
});

// Update a user (Change password or Role) from Admin Panel
router.put('/users/:id', async (req, res) => {
  const { id } = req.params;
  const { password, role } = req.body;

  try {
    const targetUser = await db.get(`SELECT id, username, role FROM users WHERE id = ?`, [id]);
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (password !== undefined && (typeof password !== 'string' || password.length < 8)) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    if (role !== undefined) {
      if (role !== 'member' && role !== 'admin') {
        return res.status(400).json({ error: 'Invalid role' });
      }
      // Block admin demoting themselves
      // Number(), as SQLite coerces the id: parseInt('10e-1') is 10 but the row matched is 1.
      if (Number(id) === req.user.id && role !== 'admin') {
        return res.status(400).json({ error: 'You cannot demote yourself from Administrator role.' });
      }
    }

    const updates = {};
    if (password !== undefined) updates.password_hash = db.hashPassword(password);
    if (role !== undefined) updates.role = role;
    const fields = Object.keys(updates);
    if (fields.length) {
      const updateUser = () => db.run(`UPDATE users SET ${fields.map(key => `${key} = ?`).join(', ')} WHERE id = ?`, [...Object.values(updates), id]);
      if (password !== undefined) {
        await db.withTransaction(async () => {
          await updateUser();
          await db.run('DELETE FROM sessions WHERE user_id = ?', [id]);
        });
      } else {
        await updateUser();
      }
    }

    res.json({ message: 'User updated successfully' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to update user' });
  }
});

// Delete user from Admin Panel
router.delete('/users/:id', async (req, res) => {
  const { id } = req.params;

  if (Number(id) === req.user.id) {
    return res.status(400).json({ error: 'You cannot delete your own Administrator account.' });
  }

  try {
    const targetUser = await db.get(`SELECT id, username FROM users WHERE id = ?`, [id]);
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    await codex.disposeUser(targetUser.id);
    await db.withTransaction(async () => {
      await db.run(`DELETE FROM sessions WHERE user_id = ?`, [id]);
      await db.run(`DELETE FROM collection WHERE user_id = ?`, [id]);
      await db.run(`DELETE FROM locations WHERE user_id = ?`, [id]);
      await db.run(`DELETE FROM users WHERE id = ?`, [id]);
    });

    res.json({ message: `User "${targetUser.username}" and all their card collections/locations have been permanently deleted.` });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});



// --- Set-index build management ---

const isGame = (g) => g === 'mtg';

// List persisted builds plus any in-flight/recent build progress.
// --- Catalogs -------------------------------------------------------------
//
// A catalog is one (game, language). Building it caches every set's cards and
// then embeds their artwork; scanning searches the result. This replaced the
// per-set and whole-game ORB index endpoints, which asked the user to reason
// about scan indexes, recall depth and set scoping to get a working scanner.
// There is one thing to build now, and the list below says how complete it is.
router.get('/catalogs', async (req, res) => {
  try {
    res.json({
      catalogs: await catalog.list(),
      progress: catalog.state(),
      last: catalog.lastResult(),
    });
  } catch (e) {
    console.error('catalog list failed:', e.message);
    res.status(500).json({ error: 'Could not list catalogs' });
  }
});


router.post('/catalogs/build', (req, res) => {
  // `sets` scopes the build to the sets the user actually has in front of them,
  // which is minutes instead of hours. Omit it for the whole game. A scoped build
  // MERGES into the existing catalog (catalog.js embedPhase), so building one set
  // never discards the sets built before it.
  const { game = 'mtg', lang, skipCache, sets } = req.body || {};
  if (!isGame(game)) return res.status(400).json({ error: 'Unsupported game' });
  try {
    res.json({ progress: catalog.start(game, lang, { skipCache: !!skipCache, sets: Array.isArray(sets) ? sets : [] }) });
  } catch (e) {
    // "already running" is a conflict, not a server fault — the UI shows the
    // running build rather than an error.
    res.status(409).json({ error: e.message, progress: catalog.state() });
  }
});

// The scan engine's downloadable pieces: what is installed, what it would cost,
// and the licence the models carry. See utils/modelAssets for why the models are
// a deliberate download rather than part of the image.
router.get('/models', async (req, res) => {
  res.json(require('../utils/modelAssets').status());
});

// `what`: 'models' or a supported 'catalog:<game>'. Downloading is the
// operator's own act on their own install — which is precisely why it is a button
// they press rather than something that happens on startup.
router.post('/models/download', (req, res) => {
  const modelAssets = require('../utils/modelAssets');
  try {
    res.json({ progress: modelAssets.start(String((req.body || {}).what || 'models')) });
  } catch (e) {
    res.status(409).json({ error: e.message, progress: modelAssets.state() });
  }
});

router.post('/catalogs/stop', (req, res) => {
  res.json({ stopped: catalog.stop(), progress: catalog.state() });
});

// Progress is polled while a build runs, so it stays cheap: in-memory counters,
// no database and no filesystem.
router.get('/catalogs/progress', (req, res) => {
  res.json({ progress: catalog.state(), last: catalog.lastResult() });
});

router.get('/backups', (req, res) => {
  res.json({ dir: BACKUP_DIR, backups: listBackups() });
});

router.post('/backups', async (req, res) => {
  try {
    const meta = await createBackup();
    res.status(201).json(meta);
  } catch (error) {
    console.error('BACKUP ERROR:', error);
    res.status(500).json({ error: 'Backup failed' });
  }
});

router.get('/backups/:file/download', (req, res) => {
  const { file } = req.params;
  if (!backupInfo(file)) return res.status(404).json({ error: 'Backup not found' });
  res.download(path.join(BACKUP_DIR, file));
});

module.exports = router;
