const crypto = require('crypto');
const db = require('../db');
const themes = require('../../../shared/themes.json');

function verifyPassword(password, storedHash) {
  if (!storedHash) return false;
  const parts = storedHash.split(':');

  let iterations, salt, hash;
  if (parts.length === 3) {
    [iterations, salt, hash] = parts;
    iterations = parseInt(iterations, 10);
  } else if (parts.length === 2) {
    // Legacy hashes created before the iteration count was stored per-hash.
    iterations = 10000;
    [salt, hash] = parts;
  } else {
    return false;
  }

  const storedBuf = Buffer.from(hash, 'hex');
  const verifyBuf = crypto.pbkdf2Sync(password, salt, iterations, 64, 'sha512');
  if (storedBuf.length !== verifyBuf.length) return false;
  return crypto.timingSafeEqual(storedBuf, verifyBuf);
}

// Local accounts only. Callers decide who may create one and which role to grant.
async function createLocalUser({ username, password }, role) {
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
    return { error: 'Username and password are required' };
  }
  const cleanUsername = username.trim().toLowerCase();
  if (cleanUsername.length < 3) return { error: 'Username must be at least 3 characters' };
  if (password.length < 8) return { error: 'Password must be at least 8 characters' };

  const result = await db.run(`
    INSERT INTO users (username, password_hash, role, share_token, share_enabled)
    VALUES (?, ?, ?, ?, 0) ON CONFLICT(username) DO NOTHING
  `, [cleanUsername, db.hashPassword(password), role, crypto.randomBytes(16).toString('hex')]);
  if (!result.changes) return { error: 'Username is already taken' };
  return { id: result.lastID, username: cleanUsername };
}

async function generateSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 7); // 7 days expiration
  const expiresAtStr = expiresAt.toISOString().slice(0, 19).replace('T', ' '); // YYYY-MM-DD HH:MM:SS
  await db.run(`
    INSERT INTO sessions (token, user_id, expires_at)
    VALUES (?, ?, ?)
  `, [token, userId, expiresAtStr]);
  return token;
}

function sanitizeUser(user) {
  return {
    username: user.username,
    role: user.role,
    theme: themes.includes(user.theme) ? user.theme : 'dark',
    share_token: user.share_token,
    share_enabled: user.share_enabled,
    share_locations: user.share_locations,
    psa_api_token: user.psa_api_token || '',
    api_key: user.api_key || ''
  };
}

module.exports = { verifyPassword, createLocalUser, generateSession, sanitizeUser };
