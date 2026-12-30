import { decodePrinting, encodePrinting } from '../utils/cardOptions';
import { useState, useEffect, useLayoutEffect, useRef, useId } from 'react';
import './CatalogueWorkbench.css';
import { X, MapPin, Trash2, Star, Maximize2, ExternalLink, Search, Copy, ChevronLeft, ChevronRight } from 'lucide-react';
import { getCardDisplayName } from '../utils/langHelper';
import { translatedName, setCode, isEnglish } from '../utils/languages';
import { formatPrice, marketPriceText, priceText } from '../utils/formatPrice';
import { resolveCardPrice } from '../utils/resolveCardPrice';
import { tcgplayerUrl, manapoolUrl, searchUrl, priceSource, noLinkReason } from '../utils/marketplaceLinks';
import CardImage from './CardImage';
import CardDeckStatus from './CardDeckStatus';
import CardImageZoom from './CardImageZoom';
import CardEntryFields from './CardEntryFields';
import PriceHistoryChart from './PriceHistoryChart';
import AddToDeckSelect from './AddToDeckSelect';
import CardArtEditor from './CardArtEditor';
import RelatedTokens from './RelatedTokens';
import { useBackGuard } from '../utils/useBackGuard';
import { useT } from '../utils/i18n';
import { getSlotNumber } from '../utils/getSlotNumber';
import Modal from './Modal';
import { isMtgToken, pairedCardName, reverseFace } from '../utils/tokenFaces';
import { useReverseTokenPrompt } from '../utils/useReverseTokenPrompt';
import { finishLabel } from '../utils/cardPrinting';

// MTG color identity pips share the application's mana palette.
const MTG_COLOR_BG = {
  White: 'var(--mana-white)', Blue: 'var(--mana-blue)', Black: 'var(--mana-black)', Red: 'var(--mana-red)', Green: 'var(--mana-green)'
};

// Shared card detail popup used by Dashboard, CollectionList and LocationManager.
// Self-contained: owns its edit form (PUT) and delete (DELETE) so every screen
// gets the same rich view + edit without duplicating the form. onUpdate() lets
// the parent refetch after a change. onViewStorage is optional (hidden if absent).
function CardInspectorContent({ card, onClose, onUpdate, onDeleted, showToast, onViewStorage, onOpenDeck, startInEdit = false, previousCard, nextCard, onNavigate, returnFocusRef, closeHandlerRef }) {
  const { t } = useT();
  const { requestReverse, reversePrompt } = useReverseTokenPrompt();
  const [mode, setMode] = useState(startInEdit ? 'edit' : 'view');
  const [locations, setLocations] = useState([]);
  const [setSymbols, setSetSymbols] = useState({});
  const [locationsLoading, setLocationsLoading] = useState(true);
  const [locationsError, setLocationsError] = useState(false);
  const [locationsVersion, setLocationsVersion] = useState(0);
  const [mutationError, setMutationError] = useState('');
  const [status, setStatus] = useState('');
  const [writing, setWriting] = useState(false);
  const writingRef = useRef(false);
  const beginWrite = () => {
    if (writingRef.current || printingPending.current) return false;
    writingRef.current = true;
    setWriting(true);
    setMutationError('');
    setStatus('');
    return true;
  };
  const endWrite = () => {
    writingRef.current = false;
    setWriting(false);
  };
  const [q, setQ] = useState(card.quantity ?? 1);
  const [condition, setCondition] = useState(card.condition || 'Near Mint');
  const [printing, setPrinting] = useState(encodePrinting(card.printing, card.foil_treatment));
  const [language, setLanguage] = useState(card.language || 'English');
  const [purchasePrice, setPurchasePrice] = useState(card.purchase_price || 0);
  const [reverseCard, setReverseCard] = useState(() => card.reverse_card_id ? reverseFace(card) : null);
  const [deckFace, setDeckFace] = useState(card.card_id || card.id);
  const [locationId, setLocationId] = useState(card.location_id || '');
  const [isTrade, setIsTrade] = useState(card.is_trade ? 1 : 0);
  const [favorite, setFavorite] = useState(card.favorite ? 1 : 0);
  const [listType, setListType] = useState(card.list_type || 'collection');
  const [missing, setMissing] = useState(!!card.missing);
  const [notes, setNotes] = useState(card.notes || '');
  const [grader, setGrader] = useState(card.grader || 'Raw');
  const [grade, setGrade] = useState(String(card.grade ?? ''));
  const [certNumber, setCertNumber] = useState(card.cert_number || '');
  const [marketValue, setMarketValue] = useState(card.market_value == null ? '' : String(card.market_value));
  const [localizedCard, setLocalizedCard] = useState(null);
  const printingRequest = useRef(0);
  const printingPending = useRef(false);
  const [localizing, setLocalizing] = useState(false);
  const [zoomCard, setZoomCard] = useState(null);
  const [creatingCommanderDeck, setCreatingCommanderDeck] = useState(false);
  const [deckListVersion, setDeckListVersion] = useState(0);
  const creatingCommanderDeckRef = useRef(false);
  const hasToggledRef = useRef(false);
  const dialogRef = useRef(null);
  const closeRef = useRef(null);
  const titleId = useId();
  const [deckDetails, setDeckDetails] = useState();
  const [deckDetailsError, setDeckDetailsError] = useState(false);
  const [deckDetailsRetry, setDeckDetailsRetry] = useState(0);
  const needsDeckDetails = card.deck_allocations === undefined && (card.list_type || 'collection') === 'collection';

  useEffect(() => {
    if (!needsDeckDetails) return;
    const controller = new AbortController();
    setDeckDetails(undefined);
    setDeckDetailsError(false);
    fetch(`/api/collection?${new URLSearchParams({ card_id: card.card_id || card.id, list_type: 'collection' })}`, { signal: controller.signal })
      .then(response => { if (!response.ok) throw new Error(); return response.json(); })
      .then(entries => {
        if (!controller.signal.aborted) setDeckDetails(entries.find(entry => entry.entry_id === (card.entry_id || card.id)) || null);
      })
      .catch(() => { if (!controller.signal.aborted) setDeckDetailsError(true); });
    return () => controller.abort();
  }, [card, needsDeckDetails, deckDetailsRetry]);

  useEffect(() => {
    const dialog = dialogRef.current;
    const trigger = returnFocusRef.current;
    dialog.showModal();
    closeRef.current?.focus();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, [returnFocusRef]);

  useBackGuard(!!zoomCard, () => setZoomCard(null));

  const targetEntryId = card.entry_id || card.id;
  const targetRef = useRef(targetEntryId);
  targetRef.current = targetEntryId;
  useEffect(() => () => { printingRequest.current++; }, []);

  const activeCard = localizedCard?.targetId === targetEntryId ? localizedCard.card : card;
  const reverseImage = activeCard.reverse_card_id || isMtgToken(activeCard) ? reverseFace(activeCard) : null;

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/sets?game=mtg', { signal: controller.signal })
      .then(response => response.ok ? response.json() : [])
      .then(sets => {
        if (!controller.signal.aborted) setSetSymbols(Object.fromEntries(sets.map(set => [set.id.replace(/^mtg-/, ''), set.symbol_url])));
      })
      .catch(() => {}); // Optional symbols must not hide the set name or card details.
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!targetEntryId) return;
    let cancelled = false;
    setLocationsLoading(true);
    setLocationsError(false);
    fetch(`/api/locations?inventory_type=${listType === 'graveyard' ? 'graveyard' : 'collection'}`)
      .then(r => { if (!r.ok) throw new Error(); return r.json(); })
      .then(data => { if (!cancelled) setLocations(data); })
      .catch(() => { if (!cancelled) setLocationsError(true); })
      .finally(() => { if (!cancelled) setLocationsLoading(false); });
    return () => { cancelled = true; };
  }, [targetEntryId, listType, locationsVersion]);

  const handleLanguageChange = async (newLang) => {
    if (writingRef.current) return;
    setMutationError('');
    setLanguage(newLang);
    const request = ++printingRequest.current;
    const target = targetEntryId;
    const isCurrent = () => request === printingRequest.current && target === targetRef.current;
    printingPending.current = true;
    setLocalizing(true);
    try {
      const cardId = activeCard.card_id || activeCard.id;
      const resp = await fetch(`/api/cards/${encodeURIComponent(cardId)}/printing?lang=${encodeURIComponent(newLang)}&game=${activeCard.game || activeCard.supertype || ''}`);
      if (resp.ok) {
        const localized = await resp.json();
        if (isCurrent() && localized?.id) {
          setLocalizedCard({ targetId: target, card: { ...card, ...localized, entry_id: card.entry_id, card_id: localized.id, language: newLang } });
          return;
        }
      }
      if (isCurrent()) {
        setLanguage(activeCard.language || 'English');
        setMutationError(t('inspector.errLanguageRollback'));
      }
    } catch (e) {
      if (isCurrent()) {
        setLanguage(activeCard.language || 'English');
        setMutationError(t('inspector.errLanguageRollback'));
      }
      console.warn('Could not switch to localized printing:', e);
    } finally {
      if (isCurrent()) {
        printingPending.current = false;
        setLocalizing(false);
      }
    }
  };

  const reverseCardId = reverseCard?.id ?? null;
  const printingChanged = printing !== encodePrinting(card.printing, card.foil_treatment);
  const placementChanged = String(locationId) !== String(card.location_id || '') || listType !== (card.list_type || 'collection');
  const marketValueChanged = (marketValue === '' ? null : Number(marketValue)) !== (card.market_value == null ? null : Number(card.market_value));
  const dirty = mode === 'edit' && (
    Number(q) !== Number(card.quantity ?? 1) || condition !== (card.condition || 'Near Mint')
    || printingChanged || language !== (card.language || 'English')
    || Number(purchasePrice) !== Number(card.purchase_price || 0) || reverseCardId !== (card.reverse_card_id ?? null)
    || placementChanged || !!isTrade !== !!card.is_trade || missing !== !!card.missing
    || notes !== (card.notes || '') || grader !== (card.grader || 'Raw') || grade !== String(card.grade ?? '')
    || certNumber.trim() !== (card.cert_number || '').trim() || marketValueChanged
  );

  useEffect(() => {
    if (!dirty && !writing) return;
    const warnBeforeUnload = event => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [dirty, writing]);

  const handleClose = () => {
    if (writingRef.current || (dirty && !window.confirm(t('inspector.confirmDiscard')))) return false;
    printingRequest.current++;
    setLocalizedCard(null);
    if (hasToggledRef.current && onUpdate) {
      onUpdate();
    }
    onClose && onClose();
  };

  const navigate = target => {
    if (!target || mode === 'edit' || writingRef.current || printingPending.current || creatingCommanderDeckRef.current) return;
    if (hasToggledRef.current) onUpdate?.();
    onNavigate(target);
  };

  const resetDraft = () => {
    if (writingRef.current) return;
    printingRequest.current++;
    printingPending.current = false;
    setLocalizing(false);
    setLocalizedCard(null);
    setQ(card.quantity ?? 1);
    setCondition(card.condition || 'Near Mint');
    setPrinting(encodePrinting(card.printing, card.foil_treatment));
    setLanguage(card.language || 'English');
    setPurchasePrice(card.purchase_price || 0);
    setReverseCard(card.reverse_card_id ? reverseFace(card) : null);
    setLocationId(card.location_id || '');
    setIsTrade(card.is_trade ? 1 : 0);
    setFavorite(card.favorite ? 1 : 0);
    setListType(card.list_type || 'collection');
    setMissing(!!card.missing);
    setNotes(card.notes || '');
    setGrader(card.grader || 'Raw');
    setGrade(String(card.grade ?? ''));
    setCertNumber(card.cert_number || '');
    setMarketValue(card.market_value == null ? '' : String(card.market_value));
    setMutationError('');
    setStatus('');
    setMode('view');
  };
  useLayoutEffect(() => {
    closeHandlerRef.current = handleClose;
    return () => { closeHandlerRef.current = null; };
  });

  const handleSave = async (e) => {
    e.preventDefault();
    if (!targetEntryId || !beginWrite()) return;
    const qNum = Math.max(1, parseInt(q, 10) || 1);
    try {
      const res = await fetch(`/api/collection/${targetEntryId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // Quantity and metadata always belong to this one stored entry.
          ...(qNum !== (card.quantity ?? 1) ? { quantity: qNum } : {}),
          condition,
          ...(reverseCardId !== (card.reverse_card_id ?? null) ? { reverse_card_id: reverseCardId } : {}),
          ...(printingChanged ? decodePrinting(printing) : {}),
          language,
          purchase_price: parseFloat(purchasePrice) || 0,
          // Metadata saves must not re-file the copy. An inventory change still
          // asks the server to resolve the chosen container for the new list.
          ...(placementChanged
            ? { location_id: locationId ? parseInt(locationId, 10) : null }
            : {}),
          list_type: listType,
          is_trade: isTrade ? 1 : 0,
          favorite: favorite ? 1 : 0,
          missing: missing ? 1 : 0,
          notes,
          grader,
          grade: grade === '' ? null : parseFloat(grade),
          cert_number: certNumber.trim() || null,
          // Only when it actually changed. A value just fetched from the provider is
          // already saved with that provider recorded as its source; sending it back
          // untouched would relabel it as hand-typed and exempt it from a refresh.
          ...(marketValueChanged
            ? { market_value: marketValue === '' ? null : parseFloat(marketValue) }
            : {})
        })
      });
      if (res.ok) {
        // Parent state is refreshed only after persistence, never while drafting.
        showToast && showToast(t('inspector.entryUpdated'), 'success');
        onUpdate && onUpdate();
        onClose();
      } else {
        // The server's own words when it has any: a duplicate cert number names the
        // card already holding it, which a generic failure toast would throw away
        // and leave the user re-typing a number that was never the problem.
        const body = await res.json().catch(() => null);
        setMutationError(body?.error || t('inspector.errUpdate'));
      }
    } catch (err) {
      console.error(err);
      setMutationError(t('inspector.errEdit'));
    } finally {
      endWrite();
    }
  };


  const handleDuplicate = async () => {
    if (!beginWrite()) return;
    try {
      const choice = await requestReverse(activeCard, { inventoryType: activeCard.list_type });
      if (!choice) return;
      const response = await fetch('/api/collection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          card_id: activeCard.card_id || activeCard.id,
          reverse_card_id: choice.reverseCard?.id || null,
          quantity: 1,
          condition: activeCard.condition,
          printing: activeCard.printing,
          foil_treatment: activeCard.foil_treatment ?? null,
          language: activeCard.language,
          purchase_price: activeCard.purchase_price || 0,
          location_id: activeCard.location_id || null,
          list_type: activeCard.list_type,
          is_trade: activeCard.is_trade,
          game: activeCard.game
        })
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error || t('inspector.errDuplicate'));
      showToast?.(t('inspector.duplicated'), 'success');
      setStatus(t('inspector.duplicated'));
      onUpdate?.();
    } catch (error) {
      console.error(error);
      setMutationError(error.message || t('inspector.errDuplicate'));
    } finally {
      endWrite();
    }
  };

  const handleQuickToggle = async (field, value) => {
    if (!targetEntryId || mode !== 'view' || !beginWrite()) return;
    const previousListType = card.list_type;
    // Persist only this action, never unrelated fields from an abandoned draft.
    const payload = { [field]: field === 'list_type' ? value : (value ? 1 : 0) };

    try {
      const res = await fetch(`/api/collection/${targetEntryId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.ok) {
        Object.assign(card, payload);
        if (field === 'favorite') setFavorite(payload.favorite);
        if (field === 'is_trade') setIsTrade(payload.is_trade);
        if (field === 'list_type') setListType(payload.list_type);
        setStatus(t('inspector.cardUpdated'));
        hasToggledRef.current = true;
        showToast && showToast(t('inspector.cardUpdated'), 'success');
        if (field === 'list_type' && (value === 'graveyard' || previousListType === 'graveyard')) {
          onUpdate?.();
          onClose?.();
        }
      } else {
        const data = await res.json().catch(() => null);
        setMutationError(data?.error || t('inspector.errUpdate'));
      }
    } catch (err) {
      console.error(err);
      setMutationError(t('inspector.errUpdateGeneric'));
    } finally {
      endWrite();
    }
  };

  const handleAddToDeck = async (deckId) => {
    if (!targetEntryId || !deckId || !beginWrite()) return;
    try {
      let res;
      if (activeCard.reverse_card_id) {
        const response = await fetch(`/api/decks/${deckId}`);
        const deck = await response.json();
        if (!response.ok) throw new Error(deck.error || t('inspector.errAddDeck'));
        const quantity = (deck.cards.find(item => item.id === deckFace)?.quantity || 0) + 1;
        res = await fetch(`/api/decks/${deckId}/cards`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ card_id: deckFace, quantity, source_entry_id: targetEntryId }),
        });
      } else {
        res = await fetch('/api/collection/bulk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entry_ids: [targetEntryId], action: 'add_to_deck', value: deckId })
        });
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t('inspector.errAddDeck'));
      if (data.affected === 0) {
        setMutationError(data.message || t('inspector.errAddDeck'));
        return;
      }
      setStatus(data.message || t('inspector.addedToDeck'));
      showToast?.(data.message || t('inspector.addedToDeck'), 'success');
    } catch (err) {
      console.error(err);
      setMutationError(err.message || t('inspector.errAddDeckGeneric'));
    } finally {
      endWrite();
    }
  };

  const handleCreateCommanderDeck = async () => {
    if (creatingCommanderDeckRef.current || !beginWrite()) return;
    creatingCommanderDeckRef.current = true;
    setCreatingCommanderDeck(true);
    try {
      const response = await fetch('/api/decks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: activeCard.name,
          format: 'Commander / EDH',
          target_size: 100,
          game: 'mtg',
          inventory_type: activeCard.list_type,
          commander_card_id: activeCard.card_id || activeCard.id,
        }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        setMutationError(`${t('deck.errCreate')}${data?.error ? ` ${data.error}` : ''}`);
        return;
      }
      setDeckListVersion(version => version + 1);
      setStatus(t('deck.created'));
      showToast?.(t('deck.created'), 'success');
      onOpenDeck?.(data.id);
    } catch (error) {
      console.error(error);
      setMutationError(t('deck.errCreateGeneric'));
    } finally {
      endWrite();
      creatingCommanderDeckRef.current = false;
      setCreatingCommanderDeck(false);
    }
  };

  const handleDelete = async () => {
    if (!targetEntryId || writingRef.current || printingPending.current) return;
    if (!window.confirm(t('collection.confirmDeleteCard', { name: card.name }))) return;
    if (!beginWrite()) return;
    try {
      const res = await fetch(`/api/collection/${targetEntryId}`, { method: 'DELETE' });
      if (res.ok) {
        showToast && showToast(t('collection.cardRemoved', { name: card.name }), 'success');
        onDeleted && onDeleted(targetEntryId);
        onUpdate && onUpdate();
        onClose();
      } else {
        setMutationError(t('collection.errDelete'));
      }
    } catch (err) {
      console.error(err);
      setMutationError(t('common.errBackend'));
    } finally {
      endWrite();
    }
  };

  // Resolved against the printing selected RIGHT NOW, not the one that was saved
  // when this row was fetched. `card.price_trend` arrives from the server already
  // resolved for the stored printing, so rendering it directly meant switching
  // Normal to Holofoil in the form changed nothing on screen — the number
  // only caught up after a save and a refetch, which reads as "prices don't
  // respond to the foil type". Same resolution order as the server.
  const displayPrice = resolveCardPrice(activeCard, printing);

  return (
    <dialog ref={dialogRef} aria-labelledby={titleId} className="modal-overlay" onCancel={(event) => {
      event.preventDefault();
      event.stopPropagation();
      handleClose();
    }} style={{
      position: 'fixed',
      top: 0, left: 0, right: 0, bottom: 0,
      backgroundColor: 'var(--overlay-background)',
      backdropFilter: 'none',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      zIndex: 999
    }} onClick={(event) => { if (event.target === event.currentTarget) handleClose(); }}>
      <fieldset disabled={writing} aria-busy={writing} className={`glass-panel card-inspector catalogue-inspector ${mode === 'edit' ? 'mode-edit' : ''}`} style={{ minWidth: 0, margin: 0 }} onClickCapture={(event) => { if (writingRef.current) { event.preventDefault(); event.stopPropagation(); } }} onKeyDownCapture={(event) => { if (writingRef.current && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); event.stopPropagation(); } }} onClick={(e) => e.stopPropagation()}>
        <button ref={closeRef} type="button" aria-label={t('common.close')} className="btn btn-secondary btn-icon-only" onClick={handleClose} style={{
          position: 'absolute',
          top: '1rem',
          right: '1rem',
          borderRadius: '50%',
          zIndex: 10
        }}>
          <X size={16} />
        </button>
          <div className="ci-identity">
            <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', marginBottom: '0.5rem' }}>
              {activeCard.list_type === 'wishlist' && (
                <span style={{ fontSize: 'var(--text-sm)', fontWeight: 800, padding: '0.2rem 0.5rem', borderRadius: '4px', backgroundColor: 'var(--surface-2)', color: 'var(--text-primary)', border: '1px solid var(--border-glass)' }}>
                  {t('inspector.wishlistItem')}
                </span>
              )}
              {activeCard.list_type === 'arena' && (
                <span style={{ fontSize: 'var(--text-sm)', fontWeight: 800, padding: '0.2rem 0.5rem', borderRadius: '4px', backgroundColor: 'var(--surface-2)', color: 'var(--text-primary)', border: '1px solid var(--border-glass)' }}>
                  {t('inspector.arenaItem')}
                </span>
              )}
              {activeCard.list_type === 'graveyard' && (
                <span style={{ fontSize: 'var(--text-sm)', fontWeight: 800, padding: '0.2rem 0.5rem', borderRadius: '4px', backgroundColor: 'var(--surface-2)', color: 'var(--text-secondary)', border: '1px solid var(--border-glass)' }}>
                  {t('inspector.graveyardItem')}
                </span>
              )}
              {activeCard.list_type === 'arena' && (
                <button type="button" className="btn btn-secondary" style={{ color: 'var(--accent-green)', padding: '0.2rem 0.5rem', fontSize: 'var(--text-sm)' }} onClick={() => handleQuickToggle('list_type', 'collection')} title={t('bulk.moveToCollection')}>
                  {t('inspector.obtained')}
                </button>
              )}
              {activeCard.is_trade === 1 && (
                <span style={{ fontSize: 'var(--text-sm)', fontWeight: 800, padding: '0.2rem 0.5rem', borderRadius: '4px', backgroundColor: 'var(--surface-2)', color: 'var(--accent-green)', border: '1px solid var(--border-glass)' }}>
                  {t('inspector.forTrade')}
                </span>
              )}
            </div>

            <h3 id={titleId} className="section-heading" style={{ fontSize: 'var(--text-xl)', color: 'var(--text-strong)', fontWeight: 700, lineHeight: 1.2, marginBottom: '0.25rem' }}>
              {pairedCardName(activeCard)}
            </h3>
            {/* Show the English name alongside a localized printing when available. */}
            {translatedName(activeCard) && (
              <p style={{ color: 'var(--text-muted)', fontSize: 'var(--text-sm)', fontWeight: 500, marginBottom: '0.25rem' }}>
                {translatedName(activeCard)}
              </p>
            )}
            <p style={{ color: 'var(--text-secondary)', fontSize: 'var(--text-md)', fontWeight: 500 }}>
              {setSymbols[setCode(activeCard)] && <img key={setCode(activeCard)} src={setSymbols[setCode(activeCard)]} alt="" width="20" height="20" style={{ objectFit: 'contain', background: 'var(--symbol-background)', borderRadius: '3px', padding: '2px', verticalAlign: 'middle', marginRight: '0.35rem' }} onError={event => { event.currentTarget.style.display = 'none'; }} />}
              {activeCard.set_name}
              {/* Set code alongside the native set name: it reads the same in every
                  language, so it is the part you can search or quote. The collector
                  number is already spelled out just after, so only the code here. */}
              {!isEnglish(language) && setCode(activeCard) && (
                <span style={{ fontFamily: 'var(--font-main)', color: 'var(--text-muted)' }}> ({setCode(activeCard)})</span>
              )}
              {(activeCard.number || activeCard.collector_number || activeCard.card_number) ? ` • #${activeCard.number || activeCard.collector_number || activeCard.card_number}` : ''}{activeCard.rarity ? ` • ${activeCard.rarity}` : ''} • {t(activeCard.list_type === 'graveyard' ? 'inspector.archived' : 'inspector.owned', { count: activeCard.quantity ?? 1 })}
            </p>
            {needsDeckDetails && deckDetails === undefined && !deckDetailsError && <p role="status">{t('common.loading')}</p>}
            {needsDeckDetails && deckDetailsError && <p role="alert" style={{ color: 'var(--text-negative)' }}>
              {t('loc.errLoadCards')} <button type="button" className="btn btn-secondary" onClick={() => setDeckDetailsRetry(value => value + 1)}>{t('loc.retry')}</button>
            </p>}
            {(!needsDeckDetails || deckDetails) && <StoredEntryStatus card={needsDeckDetails ? { ...card, ...deckDetails } : card} />}

            {/* MTG color pips and type line. */}
            {(activeCard.supertype === 'MTG' || activeCard.game === 'mtg') && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap', marginTop: '0.5rem' }}>
                {(Array.isArray(activeCard.types) ? activeCard.types : []).map(color => (
                  <span key={color} className={`mtg-color-pip mtg-color-${color.toLowerCase()}`} style={{
                    fontSize: 'var(--text-sm)', fontWeight: 800,
                    padding: '0.15rem 0.45rem', borderRadius: '999px',
                    background: MTG_COLOR_BG[color] || 'var(--surface-2)',
                    color: MTG_COLOR_BG[color] ? 'var(--media-background)' : 'var(--text-primary)', border: '1px solid var(--border-glass)'
                  }}>{color}</span>
                ))}
                {(!activeCard.types || activeCard.types.length === 0) && (
                  <span style={{ fontSize: 'var(--text-sm)', fontWeight: 800, padding: '0.15rem 0.45rem', borderRadius: '999px', background: 'var(--surface-2)', color: 'var(--text-primary)' }}>{t('inspector.colorless')}</span>
                )}
                {Array.isArray(activeCard.subtypes) && activeCard.subtypes.length > 0 && (
                  <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>{activeCard.subtypes.join(' ')}</span>
                )}
              </div>
            )}
          </div>

        {/* Left side: Main Card Image Focus */}
        <div className="ci-image-col" style={{ flex: '1 1 260px', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
          {(reverseImage ? [activeCard, reverseImage] : [activeCard]).map((face, index) => (
          <button
            type="button"
            key={index === 0 ? 'front' : 'reverse'}
            aria-label={index === 0 ? t('inspector.zoomHint') : `${t('token.reversePrinting')}: ${getCardDisplayName(face.name, face.printed_name)} — ${t('inspector.zoomHint')}`}
            aria-haspopup="dialog"
            className="ci-image-wrap"
            onClick={() => setZoomCard(face)}
            title={t('inspector.zoomHint')}
            style={{ position: 'relative', width: '100%', maxWidth: '300px', cursor: 'pointer', marginTop: index === 0 ? 0 : '0.75rem' }}
          >
            {/* CardImage, not a bare <img>: this was the last call site still
                reading card.image_url directly, so contributed art uploaded
                through the editor below was never shown in the very view that
                uploads it, and a card with no provider art rendered as a broken
                image icon here alone. */}
            <CardImage
              card={face}
              style={{
                width: '100%',
                aspectRatio: 0.718,
                objectFit: 'cover',
                borderRadius: 'var(--radius-sm)'
              }}
            />
            <span style={{
              position: 'absolute',
              bottom: '0.6rem',
              right: '0.6rem',
              background: 'var(--media-background)',
              padding: '0.25rem 0.5rem',
              borderRadius: 'var(--radius-sm)',
              color: 'var(--media-foreground)',
              fontSize: 'var(--text-sm)',
              fontWeight: 700,
              display: 'flex',
              alignItems: 'center',
              gap: '0.3rem',
              pointerEvents: 'none',
              border: '1px solid var(--border-glass)'
            }}>
              <Maximize2 size={12} />
              <span>{t('inspector.fullScreen')}</span>
            </span>
          </button>
          ))}
          {onNavigate && (
            <div style={{ display: 'flex', gap: '0.5rem', width: '100%', maxWidth: '300px', marginTop: '0.75rem' }}>
              <button type="button" className="btn btn-secondary" disabled={!previousCard || mode === 'edit' || writing || localizing || creatingCommanderDeck} onClick={() => navigate(previousCard)} style={{ flex: 1, minHeight: '44px' }}>
                <ChevronLeft size={16} aria-hidden="true" /> {t('inspector.previousCard')}
              </button>
              <button type="button" className="btn btn-secondary" disabled={!nextCard || mode === 'edit' || writing || localizing || creatingCommanderDeck} onClick={() => navigate(nextCard)} style={{ flex: 1, minHeight: '44px' }}>
                {t('inspector.nextCard')} <ChevronRight size={16} aria-hidden="true" />
              </button>
            </div>
          )}
          <CardArtEditor
            card={activeCard}
            hasProviderArt={!!activeCard.image_url}
            showToast={(message, type) => {
              if (type === 'error') setMutationError(message);
              else { setMutationError(''); setStatus(message); showToast?.(message, type); }
            }}
            onChanged={onUpdate}
            onBusyChange={(busy) => {
              if (busy) return beginWrite();
              endWrite();
              return true;
            }}
          />
        </div>

        {/* Right side: Information / Edit */}
        <div className="ci-info-col" style={{ flex: '1 1 320px', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {writing && <p role="status">{t('inspector.saving')}</p>}
          {!writing && localizing && <p role="status">{t('common.loading')}</p>}
          {mutationError && <p role="alert" style={{ color: 'var(--text-negative)' }}>{mutationError}</p>}
          {!writing && status && <p role="status">{status}</p>}

          {mode === 'edit' ? (
            <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {(card.list_type || 'collection') !== 'collection' && card.list_type !== 'graveyard' ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', background: 'var(--surface-2)', padding: '0.6rem 0.9rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-glass)' }}>
                  <input type="checkbox" checked={listType === 'collection'} onChange={(e) => setListType(e.target.checked ? 'collection' : card.list_type)} id="markOwned" style={{ width: '16px', height: '16px', cursor: 'pointer' }} />
                  <label htmlFor="markOwned" style={{ cursor: 'pointer', margin: 0, fontWeight: 700, color: 'var(--accent-green)', fontSize: 'var(--text-sm)' }}>
                    {t('inspector.markObtained')}
                  </label>
                </div>
              ) : listType === 'collection' ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', background: 'var(--surface-2)', padding: '0.6rem 0.9rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-glass)' }}>
                  <input type="checkbox" checked={isTrade === 1} onChange={(e) => setIsTrade(e.target.checked ? 1 : 0)} id="isTrade" style={{ width: '16px', height: '16px', cursor: 'pointer' }} />
                  <label htmlFor="isTrade" style={{ cursor: 'pointer', margin: 0, fontWeight: 700, color: 'var(--text-strong)', fontSize: 'var(--text-sm)' }}>
                    {t('inspector.listedInTrade')}
                  </label>
                </div>
              ) : null}
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', background: missing ? 'var(--surface-3)' : 'var(--surface-2)', padding: '0.6rem 0.9rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-glass)' }}>
                <input type="checkbox" checked={missing} onChange={(e) => setMissing(e.target.checked)} id="isMissing" style={{ width: '16px', height: '16px', cursor: 'pointer' }} />
                <label htmlFor="isMissing" style={{ cursor: 'pointer', margin: 0, fontWeight: 700, color: missing ? 'var(--text-negative)' : 'var(--text-strong)', fontSize: 'var(--text-sm)' }}>
                  {t('inspector.markMissing')}
                </label>
              </div>

              <CardEntryFields
                card={activeCard} reverseCard={reverseCard} onReverseCard={setReverseCard} inventoryType={listType} disabled={writing || localizing}
                game={activeCard.game || activeCard.supertype}
                quantity={q} purchasePrice={purchasePrice} condition={condition} printing={printing} language={language}
                onQuantity={setQ} onPurchasePrice={setPurchasePrice} onCondition={setCondition} onPrinting={setPrinting} onLanguage={handleLanguageChange}
                grader={grader} grade={grade} certNumber={certNumber}
                onGrader={setGrader} onGrade={setGrade} onCertNumber={setCertNumber}
              />

              {/* What this copy is worth, when the card's market price is not it —
                  a slab, a signed card, a misprint. Everything that adds up money
                  (net worth, set totals, the top-valuable list) reads this instead
                  once it is set. Empty means "use the card's price" again. */}
              <div className="form-group">
                <label htmlFor="copy-value">{t('inspector.copyValue')}</label>
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <input
                    id="copy-value"
                    type="number" inputMode="decimal" min="0" step="0.01"
                    className="input-control"
                    style={{ flex: 1 }}
                    value={marketValue}
                    onChange={(e) => setMarketValue(e.target.value)}
                    placeholder={displayPrice > 0 ? formatPrice(displayPrice) : undefined}
                  />
                </div>
                <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: '0.3rem', lineHeight: 1.4 }}>
                  {t('inspector.copyValueHint')}
                </div>
              </div>

              <div className="form-group">
                <label htmlFor="inspector-location">{t('inspector.storageContainer')}</label>
                <select id="inspector-location" className="select-control" value={locationId} disabled={locationsLoading || locationsError} onChange={(e) => setLocationId(e.target.value)}>
                  <option value="">{t('bulk.unassignedPile')}</option>
                  {locationId && !locations.some(loc => String(loc.id) === String(locationId)) && (
                    <option value={locationId}>{card.location_name || t('inspector.currentStorage')}</option>
                  )}
                  {locations.slice().sort((a, b) => a.name.localeCompare(b.name)).map((loc) => (
                    <option key={loc.id} value={loc.id}>{loc.storage_unit_name && `${loc.storage_unit_name} · `}{loc.name} ({loc.type})</option>
                  ))}
                </select>
                {locationsLoading && <p role="status">{t('common.loading')}</p>}
                {locationsError && <div role="alert" style={{ color: 'var(--text-negative)' }}>
                  <p>{t('inspector.errLocations')}</p>
                  <button type="button" className="btn btn-secondary" onClick={() => setLocationsVersion(version => version + 1)}>{t('common.retry')}</button>
                </div>}
              </div>

              <div className="form-group">
                <label htmlFor="inspector-notes">{t('nav.notes')}</label>
                <textarea
                  id="inspector-notes"
                  className="input-control"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder={t('inspector.notesPlaceholder')}
                  rows={3}
                  style={{ resize: 'vertical', fontFamily: 'var(--font-main)' }}
                />
              </div>

              <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.25rem' }}>
                <button type="button" className="btn btn-secondary" onClick={resetDraft} style={{ flex: 1 }}>{t('common.cancel')}</button>
                <button type="submit" className="btn btn-primary" disabled={localizing || writing} aria-busy={localizing || writing} style={{ flex: 2 }}>{t('inspector.saveChanges')}</button>
              </div>
            </form>
          ) : (
            <>
              {/* Specifications Details Grid */}
              <div className="view-section" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '0.6rem 1rem', fontSize: 'var(--text-sm)', overflowWrap: 'anywhere', marginTop: 0, paddingTop: '0.75rem' }}>
                {/* A slab reports its grade where a raw card reports its condition:
                    they answer the same question, and showing 'Near Mint' for a
                    PSA 9 states an opinion the grader already overruled. */}
                {activeCard.grader && activeCard.grader !== 'Raw' ? (
                  <div><span style={{ color: 'var(--text-muted)' }}>{t('inspector.specGrade')}</span> <span style={{ color: 'var(--accent-yellow)', fontWeight: 700 }}>{activeCard.grader}{activeCard.grade != null ? ` ${activeCard.grade}` : ''}</span></div>
                ) : (
                  <div><span style={{ color: 'var(--text-muted)' }}>{t('inspector.specCondition')}</span> <span style={{ color: 'var(--text-strong)', fontWeight: 600 }}>{activeCard.condition}</span></div>
                )}
                {activeCard.cert_number && (
                  <div><span style={{ color: 'var(--text-muted)' }}>{t('inspector.specCert')}</span> <span style={{ color: 'var(--text-strong)', fontWeight: 600 }}>{activeCard.cert_number}</span></div>
                )}
                <div><span style={{ color: 'var(--text-muted)' }}>{t('inspector.specPrinting')}</span> <span style={{ color: 'var(--text-strong)', fontWeight: 600 }}>{finishLabel(activeCard.printing, activeCard.foil_treatment, t)}</span></div>
                <div><span style={{ color: 'var(--text-muted)' }}>{t('inspector.specLanguage')}</span> <span style={{ color: 'var(--text-strong)', fontWeight: 600 }}>{activeCard.language}</span></div>
              </div>

              {/* Storage Container details (clickable to view in storage) */}
              {['collection', 'graveyard'].includes(activeCard.list_type) && (
                <div
                  className="view-section ci-storage-link"
                  onClick={() => onViewStorage?.(activeCard)}
                  role={onViewStorage ? 'button' : undefined}
                  tabIndex={onViewStorage ? 0 : undefined}
                  onKeyDown={(event) => {
                    if (onViewStorage && (event.key === 'Enter' || event.key === ' ')) {
                      event.preventDefault();
                      onViewStorage(activeCard);
                    }
                  }}
                  style={{
                    display: 'flex', alignItems: 'center', gap: '0.5rem',
                    padding: '0.75rem 0', marginTop: 0,
                    fontSize: 'var(--text-sm)', cursor: onViewStorage ? 'pointer' : 'default'
                  }}
                  title={onViewStorage ? t('inspector.viewInStorage') : undefined}
                >
                  <MapPin size={14} style={{ color: 'var(--accent-red)', flexShrink: 0 }} />
                  <div style={{ minWidth: 0, overflowWrap: 'anywhere', flex: 1 }}>
                    <span style={{ color: 'var(--text-muted)' }}>{t('inspector.locationLabel')} </span>
                    <strong style={{ color: 'var(--text-strong)' }}>
                      {activeCard.storage_unit_name && `${activeCard.storage_unit_name} · `}
                      {activeCard.location_name ? `${activeCard.location_name}${activeCard.location_type ? ` (${activeCard.location_type})` : ''}` : t('bulk.unassignedPile')}
                    </strong>
                    {activeCard.location_name && activeCard.compartment_display_label && (
                      <span style={{ color: 'var(--text-secondary)' }}>
                        {` • ${activeCard.compartment_display_label}`}
                        {getSlotNumber(activeCard) !== null ? ` • ${t('wizard.slot', { slot: getSlotNumber(activeCard) })}` : ''}
                      </span>
                    )}
                  </div>
                </div>
              )}
              {activeCard.list_type === 'collection' && (
                <div>
                {activeCard.reverse_card_id && <label>
                  {t('token.deckFace')}
                  <select className="select-control" value={deckFace} disabled={writing} onChange={event => setDeckFace(event.target.value)}>
                    <option value={activeCard.card_id || activeCard.id}>{getCardDisplayName(activeCard.name, activeCard.printed_name)}</option>
                    <option value={activeCard.reverse_card_id}>{activeCard.reverse_printed_name || activeCard.reverse_name}</option>
                  </select>
                </label>}
                <AddToDeckSelect
                  key={deckListVersion}
                  disabled={writing}
                  onAdd={handleAddToDeck}
                  placeholder={t('inspector.addToDeck')}
                  style={{ fontSize: 'var(--text-sm)', padding: '0.5rem', width: '100%' }}
                />
                </div>
              )}

              {activeCard.notes && (
                <div className="view-section" style={{ fontSize: 'var(--text-md)', color: 'var(--text-secondary)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginTop: 0, paddingTop: '0.75rem' }}>
                  {activeCard.notes}
                </div>
              )}

              <div style={{ display: 'grid', gap: '0.5rem', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
                {(activeCard.game === 'mtg' || activeCard.supertype === 'MTG') && ['collection', 'arena'].includes(activeCard.list_type) && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={handleCreateCommanderDeck}
                    disabled={creatingCommanderDeck}
                    style={{ fontSize: 'var(--text-sm)' }}
                  >
                    {creatingCommanderDeck ? t('common.loading') : t('inspector.createCommanderDeck')}
                  </button>
                )}
                {activeCard.list_type === 'graveyard' ? (
                  <>
                    <button type="button" className="btn btn-secondary" onClick={() => handleQuickToggle('list_type', 'collection')}>{t('bulk.restoreToCollection')}</button>
                    <button type="button" className="btn btn-secondary" onClick={() => handleQuickToggle('list_type', 'arena')}>{t('bulk.restoreToArena')}</button>
                  </>
                ) : (
                  <button type="button" className="btn btn-secondary" onClick={() => handleQuickToggle('list_type', 'graveyard')}>{t('bulk.archive')}</button>
                )}
              </div>

              {/* Main Actions Row: Edit Card + Icon buttons for Favorite & Delete */}
              <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.25rem', alignItems: 'center', flexWrap: 'wrap' }}>
                <button className="btn btn-primary" style={{ flex: 1 }} onClick={() => setMode('edit')}>
                  {t('inspector.editCard')}
                </button>

                {activeCard.grader === 'Raw' && (
                  <button type="button" className="btn btn-secondary btn-icon-only" style={{ borderRadius: 'var(--radius-sm)', padding: '0.6rem' }} onClick={handleDuplicate} title={t('inspector.duplicateCard')} aria-label={t('inspector.duplicateCard')}>
                    <Copy size={16} />
                  </button>
                )}

              {activeCard.list_type !== 'collection' && activeCard.list_type !== 'arena' && activeCard.list_type !== 'graveyard' && (
                <button 
                  className="btn btn-secondary" 
                  style={{ backgroundColor: 'var(--surface-2)', color: 'var(--accent-green)', border: '1px solid var(--border-glass)', padding: '0 0.75rem', fontSize: 'var(--text-sm)' }}
                  onClick={() => handleQuickToggle('list_type', 'collection')}
                  title={t('bulk.moveToCollection')}
                >
                  {t('inspector.obtained')}
                </button>
              )}

                <button
                  type="button"
                  className={`btn ${favorite === 1 ? 'btn-primary' : 'btn-secondary'} btn-icon-only`}
                  style={{ borderRadius: 'var(--radius-sm)', padding: '0.6rem', ...(favorite === 1 ? { backgroundColor: 'var(--surface-2)', color: 'var(--accent-yellow)', border: '1px solid var(--border-glass)' } : {}) }}
                  onClick={() => handleQuickToggle('favorite', favorite === 1 ? 0 : 1)}
                  title={t(favorite === 1 ? 'inspector.unfavorite' : 'inspector.favorite')}
                  aria-label={t(favorite === 1 ? 'inspector.unfavorite' : 'inspector.favorite')}
                  aria-pressed={favorite === 1}
                >
                  <Star size={16} fill={favorite === 1 ? 'var(--accent-yellow)' : 'none'} />
                </button>

                <button
                  type="button"
                  className="btn btn-danger btn-icon-only"
                  style={{ borderRadius: 'var(--radius-sm)', padding: '0.6rem' }}
                  onClick={handleDelete}
                  title={t('inspector.deleteCard')}
                  aria-label={t('inspector.deleteCard')}
                >
                  <Trash2 size={16} />
                </button>
              </div>
              <RelatedTokens compact cardIds={[activeCard.card_id || activeCard.id]} inventoryType={activeCard.list_type === 'arena' ? 'arena' : activeCard.list_type === 'graveyard' ? 'graveyard' : 'collection'} onChanged={onUpdate} />

              {/* Price Panel */}
              <div style={{ borderTop: '1px solid var(--border-glass)', borderBottom: '1px solid var(--border-glass)', padding: '0.75rem 0', display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '1rem' }}>
                <div>
                  <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', fontWeight: 700 }}>{t('inspector.marketPrice')}</div>
                  <div style={{ fontSize: 'var(--text-lg)', fontWeight: 800, color: 'var(--accent-yellow)', marginTop: '0.15rem' }}>
                    {marketPriceText(displayPrice, activeCard.price_currency, t)}
                  </div>
                  {/* Provider prices retain their reported currency. */}
                  {displayPrice > 0 && priceSource(activeCard) && (
                    <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: '0.1rem' }}>
                      {t('inspector.priceVia', { source: priceSource(activeCard).name, currency: priceSource(activeCard).currency })}
                    </div>
                  )}
                  {/* Every price source this app has — TCGplayer, Scryfall,
                      Cardmarket — quotes RAW singles. None of them price slabs, and
                      a PSA 10 is worth a multiple of its raw copy. So for a graded
                      copy the number above is either a value set on this copy, or it
                      is the raw price and says so. Inventing a grade multiplier
                      would be worse than either: confidently wrong. */}
                  {activeCard.market_value > 0 ? (
                    <div style={{ fontSize: 'var(--text-sm)', color: 'var(--accent-yellow)', marginTop: '0.1rem', lineHeight: 1.35 }}>
                      {t('inspector.valueFromYou')}
                    </div>
                  ) : displayPrice > 0 && activeCard.grader && activeCard.grader !== 'Raw' && (
                    <div style={{ fontSize: 'var(--text-sm)', color: 'var(--accent-yellow)', marginTop: '0.1rem', lineHeight: 1.35 }}>
                      {t('inspector.priceRawOnly')}
                    </div>
                  )}
                  {/* Printings are priced separately; conditions are not, by anyone
                      Manafolio talks to — TCGplayer, Scryfall and Cardmarket all quote
                      a Near Mint copy. Saying so beats letting a played card show a
                      NM price with nothing to explain it, and beats inventing a
                      condition multiplier, which would be a made-up number wearing
                      the same styling as a real one. */}
                  {displayPrice > 0 && !(activeCard.market_value > 0) && condition && condition !== 'Near Mint' && (
                    <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: '0.1rem', lineHeight: 1.35 }}>
                      {t('inspector.priceNearMintOnly', { condition })}
                    </div>
                  )}
                </div>
                <div>
                  <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', fontWeight: 700 }}>{t('inspector.purchaseValue')}</div>
                  <div style={{ fontSize: 'var(--text-lg)', fontWeight: 800, color: 'var(--text-strong)', marginTop: '0.15rem' }}>
                    {priceText(activeCard.purchase_price)}
                  </div>
                </div>
              </div>

              {/* Marketplace links. "View on TCGplayer" now means the card's own
                  product page and nothing else — it used to fall back to a name
                  search wearing the same label, which for a Japanese printing
                  reliably found nothing.

                  A search is still offered, as its own action with its own words, so
                  the reader can tell which of the two they are about to get. */}
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                {tcgplayerUrl(activeCard) && (
                  <a
                    href={tcgplayerUrl(activeCard)} target="_blank" rel="noopener noreferrer"
                    className="btn btn-secondary"
                    style={{ flex: 1, minWidth: '140px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.35rem', fontSize: 'var(--text-sm)' }}
                  >
                    <ExternalLink size={13} /> {t('inspector.viewOnTcgplayer')}
                  </a>
                )}
                {manapoolUrl(activeCard) && (
                  <a
                    href={manapoolUrl(activeCard)} target="_blank" rel="noopener noreferrer"
                    className="btn btn-secondary"
                    style={{ flex: 1, minWidth: '140px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.35rem', fontSize: 'var(--text-sm)' }}
                  >
                    <ExternalLink size={13} /> Mana Pool
                  </a>
                )}
                {/* Only shown when there is no direct link — as a fallback the reader
                    chooses, not a substitute presented as the real thing. */}
                {!tcgplayerUrl(activeCard) && !manapoolUrl(activeCard) && searchUrl(activeCard) && (
                  <a
                    href={searchUrl(activeCard)} target="_blank" rel="noopener noreferrer"
                    className="btn btn-secondary"
                    style={{ flex: 1, minWidth: '140px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.35rem', fontSize: 'var(--text-sm)' }}
                  >
                    <Search size={13} /> {t('inspector.searchTcgplayer')}
                  </a>
                )}
              </div>
              {noLinkReason(activeCard) && (
                <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', lineHeight: 1.4 }}>
                  {noLinkReason(activeCard)}
                </div>
              )}

              {/* Price History Area Chart */}
              <PriceHistoryChart cardId={activeCard.card_id || activeCard.id} currency={activeCard.price_currency} />

            </>
          )}
        </div>
      </fieldset>
      {reversePrompt}

      {zoomCard && (
        <CardImageZoom card={zoomCard} onClose={() => setZoomCard(null)} />
      )}
    </dialog>
  );
}

function StoredEntryStatus({ card }) {
  const { t } = useT();
  return <span className="stored-entry-status">
    {card.deck_allocations?.length ? card.deck_allocations.map(deck => (
      <span key={`${deck.deck_id}:${deck.checked_out}`} className="card-deck-status-summary">
        {t(deck.checked_out ? 'deck.inPlay' : 'deck.pulled')}: {deck.name}
      </span>
    )) : <CardDeckStatus card={card} />}
    {!!card.missing && <span className="card-missing-status">{card.quantity > 1
      ? t('inspector.missingCount', { count: card.quantity, total: card.quantity })
      : t('inspector.missing')}</span>}
  </span>;
}

function CardInspectorSelection(props) {
  const { t } = useT();
  const titleId = useId();
  const descriptionId = useId();
  const entries = props.card.stack_entries?.toSorted((a, b) => (getSlotNumber(a) ?? Infinity) - (getSlotNumber(b) ?? Infinity));
  const [selectedEntry, setSelectedEntry] = useState(null);
  const card = selectedEntry || (entries?.length === 1 ? entries[0] : !entries?.length ? props.card : null);
  if (card) return <CardInspectorContent key={card.entry_id || card.id} {...props} card={card} />;

  return (
    <Modal onClose={props.onClose} returnFocus={props.returnFocusRef.current} aria-labelledby={titleId} aria-describedby={descriptionId}>
      <div className="glass-panel" style={{ width: 'min(36rem, 100%)', maxHeight: '85dvh', overflowY: 'auto', padding: '1.5rem' }}>
        <h2 id={titleId}>{t('inspector.chooseEntry')}</h2>
        <p>{getCardDisplayName(props.card.name, props.card.printed_name)}</p>
        <p id={descriptionId}>{t('inspector.chooseEntryHint')}</p>
        <div className="stored-entry-choices" style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', margin: '1rem 0' }}>
          {entries.map(entry => (
            <button key={entry.entry_id || entry.id} type="button" className="btn btn-secondary" onClick={() => setSelectedEntry(entry)} style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', whiteSpace: 'normal', overflowWrap: 'anywhere', textAlign: 'start', padding: '0.75rem' }}>
              <span>{finishLabel(entry.printing, entry.foil_treatment, t)} · {entry.condition || 'Near Mint'} · {entry.language || 'English'} · ×{entry.quantity ?? 1}</span>
              <span>{[entry.storage_unit_name, entry.location_name || (entry.location_id ? t('inspector.currentStorage') : t('bulk.unassignedPile')), entry.compartment_name, entry.position != null && getSlotNumber(entry) != null ? t('stocktake.slot', { slot: getSlotNumber(entry) }) : null].filter(Boolean).join(' · ')}</span>
              <StoredEntryStatus card={entry} />
            </button>
          ))}
        </div>
        <button type="button" className="btn btn-secondary" onClick={props.onClose}>{t('common.cancel')}</button>
      </div>
    </Modal>
  );
}

export default function CardInspectorModal({ cards = [], onNavigate, ...props }) {
  const returnFocusRef = useRef(null);
  const closeHandlerRef = useRef(null);
  const isOpen = !!props.card;
  useLayoutEffect(() => {
    returnFocusRef.current = isOpen ? document.activeElement : null;
  }, [isOpen]);
  // Card changes reset drafts, but must not pop/push the dialog's history entry.
  useBackGuard(isOpen, () => closeHandlerRef.current ? closeHandlerRef.current() : props.onClose?.());
  const index = props.card ? cards.findIndex(card => (card.entry_id || card.id) === (props.card.entry_id || props.card.id)) : -1;
  // No entry controls or draft exist until an aggregate member is chosen.
  return props.card ? <CardInspectorSelection key={props.card.entry_id || props.card.id} {...props}
    returnFocusRef={returnFocusRef}
    closeHandlerRef={closeHandlerRef}
    onNavigate={onNavigate}
    previousCard={index > 0 ? cards[index - 1] : null}
    nextCard={index >= 0 ? cards[index + 1] : null}
  /> : null;
}
