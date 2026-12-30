import { useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';
import CardImage from './CardImage';
import Modal from './Modal';
import AddToDeckSelect from './AddToDeckSelect';
import { getSlotNumber } from '../utils/getSlotNumber';
import { useT } from '../utils/i18n';
import { langCode } from '../utils/languages';
import { isMtgToken } from '../utils/tokenFaces';
import { useReverseTokenPrompt } from '../utils/useReverseTokenPrompt';
import './RelatedTokens.css';

const MTG_CARD_ID = /^mtg-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function printing(card) {
  return [card.set_id?.toUpperCase(), card.number != null && `#${card.number}`].filter(Boolean).join(' ');
}

function locationLabel(entry, t) {
  if (!entry.location_name) return t('bulk.unassignedPile');
  const slot = getSlotNumber(entry);
  return [entry.location_name, entry.compartment_display, slot != null && t('wizard.slot', { slot })].filter(Boolean).join(', ');
}

function characteristics(token) {
  const stats = token.power != null && token.toughness != null && `${token.power}/${token.toughness}`;
  return [stats, token.type_line].filter(Boolean).join(' ');
}

function ownership(token, inventory, t) {
  if (inventory === 'arena') return t(token.owned ? 'relatedTokens.ownedArena' : 'relatedTokens.notOwnedArena');
  if (inventory === 'graveyard') return t(token.owned ? 'relatedTokens.archived' : 'relatedTokens.notArchived');
  return t(token.owned ? 'relatedTokens.owned' : 'relatedTokens.notOwned');
}

export default function RelatedTokens({ cardIds = [], title, inventoryType = 'collection', commanderCardId, compact = false, onChanged, disabled = false, headingRef, onCountChange, currentDeck }) {
  const { t } = useT();
  const headingId = useId();
  const idsKey = [...new Set((Array.isArray(cardIds) ? cardIds : [])
    .filter(id => typeof id === 'string' && MTG_CARD_ID.test(id))
    .map(id => id.toLowerCase()))].sort().join(',');
  const resultKey = `${inventoryType}:${commanderCardId || ''}:${idsKey}`;
  const [result, setResult] = useState({ key: '', status: 'loading', tokens: [] });
  const [attempt, setAttempt] = useState(0);
  const [previewToken, setPreviewToken] = useState(null);
  const [filter, setFilter] = useState('all');
  const status = !idsKey ? 'ready' : result.key === resultKey ? result.status : 'loading';
  const tokens = idsKey && status === 'ready' ? result.tokens : [];
  const count = status === 'ready' ? tokens.length : null;

  useEffect(() => {
    onCountChange?.(count);
  }, [count, onCountChange]);

  useEffect(() => {
    if (!idsKey) return;
    const controller = new AbortController();
    setResult(previous => previous.key === resultKey && previous.status === 'ready'
      ? previous : { key: resultKey, status: 'loading', tokens: [] });
    async function load() {
      try {
        const response = await fetch('/api/cards/related-tokens', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            card_ids: idsKey.split(','),
            inventory_type: inventoryType,
            ...(commanderCardId ? { commander_card_id: commanderCardId } : {}),
          }),
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('Token lookup failed');
        const data = await response.json();
        if (!Array.isArray(data.tokens)) throw new Error('Invalid token response');
        if (!controller.signal.aborted) {
          setResult({ key: resultKey, status: 'ready', tokens: data.tokens });
        }
      } catch {
        if (!controller.signal.aborted) {
          setResult({ key: resultKey, status: 'error', tokens: [] });
        }
      }
    }
    load();
    return () => controller.abort();
  }, [idsKey, inventoryType, commanderCardId, resultKey, attempt]);

  if (!idsKey && !headingRef) return null;
  const visible = tokens.filter(token => filter === 'all' || token.owned === (filter === 'owned'));
  const filters = [
    ['all', 'completion.all'],
    ['owned', inventoryType === 'graveyard' ? 'relatedTokens.archived' : 'relatedTokens.ownedFilter'],
    ['missing', inventoryType === 'graveyard' ? 'relatedTokens.notArchived' : 'relatedTokens.missingFilter'],
  ];
  return (
    <section className={`related-tokens${compact ? ' related-tokens-compact' : ''}`} aria-labelledby={headingId}>
      <div className="token-heading">
        <h3 id={headingId} ref={headingRef} tabIndex={-1}>{title ?? t('relatedTokens.title')}</h3>
        {tokens.length > 0 && !compact && (
          <div className="sub-nav-tabs" role="group" aria-labelledby={headingId}>
            {filters.map(([value, label]) => (
              <button key={value} type="button" className={`sub-nav-tab${filter === value ? ' active' : ''}`}
                aria-pressed={filter === value} onClick={() => setFilter(value)}>{t(label)}</button>
            ))}
          </div>
        )}
      </div>
      {status === 'loading' && <p role="status">{t('relatedTokens.loading')}</p>}
      {status === 'error' && (
        <div>
          <p role="alert">{t('relatedTokens.error')}</p>
          <button type="button" className="btn btn-secondary" onClick={() => setAttempt(value => value + 1)}>{t('relatedTokens.retry')}</button>
        </div>
      )}
      {status === 'ready' && (visible.length === 0 ? (
        <p role="status">{t(tokens.length ? 'relatedTokens.filteredEmpty' : compact ? 'relatedTokens.empty' : 'relatedTokens.deckEmpty')}</p>
      ) : (
        <ul className="related-token-list">
          {visible.map(token => {
            const exact = token.owned_entries?.reduce((total, entry) => total + (entry.card_id === token.id ? entry.quantity : 0), 0) ?? 0;
            const creators = [...new Set(token.source_cards.map(source => source.name))].join(', ');
            const stats = characteristics(token);
            const edition = printing(token);
            return (
              <li key={token.id}>
                <button type="button" className="related-token-item" aria-haspopup="dialog" onClick={() => setPreviewToken(token)}>
                  <CardImage card={token} game="mtg" loading="lazy" alt="" />
                  <span className="token-identity">
                    <strong>{token.name}</strong>
                    {stats && <span>{stats}</span>}
                    {edition && <span>{edition}</span>}
                    <span>{t('relatedTokens.createdBy')} {creators}</span>
                  </span>
                  <span className="token-stock">
                    <strong>{ownership(token, inventoryType, t)}{token.owned && `: ${token.owned_qty}`}</strong>
                    {exact > 0 && <span className="token-exact">{t('relatedTokens.exact')}: {exact}</span>}
                    {token.owned_qty > exact && <span className="token-warning">{t('relatedTokens.nameOnly')}: {token.owned_qty - exact}</span>}
                    {inventoryType === 'collection' && token.locations.map((location, index) => (
                      <span key={index}>{location.quantity}× {locationLabel(location, t)}</span>
                    ))}
                  </span>
                  <span className="token-details">{t('relatedTokens.details')}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ))}
      {previewToken && (
        <TokenViewer token={tokens.find(token => token.id === previewToken.id) ?? previewToken}
          inventoryType={inventoryType} currentDeck={currentDeck} disabled={disabled} onClose={() => setPreviewToken(null)}
          onChanged={deckId => { setAttempt(value => value + 1); onChanged?.(deckId); }} />
      )}
    </section>
  );
}

function TokenViewer({ token, inventoryType, currentDeck, disabled, onClose, onChanged }) {
  const { t } = useT();
  const { requestReverse, reversePrompt } = useReverseTokenPrompt();
  const [locations, setLocations] = useState(null);
  const [containerId, setContainerId] = useState('');
  const [showReference, setShowReference] = useState(false);
  const titleId = useId();
  const [locationsError, setLocationsError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [sourceEntryId, setSourceEntryId] = useState(null);
  const entries = token.owned_entries ?? [];
  const source = entries.find(entry => entry.entry_id === (sourceEntryId ?? token.source_entry_id)) ?? entries[0];
  const selected = source && source.card_id !== token.id ? { ...source, id: source.card_id, name: token.name } : token;
  const different = selected.id !== token.id;
  const comparing = different && showReference;
  const inventory = t(inventoryType === 'arena' ? 'deck.arena' : inventoryType === 'graveyard' ? 'collection.graveyard' : 'deck.physical');

  useEffect(() => {
    if (inventoryType === 'arena') return;
    const controller = new AbortController();
    setLocationsError(false);
    fetch(`/api/locations?inventory_type=${inventoryType}`, { signal: controller.signal })
      .then(response => { if (!response.ok) throw new Error(); return response.json(); })
      .then(items => {
        if (controller.signal.aborted) return;
        const available = items.filter(item => !item.locked && (!item.inventory_type || item.inventory_type === inventoryType));
        setLocations(available);
        setContainerId(available.some(item => item.id === currentDeck?.container_id) ? String(currentDeck.container_id) : '');
      })
      .catch(() => { if (!controller.signal.aborted) setLocationsError(true); });
    return () => controller.abort();
  }, [inventoryType, attempt, currentDeck?.container_id]);

  async function add(kind, destination) {
    if (pending.current || disabled) return;
    pending.current = true;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      let quantity = 1;
      let card = selected;
      let reverseCard = null;
      if (kind === 'container') {
        const metadata = await fetch(`/api/cards/${encodeURIComponent(selected.id)}/printing?lang=${langCode(selected.language || 'English')}&game=mtg`);
        const printing = await metadata.json();
        if (!metadata.ok || !printing?.id || !isMtgToken(printing) || !printing.set_id) throw new Error(printing?.error || t('search.errAddCard'));
        const choice = await requestReverse(printing, { inventoryType });
        if (!choice) return;
        card = printing;
        reverseCard = choice.reverseCard;
      }
      const cardId = selected.id;
      if (kind === 'deck') {
        const response = await fetch(`/api/decks/${destination}`);
        const deck = await response.json();
        if (!response.ok) throw new Error(deck.error || t('inspector.errAddDeck'));
        quantity += deck.cards.find(card => card.id === cardId)?.quantity || 0;
      }
      const response = await fetch(kind === 'deck' ? `/api/decks/${destination}/cards` : '/api/collection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(kind === 'deck'
          ? { card_id: cardId, quantity, ...(inventoryType === 'collection' && source ? { source_entry_id: source.entry_id } : {}) }
          : { card_id: card.id, reverse_card_id: reverseCard?.id || null, quantity: 1, list_type: inventoryType, location_id: Number(destination), condition: 'Near Mint', printing: 'Normal', language: card.language || 'English' }),
      });
      const saved = await response.json();
      if (!response.ok) throw new Error(saved.error || t('search.errAddCard'));
      setMessage(kind === 'deck' ? t('inspector.addedToDeck') : saved.placement
        ? t('search.addedToContainer', { name: token.name, location: saved.placement.label })
        : t('search.addedUnassigned', { name: token.name }));
      onChanged(kind === 'deck' ? Number(destination) : null);
    } catch (failure) {
      setError(failure.message || t('search.errAddCard'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <>
    <Modal onClose={() => { if (!pending.current) onClose(); }} aria-labelledby={titleId}>
      <div className="glass-panel token-viewer">
        <div className="token-heading">
          <h2 id={titleId}>{token.name}</h2>
          <button type="button" className="btn btn-secondary btn-icon-only" aria-label={t('common.close')} disabled={busy} onClick={onClose}>
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="token-viewer-body">
          <div className="token-art">
            {different && (
              <div className="sub-nav-tabs">
                <button type="button" className={`sub-nav-tab${!showReference ? ' active' : ''}`} aria-pressed={!showReference}
                  onClick={() => setShowReference(false)}>{t('relatedTokens.selected')}</button>
                <button type="button" className={`sub-nav-tab${showReference ? ' active' : ''}`} aria-pressed={showReference}
                  onClick={() => setShowReference(true)}>{t('relatedTokens.reference')}</button>
              </div>
            )}
            <CardImage card={comparing ? token : selected} game="mtg" />
            {different && <span>{printing(comparing ? token : selected)}</span>}
          </div>
          <div className="token-controls">
            <div>
              <strong>{t('relatedTokens.reference')} {printing(token)}</strong>
              <p>{characteristics(token)}</p>
              {token.oracle_text && <p className="token-rules">{token.oracle_text}</p>}
              {different && <p className="token-warning">{t('relatedTokens.check')}</p>}
            </div>
            <strong>{inventory}: {token.owned ? token.owned_qty : ownership(token, inventoryType, t)}</strong>
            {source && (
              <>
                <fieldset className="token-sources" disabled={busy || disabled}>
                  <legend>{t(inventoryType === 'collection' ? 'token.source' : 'relatedTokens.selected')}</legend>
                  {entries.map(entry => (
                    <label key={entry.entry_id}>
                      <input type="radio" name={titleId} checked={entry.entry_id === source.entry_id} onChange={() => {
                        setSourceEntryId(entry.entry_id);
                        setShowReference(false);
                        setMessage('');
                        setError('');
                      }} />
                      <span>
                        <strong>{entry.quantity}× {printing(entry)}</strong>
                        {' '}{t(entry.card_id === token.id ? 'relatedTokens.exact' : 'relatedTokens.nameOnly')}
                        {inventoryType === 'collection' && <span>{locationLabel(entry, t)}</span>}
                        {entry.other_face_name && <span>{t('relatedTokens.reverse')}: {entry.other_face_name}</span>}
                      </span>
                    </label>
                  ))}
                </fieldset>
                <AddToDeckSelect inventoryType={inventoryType} defaultDeckId={currentDeck?.id} disabled={busy || disabled || comparing}
                  placeholder={t('relatedTokens.chooseDeck')} confirmLabel={t('relatedTokens.addDeck')} onAdd={id => add('deck', id)} />
              </>
            )}
            {inventoryType !== 'arena' && !locationsError && (
              !locations ? <p role="status">{t('common.loading')}</p> : !locations.length ? <p role="status">{t('relatedTokens.noContainers')}</p> : (
                <div>
                  <select className="select-control" aria-label={t('relatedTokens.chooseContainer')} value={containerId}
                    disabled={disabled || busy || comparing} onChange={event => setContainerId(event.target.value)}>
                    <option value="">{t('relatedTokens.chooseContainer')}</option>
                    {locations.map(location => <option key={location.id} value={location.id}>{location.name}</option>)}
                  </select>
                  <button type="button" className="btn btn-secondary" disabled={disabled || busy || comparing || !containerId}
                    onClick={() => add('container', containerId)}>{t('relatedTokens.addContainer')}</button>
                </div>
              )
            )}
            {locationsError && <div role="alert">{t('inspector.errLocations')} <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setAttempt(value => value + 1)}>{t('common.retry')}</button></div>}
          </div>
        </div>
        {disabled && <p role="status">{t('deck.saveFirst')}</p>}
        {error && <p role="alert">{error}</p>}
        {message && <p role="status">{message}</p>}
      </div>
    </Modal>
      {reversePrompt}
    </>
  );
}
