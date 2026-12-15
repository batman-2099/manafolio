import assert from 'node:assert';

import { isGameEnabled, gameLabel } from './games.js';

assert.ok(isGameEnabled('mtg'));
assert.ok(!isGameEnabled('unknown'));
assert.strictEqual(gameLabel('unknown'), 'unknown');
assert.notStrictEqual(gameLabel(undefined), gameLabel('mtg'));
assert.strictEqual(gameLabel('mtg', true), 'MTG');

console.log('Magic-only game configuration self-check passed');
