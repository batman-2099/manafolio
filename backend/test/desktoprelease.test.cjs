const assert = require('node:assert/strict');
const { aliases, promote } = require('../scripts/promote-docker.cjs');

const stable = tag_name => ({ tag_name, draft: false, prerelease: false });
const current = stable('v2.4.2');
const old = stable('v2.4.1');
const nextMinor = stable('v2.5.0');
const prerelease = { ...stable('v2.4.9'), prerelease: true };
const draft = { ...stable('v2.4.8'), draft: true };
const rc = stable('v2.4.10-rc.1');
const releases = [old, prerelease, draft, rc, current];
assert.deepEqual(aliases(current.tag_name, current, releases), ['latest', '2.4']);
assert.deepEqual(aliases(old.tag_name, current, releases), [], 'old patches cannot roll back either alias');
assert.deepEqual(aliases(current.tag_name, nextMinor, [...releases, nextMinor]), ['2.4'], 'older minor lines still get their newest stable patch');
for (const release of [prerelease, draft, rc]) {
  assert.deepEqual(aliases(release.tag_name, release, releases), [], 'prereleases and drafts never promote');
}
assert.deepEqual(aliases('v2.4.3', stable('v2.4.3'), releases), [], 'unpublished tags never promote');
assert.deepEqual(aliases(current.tag_name, { ...current, prerelease: true }, releases), ['2.4']);
assert.deepEqual(aliases(current.tag_name, { ...current, draft: true }, releases), ['2.4']);
assert.deepEqual(aliases('v2.4.9', stable('v2.4.10'), [stable('v2.4.9'), stable('v2.4.10')]), [], 'patches compare numerically');

function promotion(tag, latest, pages) {
  const published = [];
  const eligible = promote({ tag, repository: 'Owner/Manafolio' }, (command, args) => {
    if (command === 'gh') {
      assert.equal(args[0], 'api');
      const endpoint = args.find(arg => arg.startsWith('repos/'))?.split('?')[0];
      if (endpoint === 'repos/Owner/Manafolio/releases/latest') return JSON.stringify(latest);
      assert.equal(endpoint, 'repos/Owner/Manafolio/releases');
      assert.ok(args.includes('--paginate') && args.includes('--slurp'), 'check every release page');
      return JSON.stringify(pages);
    }
    assert.equal(command, 'docker');
    assert.equal(args.slice(0, 3).join(' '), 'buildx imagetools create');
    assert.equal(args.at(-1), `ghcr.io/owner/manafolio:${tag.slice(1)}`, 'promote only the verified image');
    const targets = args.filter((_, i) => ['-t', '--tag'].includes(args[i - 1]));
    assert.ok(targets.length, 'never publish without an eligible alias');
    published.push(...targets);
  });
  return { eligible, published: published.sort() };
}
const promoted = promotion(current.tag_name, current, [[old], [current]]);
assert.deepEqual(promoted.eligible, ['latest', '2.4']);
assert.deepEqual(promoted.published, ['ghcr.io/owner/manafolio:2.4', 'ghcr.io/owner/manafolio:latest']);
const stale = promotion(old.tag_name, current, [[old], [current]]);
assert.deepEqual(stale.eligible, []);
assert.deepEqual(stale.published, [], 'a stale queued run must recheck both aliases');
const minor = promotion(current.tag_name, nextMinor, [[nextMinor], releases]);
assert.deepEqual(minor.eligible, ['2.4']);
assert.deepEqual(minor.published, ['ghcr.io/owner/manafolio:2.4']);
assert.deepEqual(promote({ tag: rc.tag_name }, () => assert.fail('release candidates must not run commands')), []);
assert.throws(() => promote({ tag: current.tag_name, repository: 'Owner/Manafolio' }, command => {
  assert.equal(command, 'gh', 'API errors must not publish aliases');
  throw new Error('API unavailable');
}), /API unavailable/);
console.log('Release policy preserves latest and minor aliases across stale runs, pagination, drafts, and prereleases.');
