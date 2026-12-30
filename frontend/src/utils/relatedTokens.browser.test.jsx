import { act } from 'react';
import { createRoot } from 'react-dom/client';
import RelatedTokens from '../components/RelatedTokens';
import en from '../locales/en.json';

// Run on an isolated Vite page; no real inventory or provider requests.
export async function runRelatedTokenRegressions() {
  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  const originalFetch = window.fetch;
  const originalAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const id = 'mtg-11111111-1111-1111-1111-111111111111';
  const matched = 'mtg-22222222-2222-2222-2222-222222222222';
  const printing = { id: matched, name: 'Sample Goblin', game: 'mtg', subtypes: ['Token'], set_id: 'ttst', set_name: 'Sample token set', number: '2', language: 'English' };
  const reverse = { ...printing, id, name: 'Sample Soldier', number: '1', set_id: 'other' };
  let metadataFailure = false;
  let owned = true;
  let release;
  const writes = [];
  const response = (body, ok = true) => ({ ok, json: async () => body });
  window.fetch = async (url, options = {}) => {
    if (url.startsWith('/api/sets?')) return response([]);
    if (url === '/api/cards/related-tokens') {
      const entries = [
        { entry_id: 42, card_id: matched, front_card_id: 'soldier', reverse_card_id: matched, other_face_name: 'Sample Soldier', quantity: 3, location_name: 'Sample box', position: 7000, set_id: 'ttst', number: '2', image_url: '/logo.svg?matched' },
        { entry_id: 43, card_id: 'alternate', front_card_id: 'alternate', reverse_card_id: 'other-soldier', other_face_name: 'Sample Soldier', quantity: 1, location_name: 'Sample box', position: 8000, set_id: 'alt', number: '01a', image_url: '/logo.svg?alternate' },
      ];
      return response({ tokens: [
        { id, matched_card_id: matched, name: 'Sample Goblin', image_url: '/logo.svg?reference', power: '1', toughness: '2', oracle_text: 'Haste', owned, owned_qty: 4, source_entry_id: 42, owned_entries: entries, locations: entries, source_cards: [{ name: 'Sample creator' }] },
        { id: 'soldier', name: 'Sample Soldier', owned: false, locations: [], source_cards: [{ name: 'Sample angel' }] },
      ] });
    }
    if (url.startsWith('/api/locations?')) return response([{ id: 9, name: 'Sample box' }, { id: 11, name: 'Locked', locked: 1 }]);
    if (url === `/api/cards/${matched}/printing?lang=en&game=mtg`) return metadataFailure ? response({ error: 'Sample metadata unavailable' }, false) : response(printing);
    if (url.startsWith('/api/search?')) {
      const set = new URL(url, location.origin).searchParams.get('set');
      return response([printing, reverse].filter(card => !set || card.set_id === set));
    }
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      writes.push(body);
      if (url === '/api/collection') return new Promise(resolve => { release = () => { owned = true; resolve(response({ placement: { label: 'Sample box' } })); }; });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const select = async (node, value) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(node, value);
    node.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const render = async props => act(async () => root.render(<RelatedTokens cardIds={[id]} {...props} />));
  const open = async () => act(async () => host.querySelector('button[aria-haspopup="dialog"]').click());
  const prompt = () => [...host.querySelectorAll('dialog')].find(dialog => dialog.querySelector('h2')?.textContent === en['token.promptTitle']);
  const click = async (text, scope = host, closesPrompt = false) => {
    const target = [...scope.querySelectorAll('button')].find(button => button.textContent.trim() === text);
    assert(target && !target.disabled, `enabled button: ${text}`);
    const popped = closesPrompt ? new Promise(resolve => window.addEventListener('popstate', resolve, { once: true })) : null;
    await act(async () => target.click());
    if (popped) {
      await popped;
      await act(async () => {});
    }
  };
  try {
    await render({});
    await click(en['relatedTokens.missingFilter']);
    assert(host.textContent.includes('Sample Soldier') && !host.textContent.includes('Sample Goblin'), 'missing filter excludes owned references');
    await click(en['relatedTokens.ownedFilter']);
    assert(!host.textContent.includes('Sample Soldier') && host.textContent.includes('1/2') && host.textContent.includes(en['relatedTokens.nameOnly']), 'owned filter preserves name-only status and stats');
    await click(en['completion.all']);
    assert(host.querySelectorAll('[aria-haspopup="dialog"]').length === 2, 'all restores both references');
    await render({ currentDeck: { id: 10, container_id: 11 } });
    await open();
    assert(!host.querySelector('dialog select').value, 'locked containers are not preselected');
    await act(async () => host.querySelector('dialog button').click());
    await render({ currentDeck: { id: 7, container_id: 9 } });
    await open();
    const destinations = [...host.querySelectorAll('dialog select')];
    const faces = [...host.querySelectorAll('dialog fieldset label')].map(label => label.textContent);
    assert(faces[0].includes(`${en['relatedTokens.alsoNeeded']} (${en['relatedTokens.exact']})`)
      && faces[1].includes(`${en['relatedTokens.alsoNeeded']} (${en['relatedTokens.nameOnly']})`), 'other faces distinguish exact front and name-only reverse matches');
    assert(destinations.length === 1 && destinations[0].value === '9' && !writes.length, 'the linked container is the only destination and opening does not save');
    await select(destinations[0], '');
    assert(!destinations[0].value, 'container default can be cleared');
    await act(async () => host.querySelector('dialog button').click());
    await render({ compact: true });
    await open();
    assert([...host.querySelectorAll('dialog select')].every(select => !select.value), 'outside the deck editor no destinations are assumed');
    assert(!host.textContent.includes(en['relatedTokens.alsoNeeded']), 'standalone previews do not imply a deck match');
    const container = host.querySelector(`select[aria-label="${en['relatedTokens.chooseContainer']}"]`);
    const sources = host.querySelectorAll('dialog input[type="radio"]');
    const sourceLabel = sources[0].labels[0].textContent;
    assert(sources[0].checked && sourceLabel.includes(en['wizard.slot'].replace('{slot}', 7)) && sourceLabel.includes('Sample Soldier'), 'source identifies the slot and paired face');
    const art = () => host.querySelector('dialog img').getAttribute('src');
    await click(en['relatedTokens.reference']);
    assert(art() === '/logo.svg?reference' && host.querySelector('dialog').textContent.includes('Haste') && container.disabled, 'comparing reference artwork and rules cannot submit another printing');
    await act(async () => sources[1].click());
    assert(art() === '/logo.svg?alternate' && host.querySelector('dialog').textContent.includes('ALT #01a'), 'source changes update the preview and printing');
    await act(async () => sources[0].click());
    assert(art() === '/logo.svg?matched' && host.textContent.includes('3×') && host.textContent.includes('Sample box'), 'matched reverse artwork shows shared quantity and location');
    metadataFailure = true;
    await select(container, '9');
    assert(container.options.length === 2 && !host.querySelector('[role="alert"]') && !prompt(), 'locked containers are excluded and selection alone does not start an addition');
    await click(en['relatedTokens.addContainer']);
    assert(writes.length === 0 && host.querySelector('[role="alert"]').textContent === 'Sample metadata unavailable', 'metadata failure prevents ownership writes and allows retry');
    metadataFailure = false;
    await click(en['relatedTokens.addContainer']);
    assert(prompt() && writes.length === 0 && container.disabled, 'container addition waits for the reverse decision before writing');
    await click(en['common.cancel'], prompt(), true);
    assert(!prompt() && writes.length === 0 && !container.disabled, 'reverse cancellation preserves the viewer without adding inventory');
    await click(en['relatedTokens.addContainer']);
    await act(async () => {
      const field = [...prompt().querySelectorAll('label')].find(label => label.textContent === en['collection.fSet']).control;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'other');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(en['shared.search'], prompt());
    const reverseSelect = prompt().querySelector('select');
    assert(reverseSelect.options.length === 2, 'a token from another set can be selected');
    await select(reverseSelect, id);
    await click(en['token.useReverse'], prompt(), true);
    await act(async () => [...host.querySelectorAll('dialog button')].find(button => button.textContent === en['relatedTokens.addContainer']).click());
    assert(writes.length === 1, 'pending duplicate adds are blocked');
    assert(writes.at(-1).location_id === 9 && writes.at(-1).list_type === 'collection', 'container addition uses selected physical destination');
    assert(writes.at(-1).card_id === matched && writes.at(-1).reverse_card_id === id, 'container addition uses real printing metadata and the chosen reverse');
    assert(host.querySelector('dialog button').disabled, 'pending save cannot dismiss viewer');
    await act(async () => release());
    assert(host.textContent.includes(en['relatedTokens.owned']), 'ownership refreshes after successful addition');
    await click(en['relatedTokens.addContainer']);
    await click(en['token.continueWithout'], prompt(), true);
    assert(writes.length === 2 && writes.at(-1).reverse_card_id === null, 'explicit continuation creates a single unpaired copy');
    await act(async () => release());
    await act(async () => host.querySelector('dialog button').click());
    await render({ inventoryType: 'graveyard' });
    assert(host.textContent.includes(en['relatedTokens.archived']) && !host.textContent.includes('Sample box'), 'archived tokens are not labeled or located as physical inventory');
    await render({ inventoryType: 'arena' });
    await open();
    assert(!host.querySelector('dialog select') && !host.textContent.includes('Sample box'), 'Arena has no destinations or physical locations');
    await act(async () => host.querySelector('dialog button').click());
    await render({ disabled: true });
    await open();
    assert(host.querySelector('dialog select').disabled, 'unsaved deck guard disables additions');
    return { passed: ['error recovery', 'container-only destination', 'metadata retry', 'reverse cancellation', 'cross-set reverse pairing', 'explicit unpaired continuation', 'pending duplicate guard', 'container destination and ownership refresh', 'Arena isolation', 'unsaved deck guard'] };
  } finally {
    await act(async () => root.unmount());
    host.remove();
    window.fetch = originalFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = originalAct;
  }
}
