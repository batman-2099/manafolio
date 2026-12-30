import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import en from '../locales/en.json';
import CardInspectorModal from '../components/CardInspectorModal';
import AddToDeckSelect from '../components/AddToDeckSelect';
import PackPriceSplitter from '../components/PackPriceSplitter';
import CardEntryFields from '../components/CardEntryFields';
import { useMultiSelect } from './useMultiSelect';
import { decodePrinting, encodePrinting, PRINTINGS, matchesPrinting } from './cardOptions';

// Run on an isolated Vite page, with no application mounted:
// await (await import('/src/utils/frontendMutations.browser.test.jsx')).runFrontendMutationRegressions()
// All API requests are intercepted here; no server or real collection is used.
export async function runFrontendMutationRegressions() {
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const originalFetch = window.fetch;
  const originalActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const originalConfirm = window.confirm;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const requests = [];
  const putTargets = [];
  const storedEntries = new Map();
  const changes = [];
  const toasts = [];
  const showToast = (message, kind) => toasts.push({ message, kind });
  let settleBulk;
  let selection;
  // Keep fixture JSON on the microtask queue so act drains the complete read.
  // Native Response.json() can finish its body stream after act has returned,
  // leaving a select without its fetched options when the test changes it.
  const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  window.fetch = async (url, options = {}) => {
    if (url === '/api/ai-decks/account') return response({ connected: false });
    if (url === '/api/collection/bulk') {
      requests.push(JSON.parse(options.body));
      return new Promise(resolve => {
        settleBulk = (status = 200, body = { message: 'Saved', affected: 1, rejected: 0, rejected_ids: [] }) => resolve(response(body, status));
      });
    }
    if (options.method === 'PUT' && String(url).startsWith('/api/collection/')) {
      const payload = JSON.parse(options.body);
      requests.push(payload);
      const entryId = Number(String(url).split('/').at(-1));
      putTargets.push(entryId);
      if (storedEntries.has(entryId)) Object.assign(storedEntries.get(entryId), payload);
      return response({});
    }
    if (String(url).startsWith('/api/locations?')) return response([
      { id: 7, name: 'Custom binder', type: 'binder', locked: true },
      { id: 8, name: 'Other binder', type: 'binder' },
    ]);
    if (url === '/api/decks') return response([{ id: 9, name: 'Test deck' }]);
    throw new Error(`Unexpected fixture request: ${url}`);
  };
  const changeValue = async (element, value) => {
    assert(!element.matches(':disabled'), 'test must wait for an enabled input before editing');
    if (element instanceof HTMLSelectElement) {
      assert([...element.options].some(option => option.value === value), `select must contain requested option ${value} before editing`);
    }
    await act(async () => {
      const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLSelectElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
      element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    });
    assert(element.value === value, `controlled field must retain the requested value ${value}`);
  };
  function SelectionFixture() {
    selection = useMultiSelect({
      showToast,
      onChanged: change => { changes.push(change); if (!change.partial) selection.exitSelectMode(); },
    });
    return <>
      <AddToDeckSelect disabled={selection.bulkPending} onAdd={id => selection.runBulk('add_to_deck', id)} />
      <PackPriceSplitter entryIds={[...selection.selectedIds]} pending={selection.bulkPending} runBulk={selection.runBulk} showToast={() => {}} />
    </>;
  }
  function FoilFixture() {
    const [language, setLanguage] = useState('English');
    const [printing, setPrinting] = useState('Holofoil');
    return <form>
      <CardEntryFields card={{ id: 'foil-a' }} game="mtg" printing={printing} language={language}
        quantity={1} purchasePrice={0} condition="Near Mint" onQuantity={() => {}} onPurchasePrice={() => {}}
        onCondition={() => {}} onPrinting={setPrinting} onLanguage={setLanguage} />
      <button type="submit">Submit</button>
    </form>;
  }
  try {
    await act(async () => root.render(<FoilFixture />));
    const printingSelect = host.querySelector('select[id$="-printing"]');
    assert(!printingSelect.querySelector('option[value="foil:traditional"]'), 'Traditional Foil is not offered as a Printing choice');
    assert(encodePrinting('Holofoil', 'traditional') === 'Holofoil', 'previously saved Traditional Foil displays as Foil instead of a blank selection');
    assert(!host.querySelector('select[name="foil_treatment"]'), 'no additional foil selector');
    for (const option of PRINTINGS) {
      await changeValue(printingSelect, option.value);
      const decoded = decodePrinting(option.value);
      assert(encodePrinting(decoded.printing, decoded.foil_treatment) === option.value, 'printing options round trip saved metadata');
      assert(matchesPrinting(decoded, option.value), 'specific filters match their own option');
      if (decoded.printing === 'Holofoil') assert(matchesPrinting(decoded, 'Holofoil'), 'general Foil filter includes every treatment');
    }
    await changeValue(printingSelect, 'foil:double_rainbow');
    await changeValue(host.querySelector('select[id$="-language"]'), 'German');
    assert(printingSelect.value === 'foil:double_rainbow', 'language changes preserve the selected foil type');
    await act(async () => root.render(null));
    const fieldProps = { quantity: '2', purchasePrice: '3', condition: 'Played', printing: 'Normal', language: 'English', game: 'mtg', quantityMax: 250, onQuantity: () => {}, onPurchasePrice: () => {}, onCondition: () => {}, onPrinting: () => {}, onLanguage: () => {}, onGrader: () => {}, onGrade: () => {}, onCertNumber: () => {} };
    for (const variant of ['grid', 'stacked']) {
      await act(async () => root.render(<CardEntryFields {...fieldProps} variant={variant} grader="PSA" grade="9" certNumber="123" disabled />));
      assert([...host.querySelectorAll('input, select, button')].every(control => control.disabled), `${variant} disables every entry control, including quantity steppers and grading`);
      assert(host.querySelector('input[id$="-quantity"]').max === '250', 'pending controls retain quantity limits');
    }
    for (const grader of ['Raw', 'PSA']) {
      await act(async () => root.render(<CardEntryFields {...fieldProps} grader={grader} />));
      assert(!host.querySelector('input[id$="-quantity"]').disabled && !host.querySelector('select[id$="-grader"]').disabled, 'released pending state enables editable fields');
      assert(host.querySelector('select[id$="-condition"]').disabled === (grader !== 'Raw'), 'graded condition remains locked');
      assert(host.querySelector('select[id$="-grade"]').disabled === (grader === 'Raw') && host.querySelector('input[id$="-cert-number"]').disabled === (grader === 'Raw'), 'grade and certificate retain Raw constraints');
    }
    await act(async () => { root.render(<SelectionFixture />); });
    await act(async () => { selection.arm(1); selection.setBulkMoveTarget('7'); });
    const originalSetter = selection.setSelectedIds;
    let pending;
    let duplicate;
    await act(async () => {
      pending = selection.runBulk('add_to_deck', '9');
      duplicate = selection.runBulk('add_to_deck', '9');
      selection.toggleSelect(2);
      selection.selectAt(3, [1, 2, 3], true);
      selection.arm(4);
      selection.clearSelection();
      selection.exitSelectMode();
      selection.setSelectedIds(new Set([5]));
      selection.setSelectMode(false);
      selection.setBulkMoveTarget('8');
    });
    assert(await duplicate === false && requests.length === 1, 'same-tick duplicate bulk request must be rejected');
    assert(selection.bulkPending && selection.selectMode, 'pending action owns select mode');
    assert([...selection.selectedIds].join() === '1', 'all selection-changing APIs must be frozen synchronously');
    assert(selection.bulkMoveTarget === '7', 'pending action owns move target');
    assert(selection.setSelectedIds === originalSetter, 'public setters must retain stable effect dependencies');
    assert(host.querySelector('select').disabled, 'deck picker must be disabled while pending');
    assert(host.querySelector('input').disabled, 'price splitter must be disabled while pending');
    await act(async () => { settleBulk(); await pending; });
    assert(!selection.bulkPending && !selection.selectMode && selection.selectedIds.size === 0, 'successful completion clears submitted selection and allows owner to exit');
    assert(changes.length === 1 && changes[0].ids.join() === '1', 'completion belongs to submitted IDs exactly once');

    await act(async () => { selection.arm(2); });
    await act(async () => { pending = selection.runBulk('trade'); });
    await act(async () => { settleBulk(409, { error: 'Rejected' }); await pending; });
    assert(!selection.bulkPending && selection.selectedIds.has(2) && changes.length === 1, 'failure releases guard but preserves retry selection');
    window.confirm = () => false;
    const beforeCancel = requests.length;
    await act(async () => { await selection.runBulk('delete', null, 'Delete?'); });
    assert(requests.length === beforeCancel && !selection.bulkPending, 'cancelled confirmation must not submit or acquire pending ownership');

    await changeValue(host.querySelector('input'), '12');
    await act(async () => { host.querySelector('button').click(); });
    assert(requests.at(-1).action === 'purchase_split' && requests.at(-1).value.total === 12 && selection.bulkPending, 'price splitter must use shared pending mutation boundary');
    await act(async () => { settleBulk(); });
    assert(!selection.bulkPending && changes.length === 2, 'price split completion must refresh once through shared owner');

    await act(async () => { selection.arm(2); selection.arm(3); });
    await act(async () => { pending = selection.runBulk('add_to_deck', '9'); });
    const rejection = { message: 'Deck limit reached', affected: 0, rejected: 2, rejected_ids: [2, 3] };
    await act(async () => { settleBulk(200, rejection); await pending; });
    assert(await pending === false && !selection.bulkPending && selection.selectMode && [...selection.selectedIds].join() === '2,3', 'zero additions retain the entire selection for retry');
    assert(changes.length === 2 && toasts.at(-1).kind === 'error', 'a rejected deck addition is not a successful mutation');
    await act(async () => { pending = selection.runBulk('add_to_deck', '9'); });
    await act(async () => {
      settleBulk(200, { message: 'Added one card. Deck limit reached', affected: 1, rejected: 1, rejected_ids: [3] });
      await pending;
    });
    assert(await pending === true && changes.length === 3 && changes.at(-1).partial && changes.at(-1).ids.join() === '2', 'partial success refreshes only the added entries');
    assert(selection.selectMode && [...selection.selectedIds].join() === '3', 'only the rejected entry remains selected');
    await act(async () => { pending = selection.runBulk('add_to_deck', '9'); });
    assert(requests.at(-1).entry_ids.join() === '3', 'retry cannot add the successful entry again');
    await act(async () => { settleBulk(); await pending; });
    await act(async () => { root.render(null); });

    const card = {
      entry_id: 42, card_id: 'mtg-fixture', game: 'mtg', name: 'Fixture card',
      quantity: 1, condition: 'Near Mint', printing: 'Normal', language: 'English',
      list_type: 'collection', location_id: 7, compartment_id: 70, position: 3,
      notes: '', types: [], subtypes: [],
    };
    await act(async () => { root.render(<CardInspectorModal card={card} onClose={() => {}} showToast={showToast} />); });
    const deckSelect = host.querySelector(`select[aria-label="${en['inspector.addToDeck']}"]`);
    const addToDeck = async () => act(async () => {
      deckSelect.value = '9';
      deckSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const beforeRejected = toasts.length;
    await addToDeck();
    await act(async () => { settleBulk(200, { ...rejection, rejected: 1, rejected_ids: [42] }); });
    assert([...host.querySelectorAll('[role="alert"]')].some(alert => alert.textContent === rejection.message) && toasts.length === beforeRejected, 'inspector announces zero additions as an error without a success toast');
    await addToDeck();
    await act(async () => { settleBulk(); });
    assert(toasts.at(-1).kind === 'success' && !host.textContent.includes(rejection.message), 'inspector releases the deck picker for retry and clears the error');
    const closedInspector = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
    await act(async () => { root.render(null); });
    await closedInspector;
    const inspectorCase = async (entry, edit, check) => {
      await act(async () => { root.render(<CardInspectorModal card={entry} startInEdit onClose={() => {}} showToast={() => {}} />); });
      await edit();
      const before = requests.length;
      await act(async () => { host.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
      assert(requests.length === before + 1, 'inspector must submit exactly one PUT');
      check(requests.at(-1));
      // The real modal owns a history entry; wait for its cleanup before the next case.
      const popped = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
      await act(async () => { root.render(null); });
      await popped;
    };
    await inspectorCase(card, () => changeValue(host.querySelector('#inspector-notes'), 'Keep placement'), payload => {
      assert(payload.notes === 'Keep placement', 'notes draft must be submitted');
      assert(!('reverse_card_id' in payload), 'a partial card projection must not clear an unknown reverse');
      assert(!('location_id' in payload) && !('compartment_id' in payload) && !('quantity' in payload), 'metadata-only save must not move filed/locked copy or touch unchanged quantity');
    });
    const paired = { ...card, subtypes: ['Token'], reverse_card_id: 'mtg-back', reverse_name: 'Soldier' };
    await inspectorCase(paired, () => changeValue(host.querySelector('#inspector-notes'), 'Paired'), payload => {
      assert(!('reverse_card_id' in payload), 'an unchanged pair must not be rewritten');
    });
    await inspectorCase(paired, () => changeValue(host.querySelector('select[id$="-choice"]'), ''), payload => {
      assert(payload.reverse_card_id === null, 'choosing no reverse explicitly removes the pairing');
    });
    const grader = () => host.querySelector('select[id$="-grader"]');
    const grade = () => host.querySelector('select[id$="-grade"]');
    const cert = () => host.querySelector('input[id$="-cert-number"]');
    await inspectorCase(card, async () => {
      await changeValue(grader(), 'BGS');
      await changeValue(grade(), '9.5');
      await changeValue(cert(), ' 0123 ');
    }, payload => assert(payload.grader === 'BGS' && payload.grade === 9.5 && payload.cert_number === '0123', 'inspector saves grading and trimmed certificate'));
    await inspectorCase({ ...card, grader: 'PSA', grade: 9, cert_number: '456' }, async () => {
      await changeValue(grader(), 'Raw');
      const click = async label => act(async () => [...host.querySelectorAll('button')].find(button => button.textContent.trim() === label).click());
      await click(en['common.cancel']);
      await click(en['inspector.editCard']);
      assert(grader().value === 'PSA' && grade().value === '9' && cert().value === '456', 'cancel restores the original grading draft');
      await changeValue(grader(), 'Raw');
      assert(grade().disabled && !grade().value && cert().disabled && !cert().value, 'Raw clears and disables grading details');
    }, payload => assert(payload.grader === 'Raw' && payload.grade === null && payload.cert_number === null, 'cracking a slab clears both fields'));
    for (const [value, printing, treatment] of [
      ['Normal', 'Normal', null], ['Holofoil', 'Holofoil', null],
      ['foil:etched', 'Holofoil', 'etched'], ['foil:textured', 'Holofoil', 'textured'],
      ['foil:surge', 'Holofoil', 'surge'], ['foil:galaxy', 'Holofoil', 'galaxy'],
      ['foil:halo', 'Holofoil', 'halo'], ['foil:raised', 'Holofoil', 'raised'],
      ['foil:neon_ink', 'Holofoil', 'neon_ink'], ['foil:double_rainbow', 'Holofoil', 'double_rainbow'],
    ]) {
      const entry = value === 'Holofoil' ? { ...card, printing: 'Holofoil', foil_treatment: 'surge' }
        : { ...card, printing: 'Holofoil', foil_treatment: 'traditional' };
      await inspectorCase(entry, () => changeValue(host.querySelector('select[id$="-printing"]'), value), payload => {
        assert(payload.printing === printing && payload.foil_treatment === treatment, `inspector saves the exact finish for ${value}`);
      });
    }
    for (const [treatment, value] of [['surge', 'foil:surge'], ['traditional', 'Holofoil'], [null, 'Holofoil']]) {
      const entry = { ...card, printing: 'Holofoil', foil_treatment: treatment };
      storedEntries.set(entry.entry_id, { ...entry });
      await inspectorCase(entry, async () => {
        assert(host.querySelector('select[id$="-printing"]').value === value, 'saved treatment selects its available Printing option');
        await changeValue(host.querySelector('#inspector-notes'), 'Saved foil');
      }, payload => {
        const saved = storedEntries.get(entry.entry_id);
        assert(!('printing' in payload) && !('foil_treatment' in payload) && saved.notes === 'Saved foil' && saved.foil_treatment === treatment, `metadata edits preserve ${treatment ?? 'unspecified'} foil`);
      });
    }
    await inspectorCase(card, async () => {
      await changeValue(host.querySelector('#inspector-location'), '8');
      await changeValue(host.querySelector('#inspector-location'), '7');
    }, payload => assert(!('location_id' in payload), 'numeric saved ID and string selected ID must compare equally'));
    await inspectorCase(card, () => changeValue(host.querySelector('#inspector-location'), '8'), payload => assert(payload.location_id === 8, 'intentional move must submit chosen location'));
    await inspectorCase(card, () => changeValue(host.querySelector('#inspector-location'), ''), payload => assert(payload.location_id === null, 'intentional unassign must submit null'));
    await inspectorCase({ ...card, list_type: 'wishlist' }, async () => {
      await act(async () => { host.querySelector('#markOwned').click(); });
    }, payload => assert(payload.list_type === 'collection' && payload.location_id === 7, 'explicit inventory change must preserve chosen-container resolution'));
    await inspectorCase({ ...card, list_type: 'wishlist' }, async () => {
      await changeValue(host.querySelector('#inspector-notes'), 'Keep this draft');
      await changeValue(host.querySelector('input[id$="-quantity"]'), '4');
      await changeValue(host.querySelector('select[id$="-printing"]'), 'Holofoil');
      await act(async () => { host.querySelector('#markOwned').click(); });
      assert(host.querySelector('#markOwned')?.checked, 'Mark obtained remains visible after checking');
      await act(async () => { host.querySelector('#markOwned').click(); });
      assert(!host.querySelector('#markOwned').checked && host.querySelector('#inspector-notes').value === 'Keep this draft' && host.querySelector('input[id$="-quantity"]').value === '4', 'unchecking retains unrelated draft fields');
    }, payload => assert(payload.list_type === 'wishlist' && payload.notes === 'Keep this draft' && payload.quantity === 4 && payload.printing === 'Holofoil' && !('location_id' in payload), 'reversible Mark obtained preserves draft and original inventory'));

    const second = { ...card, entry_id: 43, quantity: 2, condition: 'Lightly Played', printing: 'Holofoil', language: 'German', location_id: 8, location_name: 'Other binder', position: 5000, notes: 'Second entry' };
    const stack = { ...card, quantity: 3, stack_entries: [card, second] };
    storedEntries.set(card.entry_id, { ...card });
    storedEntries.set(second.entry_id, { ...second });
    const trigger = document.createElement('button');
    host.before(trigger);
    try {
      for (const startInEdit of [false, true]) {
        let closed = 0;
        trigger.focus();
        const before = requests.length;
        await act(async () => { root.render(<CardInspectorModal card={stack} startInEdit={startInEdit} onClose={() => { closed++; }} />); });
        assert(!host.querySelector('form') && !host.querySelector('input'), 'aggregate must not expose entry controls before explicit selection, including startInEdit');
        const buttons = host.querySelectorAll('button');
        assert(buttons.length === 3, 'aggregate must offer its two original entries and cancel only');
        await act(async () => {
          if (startInEdit) host.querySelector('dialog').dispatchEvent(new Event('cancel', { cancelable: true }));
          else buttons[2].click();
        });
        assert(closed === 1 && requests.length === before, 'cancel and Escape must close the picker without mutation');
        const popped = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
        await act(async () => { root.render(null); });
        await popped;
        assert(document.activeElement === trigger, 'picker dismissal must restore trigger focus');
      }
      const chooseSecond = async () => {
        await act(async () => { host.querySelectorAll('button')[1].click(); });
        assert(host.querySelector('[id$="-quantity"]').value === '2', 'selected quantity must be the original member quantity, never aggregate total');
        assert(host.querySelector('[id$="-condition"]').value === second.condition && host.querySelector('[id$="-printing"]').value === second.printing && host.querySelector('[id$="-language"]').value === second.language, 'draft metadata must come from selected member');
        assert(host.querySelector('#inspector-location').value === '8' && host.querySelector('#inspector-notes').value === second.notes, 'draft placement and notes must come from selected member');
      };
      await inspectorCase(stack, async () => {
        await chooseSecond();
        await changeValue(host.querySelector('#inspector-notes'), 'Only second entry');
      }, payload => {
        assert(putTargets.at(-1) === 43 && payload.notes === 'Only second entry' && storedEntries.get(43).printing === 'Holofoil' && payload.language === 'German' && !('quantity' in payload), 'metadata-only stack save must target selected original entry only');
      });
      await inspectorCase(stack, async () => {
        await chooseSecond();
        await changeValue(host.querySelector('[id$="-quantity"]'), '4');
        await act(async () => { host.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
        assert(putTargets.at(-1) === 43 && requests.at(-1).quantity === 4, 'quantity edit must submit selected entry absolute quantity');
      }, payload => {
        assert(putTargets.at(-1) === 43 && payload.quantity === 4 && storedEntries.get(43).quantity === 4, 'repeat save must retain absolute selected-entry quantity');
        assert(storedEntries.get(42).quantity === 1 && storedEntries.get(42).notes === '' && card.quantity === 1 && second.quantity === 2, 'other copies and original aggregate members must remain untouched');
      });
      await inspectorCase({ ...stack, quantity: 99, stack_entries: [second] }, async () => {
        assert(host.querySelector('[id$="-quantity"]').value === '2', 'single-member aggregate must directly edit its original row, not presentation quantity');
      }, payload => assert(putTargets.at(-1) === 43 && !('quantity' in payload), 'single-member aggregate saves its original row'));
    } finally {
      trigger.remove();
    }
    return { passed: true, cases: ['all static Printing options', 'foil filter matching', 'foil treatment payloads', 'saved foil selection', 'legacy foil metadata edit', 'bulk duplicate guard', 'pending selection ownership', 'failure retry', 'cancelled confirmation', 'shared price split', 'metadata placement', 'preserve and remove reverse', 'grading save and reset', 'normalized unchanged location', 'intentional move', 'unassign', 'inventory change', 'aggregate choice gate', 'picker cancel and Escape', 'picker focus restoration', 'mixed-stack member draft', 'selected-entry payload', 'repeat absolute quantity save', 'single-member aggregate'] };
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    window.fetch = originalFetch;
    window.confirm = originalConfirm;
    globalThis.IS_REACT_ACT_ENVIRONMENT = originalActEnvironment;
  }
}
