import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { DndContext, DragOverlay, MouseSensor, useSensor, useSensors, useDraggable, useDroppable, pointerWithin } from '@dnd-kit/core';
import { Plus, Minus, Trash2, X, Settings, RefreshCw, Lock, BookOpen, Box, LayoutGrid, List, MousePointerClick, ChevronDown, ChevronUp, ChevronLeft, ChevronRight, Edit3, Download, Search, SlidersHorizontal, Layers, Check, ClipboardCheck } from 'lucide-react';
import { sortCardsByOrder, COLOR_ORDER, colorCategory } from '../utils/cardSort';
import { priceText } from '../utils/formatPrice';
import { finishLabel, getFoilOverlayClass, getPrintingBadgeLabel, getPrintingBadgeStyle } from '../utils/cardPrinting';
import { getCardRarityBorder, getRarityBadgeStyle, getRarityBadgeLabel } from '../utils/cardRarity';
import CardInspectorModal from './CardInspectorModal';
import AddToDeckSelect from './AddToDeckSelect';
import { useMultiSelect } from '../utils/useMultiSelect';
import { isBinderType as computeIsBinder, binderSpread, MTG_FORMATS, containerTypeKey } from '../utils/cardOptions';
import { displayName } from '../utils/languages';
import { getSlotNumber } from '../utils/getSlotNumber';
import CompartmentView, { FocusedCardInfo, getSortCategories } from './CompartmentView';
import { SortBuilder, FilterBuilder } from './SortFilterBuilder';
import CreateContainerModal from './CreateContainerModal';
import CardImage from './CardImage';
import CardDeckStatus from './CardDeckStatus';
import { useBackGuard } from '../utils/useBackGuard';
import { useT } from '../utils/i18n';
import Modal from './Modal';
import StorageUnitDialog, { StorageUnitSelect } from './StorageUnitDialog';
import { prepareStorageImage } from '../utils/prepareImage';
import StocktakeDialog from './StocktakeDialog';
import ContainerLabel from './ContainerLabel';
import { isMtgToken, reverseFace } from '../utils/tokenFaces';
import './LocationManager.css';

async function checkStorageResponse(response, fallback) {
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || fallback);
  }
}

function GalleryCover({ cover }) {
  return <div className="storage-gallery-cover">
    {cover
      ? <CardImage card={cover} src={cover.image_url.replace(/^(https:\/\/cards\.scryfall\.io\/)(?:small|normal|large|png)\/([^?]+)(.*)$/, (_, host, path, query) => `${host}art_crop/${path.replace(/\.png$/, '.jpg')}${query}`)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
      : <Layers size={56} aria-hidden="true" style={{ color: 'var(--text-muted)' }} />}
  </div>;
}

const MANA_SYMBOLS = [
  ['W', 'White', -475], ['U', 'Blue', -370], ['B', 'Black', -265],
  ['R', 'Red', -160], ['G', 'Green', -55], ['C', 'Colorless', null],
];

const CONTAINER_LIST_SORTS = {
  'name-asc': [{ by: 'name', dir: 'asc' }, { by: 'number', dir: 'asc' }],
  'name-desc': [{ by: 'name', dir: 'desc' }],
  'price-desc': [{ by: 'price', dir: 'desc' }],
  'price-asc': [{ by: 'price', dir: 'asc' }],
  'set-asc': [{ by: 'set_name', dir: 'asc' }, { by: 'name', dir: 'asc' }],
  'type-asc': [{ by: 'type', dir: 'asc' }, { by: 'name', dir: 'asc' }],
  'rarity-desc': [{ by: 'rarity', dir: 'desc' }, { by: 'name', dir: 'asc' }]
};

// An Unsorted-queue card that can be dragged into a binder pocket. Split in two
// so the hook only mounts when dragging is on — the queue also renders for
// auto-sorted and locked containers, where there is nothing to drag to.
// MouseSensor activates on mousedown, while hold-to-select listens on
// pointerdown, so both sets of listeners can be spread onto the same element.
function ActiveDraggable({ entryId, card, style, children, ...divProps }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: entryId, data: { card } });
  return (
    <button
      type="button"
      ref={setNodeRef}
      style={{ ...style, cursor: 'grab', ...(isDragging ? { opacity: 0.4 } : {}) }}
      {...attributes}
      {...listeners}
      {...divProps}
    >
      {children}
    </button>
  );
}

function DraggableCard({ enabled, entryId, card, children, ...divProps }) {
  if (!enabled) return <button type="button" {...divProps}>{children}</button>;
  return <ActiveDraggable entryId={entryId} card={card} {...divProps}>{children}</ActiveDraggable>;
}

// The Unsorted queue as a drop target, so a filed card can be dragged back OUT
// of the binder. Without it the queue is one-way: cards go in by drag and only
// come back by opening the card and clearing its container.
function UnsortedDropZone({ enabled, children }) {
  const { setNodeRef, isOver } = useDroppable({ id: 'unsorted-queue' });
  if (!enabled) return <>{children}</>;
  return (
    <div
      ref={setNodeRef}
      style={{
        // An empty queue is exactly when you most want to drag a card out of the
        // binder, and an empty div is nothing to aim at — so it keeps a target
        // worth of height whether or not there is anything in it.
        minHeight: '90px',
        borderRadius: 'var(--radius-sm)',
        ...(isOver ? { outline: '3px solid var(--accent-green)', outlineOffset: '-3px' } : {}),
      }}
    >
      {children}
    </div>
  );
}

function ContainerImportReview({ report, onClose, onMove, movingItem, expanded, onExpandedChange }) {
  const { t } = useT();
  const importFinish = (printing) => printing === 'Any' ? t('loc.importAnyFinish') : printing === 'Normal' ? t('loc.importNormal') : printing === 'Holofoil' ? t('loc.importFoil') : printing;
  const cellStyle = { padding: '0.6rem', verticalAlign: 'top', textAlign: 'left', borderBottom: '1px solid var(--border-glass)' };

  return (
    <dialog className="dialog-panel-spacing" ref={element => { if (element && !element.open) { element.showModal(); element.querySelector('h2').focus(); } }} onCancel={onClose} aria-labelledby="container-import-review-title" style={{ margin: 'auto', width: 'min(1000px, 94vw)', maxHeight: '90dvh', overflowY: 'auto', background: 'var(--bg-secondary)', color: 'var(--text-strong)', border: '1px solid var(--border-glass)', borderRadius: 'var(--radius-sm)' }}>
      <h2 id="container-import-review-title" tabIndex={-1} style={{ marginTop: 0 }}>{t('loc.importReview')}</h2>
      <p style={{ overflowWrap: 'anywhere' }}>{report.name}</p>
      {report.error && <p role="alert" style={{ color: 'var(--text-negative)' }}>{report.error}</p>}
      <p aria-live="polite">{t('loc.importTotals', { requested: report.requested, moved: report.count, unmoved: report.missing })}</p>
      <details open={expanded} onToggle={event => onExpandedChange(event.currentTarget.open)}>
        <summary style={{ cursor: 'pointer', color: 'var(--text-strong)', marginTop: '0.75rem' }}>{t('loc.importFullSummary')}</summary>
      <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>{t('loc.importPolicy')}</p>
      <div tabIndex={0} role="region" aria-label={t('loc.importReview')} style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
          <thead>
            <tr>
              {['importCard', 'importRequested', 'importMoved', 'importUnmoved', 'importLocations', 'importMove'].map(key => <th key={key} scope="col" style={cellStyle}>{t(`loc.${key}`)}</th>)}
            </tr>
          </thead>
          <tbody>
            {report.items.map((item, index) => (
              <tr key={item.card_id ? `${item.card_id}:${item.printing}` : `unresolved:${index}`}>
                <th scope="row" style={{ ...cellStyle, minWidth: '160px', overflowWrap: 'anywhere' }}>
                  {item.name}
                  <div style={{ color: 'var(--text-secondary)', fontWeight: 400 }}>{item.set_code?.toUpperCase()} · #{item.collector_number} · {importFinish(item.printing)}</div>
                </th>
                <td style={cellStyle}>{item.requested}</td>
                <td style={cellStyle}>
                  {item.moved}
                  {item.moved > 0 && item.moved_finishes.map(finish => (
                    <div key={finish.printing} style={{ color: 'var(--text-secondary)' }}>{finish.quantity}× {importFinish(finish.printing)}</div>
                  ))}
                </td>
                <td style={cellStyle}>{item.unmoved}</td>
                <td style={{ ...cellStyle, minWidth: '220px' }}>
                  {item.status === 'unresolved' ? t('loc.importUnresolved') : item.locations.length === 0 ? t('loc.importNoOtherCopies') : (
                    <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: '0.5rem' }}>
                      {item.locations.map((location, locationIndex) => (
                        <li key={locationIndex} style={{ overflowWrap: 'anywhere' }}>
                          <strong>{location.quantity}× {location.storage_unit_name && `${location.storage_unit_name} · `}{location.location_id == null ? t('loc.importUnsorted') : location.location_name}</strong>
                          <div style={{ color: 'var(--text-secondary)' }}>
                            {location.list_type === 'collection' ? t('dash.physical') : location.list_type === 'arena' ? t('collection.arena') : location.list_type === 'wishlist' ? t('collection.wishlist') : location.list_type === 'graveyard' ? t('collection.graveyard') : location.list_type}
                            {' · '}{importFinish(location.printing)}
                            {!!location.missing && <> · {t('inspector.missing')}</>}
                            {item.printing !== 'Any' && location.printing !== item.printing && <> · {t('loc.importDifferentFinish')}</>}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </td>
                <td style={cellStyle}>
                  {report.id && item.card_id && item.unmoved > 0 && (
                    <div>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={!!movingItem || !item.movable}
                        aria-label={t('loc.importMoveCard', { name: item.name, finish: importFinish(item.printing) })}
                        aria-describedby={!item.movable ? `container-import-unmovable-${index}` : undefined}
                        onClick={() => onMove(item)}
                      >
                        {movingItem?.card_id === item.card_id && movingItem?.printing === item.printing ? t('loc.importMoving') : t('loc.importMove')}
                      </button>
                      {!item.movable && <div id={`container-import-unmovable-${index}`} style={{ color: 'var(--text-secondary)', marginTop: '0.25rem' }}>{t('loc.importNoMovable')}</div>}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      </details>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '1rem' }}>
        <button type="button" autoFocus className="btn btn-primary" onClick={onClose}>{t('common.close')}</button>
      </div>
    </dialog>
  );
}

function slotSummary(occupied, t) {
  const ranges = [];
  for (const range of occupied.sort((a, b) => a[0] - b[0])) {
    const previous = ranges.at(-1);
    if (previous && range[0] <= previous[1] + 1) previous[1] = Math.max(previous[1], range[1]);
    else ranges.push(range);
  }
  if (ranges.length === 1 && ranges[0][0] === ranges[0][1]) return t('loc.slotNumber', { n: ranges[0][0] });
  return t('loc.slotRanges', { slots: ranges.map(([first, last]) => first === last ? first : `${first} - ${last}`).join(', ') });
}

function LocationManager({ statsTrigger, onUpdate, showToast, selectedLocationId, setSelectedLocationId, focusEntryId, inventoryType = 'collection', onInventoryTypeChange, onOpenDeck }) {
  const { t, locale } = useT();
  const isArchive = inventoryType === 'graveyard';
  const [locationData, setLocationData] = useState({ inventoryType: null, items: [] });
  const [locationStatus, setLocationStatus] = useState({ inventoryType, loading: true, error: false });
  const locationsRequest = useRef(0);
  const inventoryRef = useRef(inventoryType);
  inventoryRef.current = inventoryType;
  const locationsReady = locationData.inventoryType === inventoryType;
  const locations = useMemo(() => locationsReady ? locationData.items : [], [locationData, locationsReady]);
  const locationsLoading = locationStatus.inventoryType !== inventoryType || locationStatus.loading;
  const locationsError = locationStatus.inventoryType === inventoryType && locationStatus.error;
  const [activeLocationId, setActiveLocationId] = useState(null);
  const [compartmentData, setCompartmentData] = useState({ locationId: null, inventoryType, items: [] });
  const [compartmentStatus, setCompartmentStatus] = useState({ locationId: null, inventoryType, loading: false, error: false });
  const compartmentsLoading = compartmentStatus.locationId !== activeLocationId || compartmentStatus.inventoryType !== inventoryType || compartmentStatus.loading;
  const compartmentsError = compartmentStatus.locationId === activeLocationId && compartmentStatus.inventoryType === inventoryType && compartmentStatus.error;
  const compartmentsRequest = useRef(0);
  const activeLocationRef = useRef(activeLocationId);
  activeLocationRef.current = activeLocationId;
  const compartments = useMemo(() => compartmentData.locationId === activeLocationId && compartmentData.inventoryType === inventoryType ? compartmentData.items : [], [compartmentData, activeLocationId, inventoryType]);
  const [allCards, setAllCards] = useState([]);
  const [loadedCardsKey, setLoadedCardsKey] = useState(null);
  const [cardsError, setCardsError] = useState(false);
  const cardsRequest = useRef(0);
  const containerMenuButton = useRef(null);
  const [labelContainer, setLabelContainer] = useState(null);
  const cardsKey = inventoryType;
  const cardsReady = loadedCardsKey === cardsKey;
  const [setsList, setSetsList] = useState([]);
  const [showGallery, setShowGallery] = useState(true);
  const galleryOrigin = useRef(null);
  const openWorkspace = id => {
    galleryOrigin.current = id ?? 'unsorted';
    setActiveLocationId(id);
    setShowGallery(false);
  };
  // Stable refs run when the destination mounts, not when its data refreshes.
  const focusWorkspace = useCallback(title => {
    if (!title || (focusEntryId && !galleryOrigin.current)) return;
    title.focus({ preventScroll: true });
    title.scrollIntoView({ block: 'start' });
  }, [focusEntryId]);
  const restoreGalleryFocus = useCallback(gallery => {
    if (!gallery || !galleryOrigin.current) return;
    const trigger = gallery.querySelector(`[data-open-location="${galleryOrigin.current}"]`) || gallery.querySelector('h1');
    galleryOrigin.current = null;
    trigger.focus({ preventScroll: true });
    trigger.scrollIntoView({ block: 'nearest' });
  }, []);
  const returnToGallery = () => {
    if (storage.bulkPending) return false;
    storage.exitSelectMode();
    setActiveLocationId(null);
    setShowGallery(true);
  };
  useBackGuard(!showGallery, returnToGallery);
  const [gallerySearch, setGallerySearch] = useState('');
  const [gallerySort, setGallerySort] = useState('name-asc');
  const [storageUnits, setStorageUnits] = useState([]);
  const [unitsLoading, setUnitsLoading] = useState(true);
  const [unitsError, setUnitsError] = useState(false);
  const [unitFilter, setUnitFilter] = useState('all');
  const [unitDraft, setUnitDraft] = useState(null);
  const [storageUnitDraft, setStorageUnitDraft] = useState(null);
  const unitsRequest = useRef(0);
  const ungroupedButton = useRef(null);
  const unitNavigationSelect = useRef(null);
  const fetchStorageUnits = useCallback(async () => {
    const request = ++unitsRequest.current;
    setUnitsLoading(true);
    setUnitsError(false);
    try {
      const response = await fetch('/api/storage-units');
      if (!response.ok) throw new Error('Storage units unavailable');
      const data = await response.json();
      if (request === unitsRequest.current) setStorageUnits(data);
    } catch {
      if (request === unitsRequest.current) setUnitsError(true);
    } finally {
      if (request === unitsRequest.current) setUnitsLoading(false);
    }
  }, []);
  useEffect(() => {
    const requests = unitsRequest;
    fetchStorageUnits();
    return () => { requests.current++; };
  }, [fetchStorageUnits, statsTrigger]);
  const [coverLocation, setCoverLocation] = useState(null);
  const [savingCover, setSavingCover] = useState(false);
  const [unitCoverChoices, setUnitCoverChoices] = useState([]);
  const [coverLoading, setCoverLoading] = useState(false);
  const [coverError, setCoverError] = useState('');
  const [coverRetry, setCoverRetry] = useState(0);
  const closeCover = () => {
    if (savingCover) return false;
    setCoverLocation(null);
  };
  useBackGuard(!!coverLocation, closeCover);
  useEffect(() => {
    setCoverError('');
    if (!coverLocation?.isUnit) return;
    let cancelled = false;
    setCoverLoading(true);
    setUnitCoverChoices([]);
    fetch(`/api/storage-units/${coverLocation.id}/cover-choices`)
      .then(response => {
        if (!response.ok) throw new Error('Cover choices unavailable');
        return response.json();
      })
      .then(choices => { if (!cancelled) setUnitCoverChoices(choices); })
      .catch(() => { if (!cancelled) setCoverError(t('storageUnit.coverLoadError')); })
      .finally(() => { if (!cancelled) setCoverLoading(false); });
    return () => { cancelled = true; };
  }, [coverLocation, coverRetry, t]);
  const coverChoices = useMemo(() => coverLocation?.isUnit ? unitCoverChoices : [...new Map(allCards
    .filter(card => card.location_id === coverLocation?.id && card.image_url)
    .map(card => [card.card_id, card])).values()], [allCards, coverLocation, unitCoverChoices]);
  const typeName = useCallback(type => {
    const key = containerTypeKey(type);
    return key ? t(`container.type.${key}`) : type;
  }, [t]);
  const galleryLocations = useMemo(() => locations
    .filter(location => unitFilter === 'all' || (unitFilter === 'none' ? location.storage_unit_id == null : location.storage_unit_id === Number(unitFilter)))
    .filter(location => !gallerySearch || `${location.name} ${location.type} ${typeName(location.type)}`.toLowerCase().includes(gallerySearch.toLowerCase()))
    .sort((a, b) => gallerySort === 'qty-desc'
      ? (b.total_cards || 0) - (a.total_cards || 0) || a.name.localeCompare(b.name)
      : a.name.localeCompare(b.name)), [locations, gallerySearch, gallerySort, unitFilter, typeName]);

  useEffect(() => {
    fetch('/api/sets')
      .then(res => res.json())
      .then(data => setSetsList(data))
      .catch(err => console.error(err));
  }, []);


  const [showCreate, setShowCreate] = useState(false);
  const [containerDeckDraft, setContainerDeckDraft] = useState(null);
  const [creatingContainerDeck, setCreatingContainerDeck] = useState(false);
  const [containerDeckError, setContainerDeckError] = useState('');
  const containerDeckBusy = useRef(false);
  const closeContainerDeck = () => {
    if (!containerDeckBusy.current) setContainerDeckDraft(null);
  };
  useBackGuard(!!containerDeckDraft, closeContainerDeck);
  const containerImportInput = useRef(null);
  const containerImportBusy = useRef(false);
  const [importingContainer, setImportingContainer] = useState(false);
  const [containerImportReport, setContainerImportReport] = useState(null);
  const [containerImportExpanded, setContainerImportExpanded] = useState(false);
  const [containerImportMovingItem, setContainerImportMovingItem] = useState(null);
  const containerImportMoveBusy = useRef(false);
  const containerTransferBusy = useRef(false);
  const [transferringContainer, setTransferringContainer] = useState(false);

  const [capacityUpdatePending, setCapacityUpdatePending] = useState(null);
  const [capacitySaving, setCapacitySaving] = useState(false);
  const [capacityError, setCapacityError] = useState('');
  const [renameFailure, setRenameFailure] = useState(null);
  const cancelCapacityUpdate = () => {
    if (capacitySaving) return false;
    const input = capacityUpdatePending?.returnFocus;
    if (input) input.value = input.defaultValue;
    setCapacityUpdatePending(null);
  };
  const [showKebabMenu, setShowKebabMenu] = useState(false);
  const [showRulesModal, setShowRulesModal] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [stocktakeLocation, setStocktakeLocation] = useState(null);
  const [sortDraft, setSortDraft] = useState([]);
  const [filterDraft, setFilterDraft] = useState([]);
  const [nameDraft, setNameDraft] = useState('');
  const [typeDraft, setTypeDraft] = useState('');
  const [sleevedDraft, setSleevedDraft] = useState(0);
  const [capacityDraft, setCapacityDraft] = useState('');
  const [countDraft, setCountDraft] = useState('');
  const [stackingDraft, setStackingDraft] = useState(false);

  const [inspectorCard, setInspectorCard] = useState(null);

  // Binder "sorting renumbers pockets" heads-up: dismissible, and stays dismissed
  // across sessions so it doesn't permanently occupy screen space.
  const [binderTipDismissed, setBinderTipDismissed] = useState(
    () => localStorage.getItem('manafolio_binder_tip_dismissed') === '1'
  );
  const dismissBinderTip = () => {
    localStorage.setItem('manafolio_binder_tip_dismissed', '1');
    setBinderTipDismissed(true);
  };

  // Per-compartment filing-rule editor.
  const [rulesComp, setRulesComp] = useState(null);
  useBackGuard(!!rulesComp, () => setRulesComp(null));
  useBackGuard(showRulesModal, () => savingSettings ? false : setShowRulesModal(false));
  useBackGuard(!!capacityUpdatePending, cancelCapacityUpdate);
  const [compRuleDraft, setCompRuleDraft] = useState([]);

  const [unsortedFilters, setUnsortedFilters] = useState({ search: '', set: '', type: '', color: '', rarity: '', condition: '', printing: '', language: '', deckStatus: '' });
  const [showUnsortedFilters, setShowUnsortedFilters] = useState(false);
  const [unsortedSort, setUnsortedSort] = useState('scanned-desc');
  const [unsortedViewMode, setUnsortedViewMode] = useState('grid'); // 'grid' | 'detail'
  const [containerViewMode, setContainerViewMode] = useState(() => localStorage.getItem('storage_default_view') || 'list'); // 'layout' | 'list'
  const [containerCardScale, setContainerCardScale] = useState(() => {
    const scale = Number(localStorage.getItem('card_default_scale'));
    return scale >= 0.6 && scale <= 2.5 ? scale : 1.5;
  });
  const [unsortedBulkLocation, setUnsortedBulkLocation] = useState('');
  const [showContainerFilters, setShowContainerFilters] = useState(false);
  const [containerFilters, setContainerFilters] = useState({ search: '', set: '', type: '', color: '', rarity: '', condition: '', printing: '', language: '', deckStatus: '' });
  const [containerSortBy, setContainerSortBy] = useState('storage');
  const [stackContainerCards, setStackContainerCards] = useState(true);
  const [stackContainerByCondition, setStackContainerByCondition] = useState(false);
  const [stackContainerByPrinting, setStackContainerByPrinting] = useState(true);

  const {
    selectMode: unsortedSelectMode,
    setSelectMode: setUnsortedSelectMode,
    selectedIds: unsortedSelectedIds,
    setSelectedIds: setUnsortedSelectedIds,
    toggleSelect: toggleUnsortedSelect,
    clearSelection: clearUnsortedSelection,
    exitSelectMode: exitUnsortedSelectMode,
    pressHandlers: unsortedPressHandlers,
    longPressFired: unsortedLongPressFired,
    runBulk: runUnsortedBulk,
  } = useMultiSelect({
    showToast,
    onChanged: () => {
      onUpdate && onUpdate();
      refreshAll();
    }
  });

  // Multi-select over cards inside the open container. A locked container blocks
  // arming and bulk actions (guard); a successful action exits select mode.
  const storage = useMultiSelect({
    showToast,
    guard: () => selectedLoc?.locked ? t('loc.lockedSelectHint') : null,
    onChanged: () => { storage.exitSelectMode(); refreshAll(); onUpdate(); },
  });

  const activateUnsortedCard = (card) => {
    if (unsortedLongPressFired.current) return;
    if (moveMode) {
      handlePickCard(card.entry_id);
      return;
    }
    if (unsortedSelectMode) {
      toggleUnsortedSelect(card.entry_id);
      return;
    }
    setInspectorCard(card);
  };

  const [activePageIndex, setActivePageIndex] = useState(0);
  const [binderActiveEntryId, setBinderActiveEntryId] = useState(null);
  const [isMobile, setIsMobile] = useState(window.innerWidth <= 768);
  const [isStacked, setIsStacked] = useState(window.innerWidth <= 1024);

  const [filingMode, setFilingMode] = useState(false);
  const [filingQueue, setFilingQueue] = useState([]);
  const [filingIndex, setFilingIndex] = useState(0);
  // Collapse the mobile filing bar to a slim strip so it stops covering the binder.
  const [filingBarCollapsed, setFilingBarCollapsed] = useState(false);

  useBackGuard(filingMode, () => { setFilingMode(false); refreshAll(); });

  // Manual tap-to-place ("Arrange"), custom-order containers only. Pick a card
  // (unsorted or in-container), then tap a slot to place/swap it.
  const [moveMode, setMoveMode] = useState(false);
  const [pickedEntryId, setPickedEntryId] = useState(null);

  // The recommended slot for the card currently under review in filing mode —
  // drives the ghost preview shown in the container view.
  const currentRecSpot = filingMode ? (filingQueue[filingIndex]?.recommended || null) : null;
  const recCard = filingMode && filingQueue[filingIndex]?.recommended ? filingQueue[filingIndex].entry : null;

  // Declared here (not lower) because the filing-mode effect below reads
  // isBinderType in its dependency array, which is evaluated during render —
  // a lower `const` would be in the temporal dead zone at that point.
  const selectedLoc = locations.find(l => l.id === activeLocationId);
  const containerTransferLocked = !!selectedLoc?.locked || compartments.some(compartment => compartment.locked);
  const isBinderType = computeIsBinder(selectedLoc?.type);
  const isCustom = selectedLoc?.sort_order === 'custom';

  useEffect(() => {
    if (filingMode && filingQueue[filingIndex]?.recommended) {
      const rec = filingQueue[filingIndex].recommended;
      // Switch containers before snapping to the recommended slot.
      if (rec.location_id && rec.location_id !== activeLocationId) {
        setActiveLocationId(rec.location_id);
        return;
      }
      if (isBinderType) {
        const compIdx = compartments.findIndex(c => c.id === rec.compartment_id);
        if (compIdx !== -1) setActivePageIndex(compIdx);
      } else {
        setActiveCompartmentId(rec.compartment_id);
      }
      
      let attempts = 0;
      const tryScroll = () => {
        const el = document.getElementById('recommended-spot');
        if (el) {
          if (isBinderType) {
            el.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'nearest' });
          }
          el.classList.remove('flash-highlight');
          void el.offsetWidth;
          el.classList.add('flash-highlight');
        } else if (attempts < 10) {
          attempts++;
          setTimeout(tryScroll, 100);
        }
      };
      tryScroll();
    }
  }, [filingMode, filingIndex, filingQueue, compartments, isBinderType, activeLocationId]);
  const touchStartRef = useRef({ x: 0, y: 0 });
  const focusNavRef = useRef(null); // focusEntryId already navigated to (run-once guard)

  const [activeCompartmentId, setActiveCompartmentId] = useState(null);

  const handleTouchStart = (e) => {
    if (!e.changedTouches || !e.changedTouches[0]) return;
    touchStartRef.current = {
      x: e.changedTouches[0].clientX,
      y: e.changedTouches[0].clientY
    };
  };

  const handleTouchEnd = (e) => {
    if (!e.changedTouches || !e.changedTouches[0]) return;
    const endX = e.changedTouches[0].clientX;
    const endY = e.changedTouches[0].clientY;
    const diffX = touchStartRef.current.x - endX;
    const diffY = touchStartRef.current.y - endY;
    if (Math.abs(diffX) > 35 && Math.abs(diffX) > Math.abs(diffY)) {
      if (diffX > 0) {
        setActivePageIndex(prev => Math.min(compartments.length - 1, prev + 1));
      } else {
        setActivePageIndex(prev => Math.max(0, prev - 1));
      }
    }
  };

  useEffect(() => {
    const handleResize = () => { setIsMobile(window.innerWidth <= 768); setIsStacked(window.innerWidth <= 1024); };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  useEffect(() => {
    setActiveCompartmentId(null);
    setActivePageIndex(0);
    setBinderActiveEntryId(null);
    setFilingQueue([]);
    setFilingMode(false);
    storage.exitSelectMode();
    setMoveMode(false);
    setPickedEntryId(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeLocationId]);

  useEffect(() => {
    if (compartments.length > 0) {
      const exists = compartments.some(c => c.id === activeCompartmentId);
      if (!exists) {
        setActiveCompartmentId(compartments[0].id);
      }
    } else {
      setActiveCompartmentId(null);
    }
  }, [compartments, activeCompartmentId]);

  useEffect(() => {
    if (activePageIndex >= compartments.length && compartments.length > 0) {
      setActivePageIndex(compartments.length - 1);
    }
  }, [compartments.length, activePageIndex]);

  const fetchLocations = useCallback(async () => {
    if (inventoryRef.current !== inventoryType) return;
    const request = ++locationsRequest.current;
    setLocationStatus({ inventoryType, loading: true, error: false });
    try {
      const res = await fetch(`/api/locations?inventory_type=${inventoryType}`);
      if (!res.ok) throw new Error('Failed to load storage');
      const items = await res.json();
      if (request === locationsRequest.current && inventoryRef.current === inventoryType) {
        setLocationData({ inventoryType, items });
        setLocationStatus({ inventoryType, loading: false, error: false });
      }
    } catch (err) {
      console.error(err);
      if (request === locationsRequest.current && inventoryRef.current === inventoryType) {
        setLocationStatus({ inventoryType, loading: false, error: true });
      }
    }
  }, [inventoryType]);

  const fetchAllCards = useCallback(async () => {
    const request = ++cardsRequest.current;
    setCardsError(false);
    try {
      const res = await fetch(`/api/collection?list_type=${inventoryType}`);
      if (!res.ok) throw new Error('Failed to load collection cards');
      const cards = await res.json();
      if (request === cardsRequest.current) {
        setAllCards(cards);
        setLoadedCardsKey(cardsKey);
      }
    } catch (err) {
      console.error(err);
      if (request === cardsRequest.current) setCardsError(true);
    }
  }, [inventoryType, cardsKey]);

  const fetchCompartments = useCallback(async (locId) => {
    if (activeLocationRef.current !== locId || inventoryRef.current !== inventoryType) return;
    const request = ++compartmentsRequest.current;
    setCompartmentStatus({ locationId: locId, inventoryType, loading: !!locId, error: false });
    if (!locId) {
      setCompartmentData({ locationId: locId, inventoryType, items: [] });
      return;
    }
    try {
      const res = await fetch(`/api/locations/${locId}/compartments`);
      if (!res.ok) throw new Error('Failed to load compartments');
      const items = await res.json();
      if (request === compartmentsRequest.current && activeLocationRef.current === locId && inventoryRef.current === inventoryType) {
        setCompartmentData({ locationId: locId, inventoryType, items });
        setCompartmentStatus({ locationId: locId, inventoryType, loading: false, error: false });
        return items;
      }
    } catch (err) {
      console.error(err);
      if (request === compartmentsRequest.current && activeLocationRef.current === locId && inventoryRef.current === inventoryType) {
        setCompartmentStatus({ locationId: locId, inventoryType, loading: false, error: true });
      }
    }
  }, [inventoryType]);

  // The gallery uses summary covers; workspace rules and filing need the full
  // inventory, including the unassigned queue (the API only scopes compartments).
  const needsCards = !showGallery || showCreate || (!!coverLocation && !coverLocation.isUnit)
    || (!!focusEntryId && focusNavRef.current !== focusEntryId);

  const refreshAll = async () => {
    if (!needsCards) {
      cardsRequest.current++;
      setLoadedCardsKey(null);
    }
    await Promise.all([fetchLocations(), needsCards ? fetchAllCards() : null]);
    if (activeLocationId) await fetchCompartments(activeLocationId);
  };

  useEffect(() => {
    const requests = locationsRequest;
    fetchLocations();
    return () => { requests.current++; };
  }, [statsTrigger, fetchLocations]);

  useEffect(() => {
    if (needsCards && !cardsReady) fetchAllCards();
  }, [needsCards, cardsReady, fetchAllCards]);

  useEffect(() => {
    const requests = compartmentsRequest;
    fetchCompartments(activeLocationId);
    return () => { requests.current++; };
  }, [activeLocationId, statsTrigger, fetchCompartments]);

  useEffect(() => {
    if (selectedLocationId) {
      setShowGallery(false);
      setActiveLocationId(selectedLocationId === 'unsorted' || selectedLocationId === 'unassigned' ? null : selectedLocationId);
      setSelectedLocationId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedLocationId]);

  useEffect(() => {
    if (!focusEntryId || !cardsReady || allCards.length === 0) return;
    const targetCard = allCards.find(c => (c.entry_id || c.id) === focusEntryId);
    if (!targetCard) return;

    // Navigate to the card's location ONCE per focus request. Reruns (compartments
    // reload when you open another container) must NOT re-apply this, or an
    // unsorted focus target would yank you back to Unsorted every time you open a
    // container. Compartment snapping is left to run on reruns so it can settle
    // once the target location's compartments finish loading.
    const firstForThisFocus = focusNavRef.current !== focusEntryId;
    if (firstForThisFocus) {
      setShowGallery(false);
      focusNavRef.current = focusEntryId;
      if (targetCard.location_id) {
        setActiveLocationId(targetCard.location_id);
      } else {
        setActiveLocationId(null);
      }
    }

    if (targetCard.location_id && targetCard.compartment_id && compartments.length > 0) {
      const compIdx = compartments.findIndex(c => c.id === targetCard.compartment_id);
      if (compIdx !== -1) {
        setActivePageIndex(compIdx);
        setActiveCompartmentId(targetCard.compartment_id);
        setBinderActiveEntryId(targetCard.entry_id || targetCard.id);
      }
    }

    if (firstForThisFocus) {
      let attempts = 0;
      const tryScroll = () => {
        const el = document.getElementById(`card-${focusEntryId}`) || document.querySelector(`.focus-flash`);
        if (el) {
          el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
        } else if (attempts < 15) {
          attempts++;
          setTimeout(tryScroll, 100);
        }
      };
      tryScroll();
    }
  }, [focusEntryId, cardsReady, allCards, compartments]);

  useEffect(() => {
    if (activeLocationId) setShowGallery(false);
  }, [activeLocationId]);

  const unsortedCollection = useMemo(() => allCards.filter(card => !card.location_id), [allCards]);

  const unsortedFilterOptions = useMemo(() => ({
    sets: Array.from(new Set(unsortedCollection.map(card => card.set_name).filter(Boolean))).sort(),
    types: Array.from(new Set(unsortedCollection.flatMap(card => [...(card.types || []), ...(card.subtypes || [])]).filter(Boolean))).sort(),
    colors: Object.keys(COLOR_ORDER).filter(color => unsortedCollection.some(card => colorCategory(card.types) === color)),
    rarities: Array.from(new Set(unsortedCollection.map(card => card.rarity).filter(Boolean))).sort(),
    conditions: Array.from(new Set(unsortedCollection.map(card => card.condition).filter(Boolean))).sort(),
    printings: Array.from(new Set(unsortedCollection.map(card => card.printing).filter(Boolean))).sort(),
    languages: Array.from(new Set(unsortedCollection.map(card => card.language).filter(Boolean))).sort()
  }), [unsortedCollection]);

  const unsortedCards = useMemo(() => {
    const search = unsortedFilters.search.toLowerCase();
    const cards = unsortedCollection.filter(card =>
      (!search || [card.name, card.printed_name, card.reverse_name, card.reverse_printed_name, card.set_name, card.number].some(value => String(value || '').toLowerCase().includes(search)))
      && (!unsortedFilters.set || card.set_name === unsortedFilters.set)
      && (!unsortedFilters.type || [...(card.types || []), ...(card.subtypes || [])].includes(unsortedFilters.type))
      && (!unsortedFilters.color || colorCategory(card.types) === unsortedFilters.color)
      && (!unsortedFilters.rarity || card.rarity === unsortedFilters.rarity)
      && (!unsortedFilters.condition || card.condition === unsortedFilters.condition)
      && (!unsortedFilters.printing || card.printing === unsortedFilters.printing)
      && (!unsortedFilters.language || card.language === unsortedFilters.language)
      && (!unsortedFilters.deckStatus || (unsortedFilters.deckStatus === 'inPlay' ? card.in_deck_qty > 0 : !(card.in_deck_qty > 0)))
    );
    return sortCardsByOrder(cards, unsortedSort, selectedLoc?.foil_sorting, setsList);
  }, [unsortedCollection, unsortedFilters, unsortedSort, selectedLoc, setsList]);

  // Distinct values per filterable field from the cards actually owned, so the
  // FilterBuilder value box suggests real options (e.g. subtypes like "Basic")
  // instead of only a hardcoded list.
  const filterFieldOptions = useMemo(() => {
    const uniq = (fn) => Array.from(new Set(allCards.flatMap(fn).filter(v => v !== null && v !== undefined && v !== ''))).sort();
    return {
      name: uniq(c => [c.name]),
      supertype: uniq(c => [c.supertype]),
      types: uniq(c => c.types || []),
      subtypes: uniq(c => c.subtypes || []),
      color_identity: uniq(c => c.color_identity || []),
      cmc: uniq(c => [c.cmc]).sort((a, b) => a - b),
      set_name: uniq(c => [c.set_name]),
      set_id: uniq(c => [c.set_id]),
      rarity: uniq(c => [c.rarity]),
      printing: uniq(c => [c.printing]),
    };
  }, [allCards]);

  const cardsByCompartment = useMemo(() => {
    const map = new Map();
    allCards.forEach(c => {
      if (!c.compartment_id) return;
      if (!map.has(c.compartment_id)) map.set(c.compartment_id, []);
      map.get(c.compartment_id).push(c);
    });
    // Display order must match the container's scheme so the digital layout
    // mirrors the physical binder/box (and the REC SPOT highlight, derived from
    // slot index, points at the right pocket). Custom = manual order, honored
    // via stored position. Structured schemes sort by the scheme directly, which
    // is robust even if stored positions drifted before a re-sort.
    const isCustom = !selectedLoc || selectedLoc.sort_order === 'custom';
    map.forEach(cards => {
      if (isCustom) cards.sort((a, b) => (a.position || 0) - (b.position || 0));
      else sortCardsByOrder(cards, selectedLoc.sort_order, selectedLoc.foil_sorting, setsList);
    });
    return map;
  }, [allCards, selectedLoc, setsList]);

  // Receives the full payload built by the create wizard.
  const handleCreateLocation = async (payload) => {
    try {
      const res = await fetch('/api/locations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, inventory_type: inventoryType })
      });
      const data = await res.json();
      if (res.ok) {
        showToast(t('loc.containerCreated'), 'success');
        setShowCreate(false);
        await fetchLocations();
        setActiveLocationId(data.id);
        onUpdate();
      } else {
        showToast(data.error || t('loc.errCreate'), 'error');
      }
    } catch (err) {
      console.error(err);
      showToast(t('loc.errCreate'), 'error');
    }
  };

  const handleCreateContainerDeck = async (event) => {
    event.preventDefault();
    if (containerDeckBusy.current || !containerDeckDraft?.name.trim()) return;
    containerDeckBusy.current = true;
    setCreatingContainerDeck(true);
    setContainerDeckError('');
    try {
      const response = await fetch('/api/decks/from-container', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...containerDeckDraft, name: containerDeckDraft.name.trim() }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || t('loc.errCreateDeck'));
      setContainerDeckDraft(null);
      showToast(t('deck.created'), 'success');
      refreshAll();
      onUpdate?.();
    } catch (error) {
      setContainerDeckError(error.message || t('loc.errCreateDeck'));
    } finally {
      containerDeckBusy.current = false;
      setCreatingContainerDeck(false);
    }
  };

  const handleContainerImportFile = async (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file || containerImportBusy.current) return;
    const token = localStorage.getItem('manafolio_token');
    containerImportBusy.current = true;
    setImportingContainer(true);
    try {
      const text = await file.text().catch(() => { throw new Error(t('settings.errReadFile')); });
      if (!containerImportInput.current || token !== localStorage.getItem('manafolio_token')) return;
      const response = await fetch('/api/import-container', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: text, name: file.name.replace(/\.[^.]+$/, '') })
      });
      const data = await response.json();
      if (token !== localStorage.getItem('manafolio_token')) return;
      if (Array.isArray(data.items)) {
        setContainerImportExpanded(false);
        setShowCreate(false);
        setContainerImportReport(data);
      }
      if (!response.ok) throw new Error(data.error || t('loc.errCreate'));
      showToast(data.message, 'success');
      setShowCreate(false);
      setActiveLocationId(data.id);
      await refreshAll();
      onUpdate();
    } catch (error) {
      console.error(error);
      showToast(error.message, 'error');
    } finally {
      containerImportBusy.current = false;
      setImportingContainer(false);
    }
  };

  const handleContainerImportMove = async (item) => {
    const report = containerImportReport;
    if (!report?.id || !item.card_id || item.unmoved <= 0 || !item.movable || containerImportMoveBusy.current) return;
    containerImportMoveBusy.current = true;
    setContainerImportMovingItem(item);
    try {
      const response = await fetch('/api/import-container/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ location_id: report.id, card_id: item.card_id, printing: item.printing, requested: item.requested })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || t('loc.errMove'));
      setContainerImportReport(current => {
        if (current !== report) return current;
        const items = current.items.map(row => row.card_id === data.card_id && row.printing === data.printing
          ? { ...row, moved: data.moved, moved_finishes: data.moved_finishes, unmoved: data.unmoved, movable: data.movable, locations: data.locations }
          : row);
        return {
          ...current,
          items,
          count: items.reduce((total, row) => total + row.moved, 0),
          missing: items.reduce((total, row) => total + row.unmoved, 0)
        };
      });
      await refreshAll();
      onUpdate();
    } catch (error) {
      console.error(error);
      showToast(error.message || t('loc.errMove'), 'error');
    } finally {
      containerImportMoveBusy.current = false;
      setContainerImportMovingItem(null);
    }
  };

  const handleTransferContainer = async () => {
    if (!selectedLoc || containerTransferBusy.current || containerTransferLocked) return;
    if (!window.confirm(t(isArchive ? 'loc.confirmRestoreContainer' : 'loc.confirmArchiveContainer', { name: selectedLoc.name }))) return;
    containerTransferBusy.current = true;
    setTransferringContainer(true);
    try {
      const targetInventory = isArchive ? 'collection' : 'graveyard';
      const response = await fetch(`/api/locations/${selectedLoc.id}/transfer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inventory_type: targetInventory }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || t('loc.errTransferContainer'));
      showToast(t(isArchive ? 'loc.containerRestored' : 'loc.containerArchived', { name: selectedLoc.name }), 'success');
      onUpdate?.();
      onInventoryTypeChange?.(targetInventory);
    } catch (error) {
      console.error(error);
      showToast(error.message || t('loc.errTransferContainer'), 'error');
    } finally {
      containerTransferBusy.current = false;
      setTransferringContainer(false);
    }
  };

  const handleDeleteLocation = async (locId, name) => {
    if (selectedLoc && selectedLoc.id === locId && selectedLoc.locked) {
      showToast(t('loc.lockedDelete'), 'error');
      return;
    }
    if (!window.confirm(t('loc.confirmDeleteContainer', { name }))) return;
    try {
      const res = await fetch(`/api/locations/${locId}`, { method: 'DELETE' });
      if (res.ok) {
        showToast(t('loc.containerDeleted', { name }), 'success');
        if (activeLocationId === locId) setActiveLocationId(null);
        await refreshAll();
        onUpdate();
      } else {
        showToast(t('loc.errDelete'), 'error');
      }
    } catch (err) {
      console.error(err);
      showToast(t('loc.errDeleteGeneric'), 'error');
    }
  };

  const handleAddCompartment = async () => {
    if (!selectedLoc) return;
    if (selectedLoc.locked) {
      showToast(t('loc.lockedAdd'), 'error');
      return;
    }
    try {
      const res = await fetch(`/api/locations/${selectedLoc.id}/compartments`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      if (res.ok) { 
        const created = await res.json();
        showToast(t(isBinderType ? 'loc.pageAdded' : 'loc.rowAdded'), 'success');
        await Promise.all([fetchCompartments(selectedLoc.id), fetchLocations()]);
        if (created && created.id) {
          setActiveCompartmentId(created.id);
          if (created.idx) setActivePageIndex(created.idx - 1);
        }
      }
      else showToast(t('loc.errAddCompartment'), 'error');
    } catch (err) { console.error(err); showToast(t('loc.errAddCompartmentGeneric'), 'error'); }
  };

  const handleRemoveCompartment = async (compartmentId) => {
    if (!selectedLoc) return;
    if (selectedLoc.locked) {
      showToast(t('loc.lockedRemove'), 'error');
      return;
    }
    if (!window.confirm(t('loc.confirmRemoveCompartment'))) return;
    try {
      const res = await fetch(`/api/compartments/${compartmentId}`, { method: 'DELETE' });
      const data = await res.json();
      if (res.ok) { showToast(t('loc.compartmentRemoved'), 'success'); await Promise.all([fetchCompartments(activeLocationId), fetchLocations()]); }
      else showToast(data.error || t('loc.errRemoveCompartment'), 'error');
    } catch (err) { console.error(err); showToast(t('loc.errRemoveCompartment'), 'error'); }
  };

  // Lock/unlock a row/page: filing skips locked ones (existing cards stay).
  // Uses the working /locations/:id/compartments/:comp_id route.
  const handleToggleCompartmentLock = async (compartmentId, locked) => {
    if (selectedLoc?.locked) {
      showToast(t('loc.lockedRowLocks'), 'error');
      return;
    }
    if (!activeLocationId) return;
    try {
      const res = await fetch(`/api/locations/${activeLocationId}/compartments/${compartmentId}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locked })
      });
      if (res.ok) { showToast(t(locked ? 'loc.rowLocked' : 'loc.rowUnlocked'), 'success'); await fetchCompartments(activeLocationId); }
      else showToast(t('loc.errLock'), 'error');
    } catch (err) { console.error(err); showToast(t('loc.errLockGeneric'), 'error'); }
  };

  // Lock/unlock a whole container: automatic filing skips it entirely.
  const handleToggleContainerLock = async () => {
    if (!selectedLoc) return;
    const next = !selectedLoc.locked;
    try {
      const res = await fetch(`/api/locations/${selectedLoc.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locked: next })
      });
      if (res.ok) { showToast(t(next ? 'loc.containerLocked' : 'loc.containerUnlocked', { name: selectedLoc.name }), 'success'); await fetchLocations(); }
      else showToast(t('loc.errLock'), 'error');
    } catch (err) { console.error(err); showToast(t('loc.errLockGeneric'), 'error'); }
  };

  const handleRenameCompartment = async (compartmentId, label) => {
    if (selectedLoc?.locked) {
      showToast(t('loc.lockedRename'), 'error');
      return;
    }
    try {
      setRenameFailure(null);
      const response = await fetch(`/api/compartments/${compartmentId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }) });
      await checkStorageResponse(response, t('loc.errRename'));
      await fetchCompartments(activeLocationId);
    } catch (err) {
      console.error(err);
      const error = err.message || t('loc.errRename');
      setRenameFailure({ locationId: activeLocationId, compartmentId, label, error });
      showToast(error, 'error');
    }
  };

  const handleSetCapacity = async (compartmentId, capacity, forceUpdateAll = false, returnFocus = null) => {
    if (capacitySaving) return;
    if (returnFocus && capacityUpdatePending) return;
    if (selectedLoc?.locked) {
      showToast(t('loc.lockedCapacity'), 'error');
      return;
    }
    if (compartments.length > 1 && !forceUpdateAll && !capacityUpdatePending) {
      setCapacityError('');
      setCapacityUpdatePending({ id: compartmentId, capacity, returnFocus });
      return;
    }
    const updateAll = forceUpdateAll || false;
    setCapacitySaving(true);
    setCapacityError('');
    try {
      const response = await fetch(`/api/compartments/${compartmentId}${updateAll ? '?updateAll=true' : ''}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ capacity }) });
      await checkStorageResponse(response, t('loc.errResize'));
      await fetchCompartments(activeLocationId);
      setCapacityUpdatePending(null);
    } catch (err) {
      console.error(err);
      setCapacityError(err.message || t('loc.errResize'));
      showToast(err.message || t('loc.errResize'), 'error');
    } finally {
      setCapacitySaving(false);
    }
  };

  const handleMoveCard = async (entryId, compartmentId) => {
    if (selectedLoc?.locked) {
      showToast(t('loc.lockedMove'), 'error');
      return;
    }
    try {
      const res = await fetch(`/api/collection/${entryId}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ compartment_id: compartmentId })
      });
      if (res.ok) { showToast(t('loc.cardMoved'), 'success'); await refreshAll(); }
      else {
        const errData = await res.json().catch(()=>({}));
        showToast(errData.error || t('loc.errMove'), 'error');
      }
    } catch (err) { console.error(err); showToast(t('loc.errMove'), 'error'); }
  };

  // --- Manual tap-to-place (Arrange) ---
  // Pick/unpick a card to move. Tapping the picked card again cancels.
  const handlePickCard = (entryId) => {
    if (selectedLoc?.locked) {
      showToast(t('loc.lockedArrange'), 'error');
      return;
    }
    setPickedEntryId(prev => (prev === entryId ? null : entryId));
  };

  // Place a card at a slot. Binder + occupied pocket = swap; otherwise send the
  // slot and let the backend place absolutely (binder) or insert (box). The card
  // defaults to the tap-picked one; drag-and-drop passes the dragged card
  // explicitly, because its id is known before setPickedEntryId would land.
  const handlePlaceSlot = async (compartmentId, slotNumber, occupantEntryId, entryId = pickedEntryId) => {
    if (selectedLoc?.locked) {
      showToast(t('loc.lockedArrange'), 'error');
      return;
    }
    if (!entryId || occupantEntryId === entryId) { setPickedEntryId(null); return; }
    const body = { compartment_id: compartmentId };
    if (isBinderType && occupantEntryId) body.swap_with = occupantEntryId;
    else body.slot = slotNumber;
    try {
      const res = await fetch(`/api/collection/${entryId}/place`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        showToast(body.swap_with ? t('loc.cardsSwapped') : (data.placement?.label ? `${t('loc.placed')} → ${data.placement.label}` : t('loc.placed')), 'success');
        setPickedEntryId(null);
        await refreshAll(); onUpdate();
      } else {
        showToast(data.error || t('loc.errPlace'), 'error');
      }
    } catch (err) { console.error(err); showToast(t('loc.errPlace'), 'error'); }
  };

  // --- Drag-and-drop filing ---
  // Drop lands on the same handler tap-to-place uses, so the lock guard, the
  // swap rule and the backend call are shared. Only custom-order binders: the
  // /place route rejects anything else, and a box's coverflow has no stable
  // drop geometry to aim at.
  const [draggingCard, setDraggingCard] = useState(null);
  const dndEnabled = isBinderType && isCustom && !selectedLoc?.locked;
  // ponytail: mouse only. A distance-activated touch drag would swallow the
  // binder's page-swipe and the queue's scroll; touch still files by tapping
  // under Arrange. Add a delay-activated TouchSensor if that proves too slow.
  const dndSensors = useSensors(useSensor(MouseSensor, { activationConstraint: { distance: 8 } }));

  // Drag a filed card back out. The bulk endpoint with a null target is what the
  // Move-to-Unassigned action already uses, so unfiling has one implementation
  // and one set of rules whichever way it is triggered.
  const unfileCard = async (entryId) => {
    if (selectedLoc?.locked) {
      showToast(t('loc.lockedArrange'), 'error');
      return;
    }
    try {
      const res = await fetch('/api/collection/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entry_ids: [entryId], action: 'move', value: null })
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        showToast(body?.error || t('loc.errPlace'), 'error');
        return;
      }
      showToast(t('loc.movedToUnsorted'), 'success');
      setPickedEntryId(null);
      await refreshAll(); onUpdate();
    } catch (err) { console.error(err); showToast(t('loc.errPlace'), 'error'); }
  };

  const handleDragEnd = ({ active, over }) => {
    setDraggingCard(null);
    if (!over) return;
    // Dropped on the queue: the card leaves the binder rather than moving inside it.
    if (over.id === 'unsorted-queue') {
      // Already unsorted: reordering inside the queue is not a move.
      if (unsortedCards.some(c => c.entry_id === active.id)) return;
      unfileCard(active.id);
      return;
    }
    const pocket = over.data?.current;
    if (!pocket) return;
    handlePlaceSlot(pocket.compartmentId, pocket.slot, pocket.occupantEntryId, active.id);
  };

  // Cards physically in the open container (any compartment).
  const cardsInActiveLocation = useMemo(
    () => allCards.filter(c => c.location_id === activeLocationId),
    [allCards, activeLocationId]
  );

  const containerFilterOptions = useMemo(() => ({
    sets: Array.from(new Set(cardsInActiveLocation.map(card => card.set_name).filter(Boolean))).sort(),
    types: Array.from(new Set(cardsInActiveLocation.flatMap(card => [...(card.types || []), ...(card.subtypes || [])]).filter(Boolean))).sort(),
    colors: Array.from(new Set(cardsInActiveLocation.flatMap(card => card.color_identity || []).filter(Boolean))).sort(),
    rarities: Array.from(new Set(cardsInActiveLocation.map(card => card.rarity).filter(Boolean))).sort(),
    conditions: Array.from(new Set(cardsInActiveLocation.map(card => card.condition).filter(Boolean))).sort(),
    printings: Array.from(new Set(cardsInActiveLocation.map(card => card.printing).filter(Boolean))).sort(),
    languages: Array.from(new Set(cardsInActiveLocation.map(card => card.language).filter(Boolean))).sort()
  }), [cardsInActiveLocation]);

  const compartmentIndex = useMemo(() => new Map(compartments.map((compartment, index) => [compartment.id, index])), [compartments]);
  const containerListCards = useMemo(() => {
    const search = containerFilters.search.toLowerCase();
    const cards = cardsInActiveLocation
      .filter(card =>
        (!search || [card.name, card.printed_name, card.reverse_name, card.reverse_printed_name, card.set_name, card.number].some(value => String(value || '').toLowerCase().includes(search)))
        && (!containerFilters.set || card.set_name === containerFilters.set)
        && (!containerFilters.type || [...(card.types || []), ...(card.subtypes || [])].includes(containerFilters.type))
        && (!containerFilters.color || (card.color_identity || []).includes(containerFilters.color))
        && (!containerFilters.rarity || card.rarity === containerFilters.rarity)
        && (!containerFilters.condition || card.condition === containerFilters.condition)
        && (!containerFilters.printing || card.printing === containerFilters.printing)
        && (!containerFilters.language || card.language === containerFilters.language)
        && (!containerFilters.deckStatus || (containerFilters.deckStatus === 'inPlay' ? card.in_deck_qty > 0 : !(card.in_deck_qty > 0)))
      )
      .sort((a, b) =>
        (compartmentIndex.get(a.compartment_id) ?? Infinity) - (compartmentIndex.get(b.compartment_id) ?? Infinity)
        || (a.position || 0) - (b.position || 0)
      );
    return containerSortBy === 'storage'
      ? cards
      : sortCardsByOrder(cards, CONTAINER_LIST_SORTS[containerSortBy]);
  }, [cardsInActiveLocation, compartmentIndex, containerFilters, containerSortBy]);

  const renderPositions = card => {
    const labelOf = entry => compartments[compartmentIndex.get(entry.compartment_id)]?.display_label || entry.compartment_name;
    const positionOf = (label, slot) => [label, slot != null ? t('loc.slotNumber', { n: slot }) : null].filter(Boolean).join(', ');
    if (!card.stack_entries) {
      const position = positionOf(labelOf(card), getSlotNumber(card));
      return position && <span className="storage-card-position">{position}</span>;
    }

    // Slot numbering restarts on each page/row, even when the gallery combines copies.
    const groups = new Map();
    const positions = new Set();
    for (const entry of card.stack_entries) {
      const label = labelOf(entry);
      const slot = getSlotNumber(entry);
      if (!label && slot == null) continue;
      positions.add(positionOf(label, slot));
      const id = entry.compartment_id ?? label;
      if (!groups.has(id)) groups.set(id, { label, occupied: [] });
      if (slot != null) groups.get(id).occupied.push([slot, slot + (selectedLoc.allow_stacking ? 1 : (entry.quantity || 1)) - 1]);
    }
    const title = [...positions].join('; ');
    return Array.from(groups, ([id, { label, occupied }]) => (
      <span key={id} className="storage-card-location" title={title}>
        {label && <span>{label}</span>}
        {occupied.length > 0 && <span className="storage-card-position storage-card-position--stacked" title={title}>{slotSummary(occupied, t)}</span>}
      </span>
    ));
  };

  const processedContainerListCards = useMemo(() => {
    if (!stackContainerCards) return containerListCards;
    const groups = {};
    containerListCards.forEach(card => {
      let key = JSON.stringify([card.card_id, card.reverse_card_id || null]);
      if (stackContainerByCondition) key += `-${card.condition}`;
      if (stackContainerByPrinting) key += `-${card.printing}`;
      key += `-foil:${card.foil_treatment || ''}`;
      const foilQuantity = card.printing === 'Holofoil' ? card.quantity : 0;
      if (!groups[key]) groups[key] = { ...card, foil_quantity: foilQuantity, stack_entries: [card] };
      else {
        groups[key].quantity += card.quantity;
        groups[key].stack_entries.push(card);
        groups[key].foil_quantity += foilQuantity;
        groups[key].in_deck_qty = (groups[key].in_deck_qty || 0) + (card.in_deck_qty || 0);
        if (!card.last_verified_at || !groups[key].last_verified_at) groups[key].last_verified_at = null;
        else if (card.last_verified_at < groups[key].last_verified_at) groups[key].last_verified_at = card.last_verified_at;
      }
    });
    return Object.values(groups);
  }, [containerListCards, stackContainerCards, stackContainerByCondition, stackContainerByPrinting]);

  const displayContainerListCards = storage.selectMode ? containerListCards : processedContainerListCards;
  const selectableContainerCards = containerViewMode === 'list' ? containerListCards : cardsInActiveLocation;

  const containerListSections = useMemo(() => {
    const field = CONTAINER_LIST_SORTS[containerSortBy]?.[0]?.by;
    const sections = [];
    const tokens = [];
    for (const card of displayContainerListCards) {
      if (isMtgToken(card)) {
        tokens.push(card);
        continue;
      }
      const categories = containerSortBy === 'storage' ? getSortCategories(card, selectedLoc?.sort_order, setsList) : [];
      const label = containerSortBy === 'storage'
        ? categories.map(category => category.label).join(' / ') || null
        : field ? getSortCategories(card, [{ by: field, divider: true }])[0]?.label || t('container.type.misc') : null;
      const section = sections.at(-1);
      if (!section || section.label !== label || categories.some((category, index) => category.label !== section.categories[index]?.label)) {
        sections.push({ label, categories, cards: [card] });
      }
      else section.cards.push(card);
    }
    if (tokens.length) sections.push({ label: t('tokens.title'), cards: tokens, tokens: true });
    return sections;
  }, [containerSortBy, displayContainerListCards, selectedLoc?.sort_order, setsList, t]);

  const inspectorCards = useMemo(() => !inspectorCard?.location_id ? unsortedCards
    : containerViewMode === 'list' ? containerListSections.flatMap(section => section.cards)
    : compartments.flatMap(compartment => cardsByCompartment.get(compartment.id) || []),
  [inspectorCard?.location_id, unsortedCards, containerViewMode, containerListSections, compartments, cardsByCompartment]);

  const openCompartmentRules = (comp) => {
    let draft = [];
    const cfg = comp.rule_config;
    if (cfg) {
      try {
        const p = typeof cfg === 'string' ? JSON.parse(cfg) : cfg;
        draft = Array.isArray(p) ? p : (p.rules || []);
      } catch (e) { draft = []; }
    }
    setCompRuleDraft(draft);
    setRulesComp(comp);
  };

  const saveCompartmentRules = async () => {
    if (!rulesComp) return;
    try {
      const res = await fetch(`/api/compartments/${rulesComp.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rule_config: compRuleDraft.length > 0 ? { rules: compRuleDraft } : null })
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        showToast(data.evicted ? `${t('loc.rulesUpdated')} ${t('loc.movedToUnsortedCount', { count: data.evicted })}` : t('loc.rulesUpdated'), 'success');
        setRulesComp(null);
        await refreshAll();
        onUpdate();
      } else {
        showToast(t('loc.errRowRules'), 'error');
      }
    } catch (err) { console.error(err); showToast(t('loc.errRowRulesGeneric'), 'error'); }
  };

  const handleApplyAll = async () => {
    if (!activeLocationId || unsortedCards.length === 0) return;
    const target = locations.find(l => l.id === activeLocationId);
    if (!window.confirm(t('loc.confirmAutoFile', { count: unsortedCards.length, name: target?.name }))) return;
    try {
      const res = await fetch(`/api/locations/${activeLocationId}/apply-all`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entry_ids: unsortedCards.map(c => c.entry_id) })
      });
      const data = await res.json();
      if (res.ok) { showToast(data.message, 'success'); await refreshAll(); onUpdate(); }
      else showToast(data.error || t('loc.errFileBatch'), 'error');
    } catch (err) { console.error(err); showToast(t('loc.errFileBatch'), 'error'); }
  };

  const startFilingMode = async () => {
    if (unsortedCards.length === 0 || !activeLocationId) return;
    const target = locations.find(l => l.id === activeLocationId);
    try {
      // Scope the walkthrough to cards accepted by this container's rules.
      const res = await fetch(`/api/locations/${activeLocationId}/recommend-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entry_ids: unsortedCards.map(c => c.entry_id) })
      });
      if (!res.ok) { showToast(t('loc.errFilingMode'), 'error'); return; }
      const data = await res.json();
      const placeable = data.filter(d => d.recommended);
      const noRoom = data.filter(d => !d.recommended);

      if (placeable.length === 0) {
        showToast(t('loc.filingNoFit', { name: target?.name, count: noRoom.length }), 'status');
        return;
      }

      setFilingQueue(placeable);
      setFilingIndex(0);
      setFilingMode(true);
      setMoveMode(false);
      setPickedEntryId(null);
      if (noRoom.length > 0) {
        showToast(t('loc.filingStarted', { count: placeable.length, name: target?.name, left: noRoom.length }), 'status');
      }
    } catch (err) { console.error(err); showToast(t('loc.errFilingModeGeneric'), 'error'); }
  };

  // Advance the walkthrough one card; end it when past the last card.
  const advanceFiling = () => {
    if (filingIndex < filingQueue.length - 1) {
      setFilingIndex(filingIndex + 1);
    } else {
      showToast(t('loc.filingComplete'), 'success');
      setFilingMode(false);
      onUpdate();
    }
  };

  // Snap the container view to a recommendation's slot and flash it. Shared by
  // the desktop guide card and the mobile filing bar.
  const locateRecommendedSpot = (rec) => {
    if (!rec) return;
    if (rec.location_id && rec.location_id !== activeLocationId) setActiveLocationId(rec.location_id);
    if (isBinderType) {
      const compIdx = compartments.findIndex(c => c.id === rec.compartment_id);
      if (compIdx !== -1) setActivePageIndex(compIdx);
    } else {
      setActiveCompartmentId(rec.compartment_id);
    }
    let attempts = 0;
    const tryScroll = () => {
      const el = document.getElementById('recommended-spot');
      if (el) {
        if (isBinderType) el.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'nearest' });
        el.click(); // Rotates coverflow in Box view
        el.classList.remove('flash-highlight');
        void el.offsetWidth;
        el.classList.add('flash-highlight');
      } else if (attempts < 10) {
        attempts++;
        setTimeout(tryScroll, 100);
      }
    };
    tryScroll();
  };

  const handleFilingPlaced = async (entryId, locationId, compartmentId, position) => {
    try {
      const res = await fetch(`/api/collection/${entryId}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ location_id: locationId, compartment_id: compartmentId, position })
      });
      if (res.ok) {
        await refreshAll();
        advanceFiling();
      } else {
        showToast(t('loc.errFileCard'), 'error');
      }
    } catch (err) { console.error(err); showToast(t('loc.errFileCardGeneric'), 'error'); }
  };

  const startResort = async (skipConfirm = false, useViewOrder = false) => {
    if (!selectedLoc) return;
    const sortOrder = useViewOrder ? CONTAINER_LIST_SORTS[containerSortBy] : undefined;
    if (!skipConfirm && !window.confirm(t(sortOrder ? 'loc.confirmResortView' : 'loc.confirmResort', { name: selectedLoc.name }))) return;
    try {
      const res = await fetch(`/api/locations/${selectedLoc.id}/resort`, {
        method: 'POST',
        ...(sortOrder && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sort_order: sortOrder }) })
      });
      if (res.ok) {
        const data = await res.json();
        await refreshAll();
        if (!Array.isArray(data) || data.length === 0) { showToast(t('loc.nothingToResort'), 'status'); return; }
        onUpdate();
        showToast(t('loc.resorted'), 'success');
      } else {
        showToast(t('loc.errResort'), 'error');
      }
    } catch (err) { console.error(err); showToast(t('loc.errResortGeneric'), 'error'); }
  };

  // Save the Container Settings modal: rename, sort/filter rules, and a
  // one-shot capacity applied to every row/page. Switching to Custom freezes
  // the current order server-side; a structured sort change offers a re-sort.
  const saveContainerSettings = async () => {
    if (!selectedLoc || savingSettings) return;
    if (selectedLoc.locked) {
      setSettingsError(t('loc.lockedSettings'));
      return;
    }
    setSavingSettings(true);
    setSettingsError('');
    const newSort = sortDraft.length > 0 ? JSON.stringify(sortDraft) : 'custom';
    const sortChanged = newSort !== selectedLoc.sort_order;

    const fields = {
      sort_order: newSort,
      rule_type: filterDraft.length > 0 ? 'compound' : 'any',
      rule_config: filterDraft.length > 0 ? JSON.stringify({ rules: filterDraft }) : null,
      allow_stacking: stackingDraft,
      sleeved: sleevedDraft,
      type: typeDraft,
      storage_unit_id: storageUnitDraft,
    };
    const trimmedName = (nameDraft || '').trim();
    if (trimmedName && trimmedName !== selectedLoc.name) fields.name = trimmedName;

    try {
      // Re-read before each attempt: a previous save may have applied only some pages.
      const currentCompartments = await fetchCompartments(selectedLoc.id);
      if (!currentCompartments) throw new Error(t('loc.errLoadCompartments'));
      const response = await fetch(`/api/locations/${selectedLoc.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields)
      });
      await checkStorageResponse(response, t('loc.errUpdateContainer'));
      const data = await response.json().catch(() => ({}));

      const capNum = parseInt(capacityDraft, 10);
      if (capNum > 0 && currentCompartments.some(comp => comp.capacity !== capNum)) {
        const response = await fetch(`/api/compartments/${currentCompartments[0].id}?updateAll=true`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ capacity: capNum })
        });
        await checkStorageResponse(response, t('loc.errResizeRows'));
      }

      const targetCount = parseInt(countDraft, 10);
      if (targetCount > currentCompartments.length) {
        for (let i = currentCompartments.length; i < targetCount; i++) {
          const response = await fetch(`/api/locations/${selectedLoc.id}/compartments`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({})
          });
          await checkStorageResponse(response, t('loc.errPageCount'));
        }
      } else if (targetCount > 0 && targetCount < currentCompartments.length) {
        for (const comp of currentCompartments.slice(targetCount).reverse()) {
          const response = await fetch(`/api/locations/${selectedLoc.id}/compartments/${comp.id}`, { method: 'DELETE' });
          await checkStorageResponse(response, t('loc.errPageCount'));
        }
      }

      await refreshAll();
      onUpdate();
      showToast(data.evicted ? `${t('loc.containerUpdated')} ${t('loc.movedToUnsortedCount', { count: data.evicted })}` : t('loc.containerUpdated'), 'success');
      setShowRulesModal(false);
      if (sortChanged && newSort !== 'custom' && (selectedLoc.occupied_slots ?? selectedLoc.total_cards ?? 0) > 0) {
        if (window.confirm(t('loc.confirmResortAfterChange'))) startResort(true);
      }
    } catch (err) {
      console.error(err);
      setSettingsError(err.message || t('loc.errUpdateContainer'));
      showToast(err.message || t('loc.errUpdateContainer'), 'error');
      await refreshAll();
      onUpdate();
    } finally {
      setSavingSettings(false);
    }
  };

  const saveCover = async (cardId, file = null) => {
    if (savingCover) return;
    setSavingCover(true);
    setCoverError('');
    try {
      const coverFields = file ? { cover_image: await prepareStorageImage(file).catch(() => { throw new Error(t('storageUnit.uploadError')); }) } : { cover_card_id: cardId };
      const response = await fetch(`/api/${coverLocation.isUnit ? 'storage-units' : 'locations'}/${coverLocation.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(coverFields),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || t('storageUnit.saveError'));
      await (coverLocation.isUnit ? fetchStorageUnits() : fetchLocations());
      setCoverLocation(null);
    } catch (error) {
      setCoverError(error.message);
      showToast(error.message, 'error');
    } finally {
      setSavingCover(false);
    }
  };

  useBackGuard(!!containerImportReport, () => setContainerImportReport(null));
  const importReview = containerImportReport && <ContainerImportReview
    report={containerImportReport}
    onClose={() => setContainerImportReport(null)}
    onMove={handleContainerImportMove}
    movingItem={containerImportMovingItem}
    expanded={containerImportExpanded}
    onExpandedChange={setContainerImportExpanded}
  />;
  const containerImportControls = !isArchive && <>
    <button type="button" className="btn btn-secondary" disabled={importingContainer} aria-busy={importingContainer} onClick={() => containerImportInput.current?.click()}><Download size={16} aria-hidden="true" /> {t(importingContainer ? 'loc.importingContainer' : 'loc.importContainer')}</button>
    <input ref={containerImportInput} type="file" accept=".txt,text/plain" disabled={importingContainer} onChange={handleContainerImportFile} style={{ display: 'none' }} />
  </>;

  const locationsFeedback = locationsError ? (
    <div className={`read-state read-state-error${locationsReady ? '' : ' read-state-initial'}`}>
      <p role="alert">{t('loc.errLoadLocations')}</p>
      {locationsReady && <p>{t('common.staleData')}</p>}
      <button type="button" className="btn btn-secondary" onClick={fetchLocations}>{t('loc.retry')}</button>
    </div>
  ) : locationsLoading ? (
    <p className={`read-state${locationsReady ? '' : ' read-state-initial'}`} role="status">{t(locationsReady ? 'common.refreshing' : 'common.loading')}</p>
  ) : null;

  if (!showGallery && !locationsReady) return <section>{locationsFeedback}{importReview}</section>;
  if (needsCards && !cardsReady && !cardsError) return <><div className="spinner" role="status" aria-label={t('common.loading')} />{importReview}</>;
  if (needsCards && !cardsReady && cardsError) return (
    <section>
      <p role="alert">{t('loc.errLoadCards')}</p>
      <button type="button" className="btn btn-secondary" onClick={fetchAllCards}>{t('loc.retry')}</button>
      <button type="button" className="btn btn-secondary" onClick={() => {
        setShowGallery(true);
        setShowCreate(false);
        setCoverLocation(null);
        setActiveLocationId(null);
        focusNavRef.current = focusEntryId;
      }}>{t('common.back')}</button>
      {importReview}
    </section>
  );

  const inventorySelector = (
    <div className="sub-nav-tabs" role="group" aria-label={t('loc.inventory')} style={{ margin: 0 }}>
      {[['collection', t('dash.physical')], ['graveyard', t('collection.graveyard')]].map(([value, label]) => (
        <button key={value} type="button" className={`sub-nav-tab ${inventoryType === value ? 'active' : ''}`}
          disabled={storage.bulkPending} aria-pressed={inventoryType === value} onClick={() => onInventoryTypeChange?.(value)}>
          {label}
        </button>
      ))}
    </div>
  );
  const unitDialog = unitDraft && <StorageUnitDialog key={`${unitDraft.mode}:${unitDraft.id || 'new'}`} draft={unitDraft} units={storageUnits} onChooseCover={() => { setCoverLoading(true); setCoverLocation({ ...storageUnits.find(unit => unit.id === unitDraft.id), isUnit: true }); }} onClose={() => setUnitDraft(null)} onDeleted={() => (unitNavigationSelect.current?.getClientRects().length ? unitNavigationSelect.current : ungroupedButton.current)?.focus()} onSaved={async () => {
    if (unitDraft.mode === 'delete' && String(unitDraft.id) === unitFilter) setUnitFilter('none');
    await Promise.all([fetchStorageUnits(), fetchLocations()]);
    onUpdate();
  }} />;
  const selectedUnit = storageUnits.find(unit => String(unit.id) === unitFilter);
  const unitsFeedback = unitsError ? <div className="read-state" role="alert">
    <p>{t('storageUnit.loadError')}</p><button type="button" className="btn btn-secondary" onClick={fetchStorageUnits}>{t('loc.retry')}</button>
  </div> : unitsLoading ? <p role="status">{t('common.loading')}</p> : null;

  const coverDialog = coverLocation && (
        <Modal onClose={closeCover} aria-labelledby="container-cover-title">
        <div className="dialog-panel-spacing" style={{ width: 'min(700px, 90vw)', maxHeight: '80vh', overflowY: 'auto', background: 'var(--bg-secondary)', color: 'var(--text-strong)', border: '1px solid var(--border-glass)', borderRadius: 'var(--radius-sm)' }}>
          <h3 id="container-cover-title">{t(coverLocation.isUnit ? 'storageUnit.chooseCover' : 'loc.chooseCover')}: {coverLocation.name}</h3>
          {coverLocation.isUnit && <p>{t('storageUnit.coverHint')}</p>}
          {coverLocation.isUnit && <div style={{ marginBlock: '1rem' }}>
            {coverLocation.cover_image && <div style={{ maxWidth: '280px', marginBottom: '0.75rem' }}>
              <GalleryCover cover={{ card_id: null, name: coverLocation.name, game: 'mtg', image_url: coverLocation.cover_image }} />
              <p>{t('storageUnit.uploadSelected')}</p>
            </div>}
            <label htmlFor="storage-unit-cover-upload">{t('storageUnit.uploadImage')}</label>
            <input id="storage-unit-cover-upload" className="input-control" style={{ width: '100%', minWidth: 0, boxSizing: 'border-box' }} type="file" accept="image/png,image/jpeg,image/webp" aria-describedby="storage-unit-cover-upload-hint" disabled={savingCover} onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) saveCover(null, file);
            }} />
            <p id="storage-unit-cover-upload-hint">{t('storageUnit.uploadHint')}</p>
          </div>}
          {coverLocation.isUnit && coverLoading && <p role="status">{t('common.loading')}</p>}
          {savingCover && <p role="status">{t('deck.saving')}</p>}
          {coverError && <div role="alert"><p>{coverError}</p>{coverLocation.isUnit && <button type="button" className="btn btn-secondary" disabled={savingCover || coverLoading} onClick={() => setCoverRetry(value => value + 1)}>{t('loc.retry')}</button>}</div>}
          {coverLocation.isUnit && !coverLoading && !coverError && !coverChoices.length && <p>{t('storageUnit.coverEmpty')}</p>}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(100px, 1fr))', gap: '0.75rem' }}>
            {coverChoices.map(card => <button key={card.card_id} type="button" className="btn btn-secondary" aria-pressed={coverLocation.cover_card_id === card.card_id} disabled={savingCover || (coverLocation.isUnit && coverLoading)} onClick={() => saveCover(card.card_id)} style={{ display: 'flex', flexDirection: 'column', padding: '0.4rem', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
              <CardImage card={card} style={{ width: '100%', borderRadius: '4px' }} />
              <span>{displayName(card)}</span>
            </button>)}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', marginTop: '1rem' }}>
            <button type="button" className="btn btn-secondary" aria-pressed={coverLocation.cover_card_id == null && !coverLocation.cover_image} disabled={savingCover} onClick={() => saveCover(null)}>{t('loc.automaticCover')}</button>
            <button className="btn btn-secondary" disabled={savingCover} onClick={closeCover}>{t('common.close')}</button>
          </div>
        </div>
        </Modal>
      );
  const filingGuide = filingMode && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', height: '100%' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ fontSize: 'max(0.85rem, var(--unsorted-text-min, 0rem))' }}>{t('loc.filingMode')}</strong>
              <button type="button" className="btn btn-secondary btn-icon-only" onClick={() => { setFilingMode(false); refreshAll(); }} style={{ padding: '0.2rem 0.5rem', width: 'auto', fontSize: 'max(0.7rem, var(--unsorted-text-min, 0rem))' }}>
                {t('common.cancel')}
              </button>
            </div>
            
            <div style={{ textAlign: 'center', fontSize: 'max(0.75rem, var(--unsorted-text-min, 0rem))', color: 'var(--text-muted)' }}>
              {t('loc.filingCardProgress', { current: filingIndex + 1, total: filingQueue.length })}
            </div>
            
            {filingQueue[filingIndex] && (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.6rem' }}>
                <CardImage card={filingQueue[filingIndex].entry} style={{ width: 'min(120px, 26vh)', borderRadius: '5px' }} />
                
                <div style={{ textAlign: 'center' }}>
                  <strong style={{ fontSize: '1rem', display: 'block' }}>{displayName(filingQueue[filingIndex].entry)}</strong>
                  <span style={{ fontSize: 'max(0.75rem, var(--unsorted-text-min, 0rem))', color: 'var(--text-secondary)' }}>{filingQueue[filingIndex].entry.set_name} • {finishLabel(filingQueue[filingIndex].entry.printing, filingQueue[filingIndex].entry.foil_treatment, t)}</span>
                </div>
                
                {(() => {
                  const rec = filingQueue[filingIndex].recommended;
                  if (!rec) {
                    return (
                      <div style={{ background: 'var(--surface-2)', border: '1px solid var(--accent-red)', borderRadius: 'var(--radius-sm)', padding: '0.75rem', width: '100%', textAlign: 'center' }}>
                        <strong style={{ fontSize: 'max(0.9rem, var(--unsorted-text-min, 0rem))', color: 'var(--text-strong)' }}>
                          {t('loc.noEligibleCompartment')}
                        </strong>
                        <div style={{ fontSize: 'max(0.65rem, var(--unsorted-text-min, 0rem))', color: 'var(--text-secondary)', marginTop: '0.25rem' }}>
                          {t('loc.skipRejected')}
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div 
                      style={{ background: 'var(--surface-2)', border: '1px solid var(--accent-yellow)', borderRadius: 'var(--radius-sm)', padding: '0.75rem', width: '100%', textAlign: 'center', cursor: 'pointer' }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--surface-3)'; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = 'var(--surface-2)'; }}
                      onClick={() => locateRecommendedSpot(rec)}
                      title={t('loc.snapToSlot')}
                    >
                      <div style={{ fontSize: 'max(0.7rem, var(--unsorted-text-min, 0rem))', color: 'var(--accent-yellow)', fontWeight: 'bold', marginBottom: '0.25rem' }}>{t('loc.clickToLocate')}</div>
                      <strong style={{ fontSize: 'max(0.9rem, var(--unsorted-text-min, 0rem))', color: 'var(--text-strong)', display: 'block' }}>{rec.label}</strong>
                      <strong style={{ fontSize: '1.2rem', color: 'var(--accent-yellow)', display: 'block', marginTop: '0.25rem' }}>{t('loc.slotNumber', { n: Math.floor(rec.position / 1000) })}</strong>
                      {rec.after ? (
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem', marginTop: '0.4rem' }}>
                          <CardImage card={rec.after} style={{ width: '26px', borderRadius: '3px' }} />
                          <span style={{ fontSize: 'max(0.72rem, var(--unsorted-text-min, 0rem))', color: 'var(--text-secondary)' }}>{t('loc.fileAfter')} <strong style={{ color: 'var(--text-strong)' }}>{displayName(rec.after)}</strong></span>
                        </div>
                      ) : rec.before ? (
                        <div style={{ fontSize: 'max(0.72rem, var(--unsorted-text-min, 0rem))', color: 'var(--text-secondary)', marginTop: '0.4rem' }}>{t('loc.fileBefore')} <strong style={{ color: 'var(--text-strong)' }}>{displayName(rec.before)}</strong></div>
                      ) : (
                        <div style={{ fontSize: 'max(0.72rem, var(--unsorted-text-min, 0rem))', color: 'var(--text-secondary)', marginTop: '0.4rem' }}>{t('loc.firstInSection')}</div>
                      )}
                    </div>
                  );
                })()}
                
                <div style={{ display: 'flex', gap: '0.5rem', width: '100%', marginTop: '0.5rem' }}>
                  <button type="button" className="btn btn-secondary" onClick={advanceFiling} style={{ flex: 1, padding: '0.6rem' }}>
                    {t('loc.skip')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!filingQueue[filingIndex].recommended}
                    onClick={() => {
                      const rec = filingQueue[filingIndex].recommended;
                      handleFilingPlaced(filingQueue[filingIndex].entry.entry_id, rec.location_id, rec.compartment_id, rec.position);
                    }}
                    style={{ flex: 2, padding: '0.6rem', fontSize: 'max(0.9rem, var(--unsorted-text-min, 0rem))', fontWeight: 'bold' }}
                  >
                    {t('loc.placed')}
                  </button>
                </div>
              </div>
            )}
          </div>
  );
  if (showGallery) return (
    <section className="storage-gallery" ref={restoreGalleryFocus}>
      <header className="page-heading" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <h1 className="page-title" tabIndex={-1}>{t('nav.storage')}</h1>
        <div className="storage-create-actions">
        <button type="button" className="btn btn-primary" onClick={() => setShowCreate(true)}>
          <Plus size={16} aria-hidden="true" /> {t('loc.createContainer')}
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => setUnitDraft({ mode: 'create' })}>
          <Plus size={16} aria-hidden="true" /> {t('storageUnit.create')}
        </button>
        </div>
      </header>
      <nav className="view-toolbar storage-gallery-nav" aria-label={t('storageUnit.title')}>
        <select ref={unitNavigationSelect} className="select-control storage-unit-mobile-nav" aria-label={t('storageUnit.title')} value={unitFilter} onChange={event => { setUnitFilter(event.target.value); setGallerySearch(''); }}>
          <option value="all">{t('storageUnit.all')}</option>
          <option value="none">{t('storageUnit.none')}</option>
          <option value="units">{t('storageUnit.title')}</option>
          {storageUnits.map(unit => <option key={unit.id} value={unit.id}>{unit.name}</option>)}
        </select>
        <div className="storage-unit-desktop-nav">
        {[['all', t('storageUnit.all')], ['none', t('storageUnit.none')], ['units', t('storageUnit.title')]].map(([value, label]) => <button key={value} ref={value === 'none' ? ungroupedButton : undefined} type="button" className={`btn ${unitFilter === value ? 'btn-primary' : 'btn-secondary'}`} aria-current={unitFilter === value ? 'page' : undefined} onClick={() => { setUnitFilter(value); setGallerySearch(''); }}>{label}</button>)}
        {selectedUnit && <strong style={{ overflowWrap: 'anywhere' }}>{selectedUnit.name}</strong>}
        </div>
        <button type="button" className="btn btn-secondary" data-open-location="unsorted" onClick={() => openWorkspace(null)}>{t('bulk.unassignedPile')}</button>
      </nav>
      {unitsFeedback}
      {unitFilter === 'units' && !unitsLoading && !unitsError && <>
        {!storageUnits.length && <div className="read-state"><p>{t('storageUnit.empty')}</p><p>{t('storageUnit.helper')}</p></div>}
        <div className="storage-gallery-grid">
          {storageUnits.map(unit => <button key={unit.id} type="button" className="glass-panel storage-gallery-card storage-unit-card" onClick={() => { setUnitFilter(String(unit.id)); setGallerySearch(''); }}>
            <GalleryCover cover={unit.cover} />
            <div className="storage-gallery-card-info">
              <strong>{unit.name}</strong><p style={{ marginBottom: 0, color: 'var(--text-secondary)' }}>{unit.type} · {t('storageUnit.count', { count: unit.container_count })}</p>
            </div>
          </button>)}
        </div>
      </>}
      {selectedUnit && <div className="view-toolbar">
        <span>{selectedUnit.type} · {t('storageUnit.count', { count: selectedUnit.container_count })}</span>
        <button type="button" className="btn btn-secondary" onClick={() => setUnitDraft({ ...selectedUnit, mode: 'edit' })}>{t('storageUnit.edit')}</button>
        <button type="button" className="btn btn-secondary" onClick={() => setUnitDraft({ ...selectedUnit, mode: 'delete' })}>{t('storageUnit.delete')}</button>
      </div>}
      {unitFilter !== 'units' && <>
      <div className="view-toolbar storage-gallery-filters">
        {inventorySelector}
        <input className="input-control" aria-label={t('shared.search')} placeholder={t('loc.searchPlaceholder')} value={gallerySearch} onChange={e => setGallerySearch(e.target.value)} style={{ flex: '1 1 200px' }} />
        {gallerySearch && <button type="button" className="btn btn-secondary" onClick={() => setGallerySearch('')}>{t('loc.clearSearch')}</button>}
        <select className="select-control" aria-label={t('collection.sortBy')} value={gallerySort} onChange={e => setGallerySort(e.target.value)} style={{ width: 'auto' }}>
          <option value="name-asc">{t('collection.sort.name-asc')}</option>
          <option value="qty-desc">{t('collection.sort.qty-desc')}</option>
        </select>
        {locationsReady && <span style={{ color: 'var(--text-secondary)' }}>{galleryLocations.length} / {locations.length}</span>}
      </div>
      {isArchive && <p style={{ color: 'var(--text-secondary)', marginBottom: '1rem' }}>{t('loc.graveyardStorageHint')}</p>}
      {locationsFeedback}
      {locationsReady && !locationsLoading && !locationsError && galleryLocations.length === 0 && (
        <div className="read-state read-state-initial">
          <h3>{t(unitFilter !== 'all' && !gallerySearch ? 'storageUnit.noContainers' : locations.length ? 'loc.noMatchingLocations' : 'loc.noLocations')}</h3>
          {gallerySearch ? (
            <button type="button" className="btn btn-secondary" onClick={() => setGallerySearch('')}>{t('loc.clearSearch')}</button>
          ) : (
            <>
              <p>{t('loc.noLocationsHint')}</p>
              <button type="button" className="btn btn-primary" onClick={() => setShowCreate(true)}>
                <Plus size={16} aria-hidden="true" /> {t('loc.createContainer')}
              </button>
            </>
          )}
        </div>
      )}
      <div className="storage-gallery-grid">
        {galleryLocations.map(location => (
          <div key={location.id} className="glass-panel storage-gallery-card">
          <button className="storage-gallery-open" data-open-location={location.id} onClick={() => openWorkspace(location.id)}>
            <GalleryCover cover={location.cover} />
            <div className="storage-gallery-card-info">
              <strong style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', overflowWrap: 'anywhere' }}>{!!location.locked && <Lock size={14} />}{location.name}</strong>
              <span style={{ gridColumn: 1, color: 'var(--text-secondary)', fontSize: 'var(--text-sm)' }}>{typeName(location.type)}</span>
              {location.storage_unit_name && <span style={{ gridColumn: 1, color: 'var(--text-secondary)', overflowWrap: 'anywhere' }}>{location.storage_unit_name}</span>}
              {!!location.mana_symbols?.length && (
                <span style={{ gridColumn: 1, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.3rem', marginTop: '0.5rem' }}>
                  {MANA_SYMBOLS.filter(([symbol]) => location.mana_symbols.includes(symbol)).map(([symbol, name, x]) => (
                    <span key={symbol} title={t(`dash.color.${name}`)} style={{ display: 'inline-flex' }}>
                      <svg role="img" aria-label={t(`dash.color.${name}`)} focusable="false" width="20" height="20" viewBox={`${x === null ? 0 : x - 50} 0 100 100`}>
                        {symbol === 'C' ? <>
                          <circle cx="50" cy="50" r="50" fill="var(--mana-colorless-paper)" />
                          <path fill="var(--mana-colorless-ink)" fillRule="evenodd" d="M50 10 90 50 50 90 10 50Z M50 30 30 50 50 70 70 50Z" />
                        </> : <image href={`${import.meta.env.BASE_URL}mana.svg`} x="-945" y="-210.002" width="1045" height="730.002" />}
                      </svg>
                    </span>
                  ))}
                </span>
              )}
              <span className="storage-card-quantity" style={{ gridColumn: 2, gridRow: '1 / 4', alignSelf: 'center', textAlign: 'right', minWidth: '3.75rem' }}>
                <strong>{location.total_cards || 0}</strong>
                <span style={{ color: 'var(--text-secondary)', fontSize: '0.9375rem', lineHeight: 1.3 }}>{t('collection.cardUnit', { count: location.total_cards || 0 })}</span>
              </span>
              {location.total_cards > location.total_capacity && (
                <span className="storage-capacity-warning" style={{ gridColumn: '1 / -1', marginTop: '0.5rem' }}>
                  {t('loc.overLimit', { used: location.total_cards.toLocaleString(locale), capacity: location.total_capacity.toLocaleString(locale) })}
                </span>
              )}
            </div>
          </button>
          </div>
        ))}
      </div>
      </>}
      {showCreate && <CreateContainerModal onClose={() => setShowCreate(false)} onCreate={handleCreateLocation} setsList={setsList} filterFieldOptions={filterFieldOptions} storageUnits={storageUnits} initialStorageUnitId={selectedUnit?.id ?? null} storageUnitsLoading={unitsLoading} storageUnitsError={unitsError} onRetryStorageUnits={fetchStorageUnits}>{containerImportControls}</CreateContainerModal>}
      {unitDialog}
      {coverDialog}
      {importReview}
    </section>
  );

  return (
    <DndContext
      sensors={dndSensors}
      collisionDetection={pointerWithin}
      // The dragged card travels as drag data: a card pulled OUT of a pocket is
      // not in the queue's list, so looking it up there would leave the overlay
      // empty for exactly the drags that move cards around inside the binder.
      onDragStart={({ active }) => setDraggingCard(active.data?.current?.card || unsortedCards.find(c => c.entry_id === active.id) || null)}
      onDragCancel={() => setDraggingCard(null)}
      onDragEnd={handleDragEnd}
    >
    {importReview}
    {stocktakeLocation && <StocktakeDialog location={stocktakeLocation} onClose={() => { setStocktakeLocation(null); refreshAll(); onUpdate(); }} onApplied={() => {
      setStocktakeLocation(null);
      showToast(t('stocktake.saved'), 'success');
      refreshAll();
      onUpdate?.();
    }} />}
    {labelContainer && <ContainerLabel container={labelContainer} onClose={() => setLabelContainer(null)} returnFocus={containerMenuButton.current} />}
    <div className="storage-workspace-grid">
      {containerDeckDraft && (
        <dialog
          ref={element => { if (element && !element.open) element.showModal(); }}
          onCancel={event => { event.preventDefault(); closeContainerDeck(); }}
          aria-labelledby="container-deck-title"
          aria-describedby="container-deck-hint"
          className="dialog-panel-spacing"
          style={{ margin: 'auto', width: 'min(480px, 92vw)', maxHeight: '90dvh', overflowY: 'auto', background: 'var(--bg-secondary)', color: 'var(--text-strong)', border: '1px solid var(--border-glass)', borderRadius: 'var(--radius-sm)' }}
        >
          <form onSubmit={handleCreateContainerDeck} aria-busy={creatingContainerDeck}>
            <h2 id="container-deck-title" style={{ marginTop: 0 }}>{t('deck.createDeck')}</h2>
            <p id="container-deck-hint" style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', lineHeight: 1.5 }}>{t(isArchive ? 'loc.createGraveyardDeckHint' : 'loc.createDeckHint')}</p>
            <div className="form-group">
              <label htmlFor="container-deck-name">{t('deck.deckName')}</label>
              <input id="container-deck-name" className="input-control" required maxLength={120} autoFocus disabled={creatingContainerDeck} value={containerDeckDraft.name} onChange={event => setContainerDeckDraft(draft => ({ ...draft, name: event.target.value }))} />
            </div>
            <div className="form-group">
              <label htmlFor="container-deck-format">{t('deck.format')}</label>
              <select id="container-deck-format" className="input-control" disabled={creatingContainerDeck} value={containerDeckDraft.format} onChange={event => setContainerDeckDraft(draft => ({ ...draft, format: event.target.value }))}>
                {MTG_FORMATS.map(format => <option key={format} value={format}>{format}</option>)}
              </select>
            </div>
            {containerDeckError && <p role="alert" style={{ color: 'var(--text-negative)' }}>{containerDeckError}</p>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: '0.75rem', marginTop: '1rem' }}>
              <button type="button" className="btn btn-secondary" disabled={creatingContainerDeck} onClick={closeContainerDeck}>{t('common.cancel')}</button>
              <button type="submit" className="btn btn-primary" disabled={creatingContainerDeck || !containerDeckDraft.name.trim()}>{t(creatingContainerDeck ? 'container.creating' : 'deck.createDeck')}</button>
            </div>
          </form>
        </dialog>
      )}
      {draggingCard && (
        <DragOverlay dropAnimation={null}>
          <img
            src={draggingCard.image_url}
            alt={displayName(draggingCard)}
            style={{ width: '90px', aspectRatio: 0.718, objectFit: 'cover', borderRadius: '4px', boxShadow: 'none', cursor: 'grabbing' }}
          />
        </DragOverlay>
      )}
      {unitDialog}
      {coverDialog}
      {showCreate && (
        <CreateContainerModal
          onClose={() => setShowCreate(false)}
          onCreate={handleCreateLocation}
          setsList={setsList}
          filterFieldOptions={filterFieldOptions}
          storageUnits={storageUnits}
          initialStorageUnitId={selectedUnit?.id ?? null}
          storageUnitsLoading={unitsLoading}
          storageUnitsError={unitsError}
          onRetryStorageUnits={fetchStorageUnits}
        >{containerImportControls}</CreateContainerModal>
      )}

      {rulesComp && (
        <Modal onClose={() => setRulesComp(null)} aria-labelledby="compartment-rules-title">
          <form onSubmit={event => { event.preventDefault(); saveCompartmentRules(); }} className="glass-panel dialog-panel-spacing" style={{ width: '480px', maxWidth: '100%', maxHeight: '90vh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '0.75rem', background: 'var(--bg-secondary)' }} onClick={(e) => e.stopPropagation()}>
            <h3 id="compartment-rules-title" style={{ margin: 0 }}>{rulesComp.display_label}: {t('compartment.accepts')}</h3>
            <p style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', margin: 0 }}>
              {t('loc.rulesHint')}
            </p>
            <FilterBuilder value={compRuleDraft} onChange={setCompRuleDraft} setsList={setsList} fieldOptions={filterFieldOptions} />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.5rem' }}>
              <button type="button" className="btn btn-secondary" onClick={() => setRulesComp(null)}>{t('common.cancel')}</button>
              <button type="submit" className="btn btn-primary">{t('loc.saveRules')}</button>
            </div>
          </form>
        </Modal>
      )}

      {capacityUpdatePending && (
        <Modal onClose={cancelCapacityUpdate} returnFocus={capacityUpdatePending.returnFocus} aria-labelledby="capacity-sync-title">
          <div className="glass-panel dialog-panel-spacing" style={{ width: '400px', maxWidth: '100%', display: 'flex', flexDirection: 'column', gap: '1rem', background: 'var(--bg-secondary)' }}>
            <h3 id="capacity-sync-title" style={{ margin: 0 }}>{t('loc.syncCapacity')}</h3>
            <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', margin: 0 }}>
              {t('loc.syncCapacityPrompt', { capacity: capacityUpdatePending.capacity })}
            </p>
            {capacityError && <p role="alert">{capacityError}</p>}
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '1rem' }}>
              <button className="btn btn-secondary" disabled={capacitySaving} onClick={cancelCapacityUpdate}>{t('common.cancel')}</button>
              <button className="btn btn-secondary" disabled={capacitySaving} onClick={() => handleSetCapacity(capacityUpdatePending.id, capacityUpdatePending.capacity, false)}>{t('loc.justThisOne')}</button>
              <button className="btn btn-primary" disabled={capacitySaving} onClick={() => handleSetCapacity(capacityUpdatePending.id, capacityUpdatePending.capacity, true)}>{t('loc.applyToAll')}</button>
            </div>
          </div>
        </Modal>
      )}

      {showRulesModal && selectedLoc && (
        <Modal onClose={() => savingSettings ? false : setShowRulesModal(false)} aria-labelledby="container-settings-title">
          <form onSubmit={event => { event.preventDefault(); saveContainerSettings(); }} className="glass-panel dialog-panel-spacing container-settings-panel" style={{ width: 'var(--container-settings-width, 640px)', maxWidth: '100%', maxHeight: '90vh', overflowY: 'auto', overscrollBehavior: 'contain', display: 'flex', flexDirection: 'column', gap: '1rem', background: 'var(--bg-secondary)' }}>
            <fieldset disabled={savingSettings} style={{ border: 0, padding: 0, margin: 0, minWidth: 0, display: 'contents' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem' }}>
              <h3 id="container-settings-title" style={{ margin: 0 }}>{t('loc.containerSettings')}</h3>
              <label className="btn btn-secondary container-settings-expand">
                <input type="checkbox" /> {t('loc.expand')}
              </label>
            </div>
            <button type="button" className="btn btn-secondary" onClick={() => setCoverLocation(selectedLoc)}>{t('loc.chooseCover')}</button>
            {unitsFeedback}
            <StorageUnitSelect units={storageUnits} value={storageUnitDraft} onChange={setStorageUnitDraft} disabled={unitsLoading || unitsError} />

            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', fontSize: '0.72rem', color: 'var(--text-secondary)' }}>
              {t('loc.containerName')}
              <input
                className="input-control"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                placeholder={selectedLoc.name}
                style={{ padding: '0.35rem 0.5rem', fontSize: '0.9rem' }}
              />
            </label>

            <div className="form-group">
              <label htmlFor="container-type">{t('container.step.type')}</label>
              <select id="container-type" className="input-control" value={typeDraft} onChange={event => setTypeDraft(event.target.value)}>
                {!containerTypeKey(typeDraft) && <option value={typeDraft}>{typeDraft}</option>}
                {['Binder', 'Toploader Binder', 'Box', 'Toploader Box', 'Graded Slab Box', 'Display Shelf / Stand', 'Deck Box', 'Tin / Case', 'Other'].map(type => (
                  <option key={type} value={type}>{t(`container.type.${containerTypeKey(type)}`)}</option>
                ))}
              </select>
            </div>

            <label htmlFor="container-sleeved" style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', fontSize: '0.72rem', color: 'var(--text-secondary)' }}>
              {t('deck.sleeved')}
              <select id="container-sleeved" className="input-control" value={sleevedDraft} onChange={(e) => setSleevedDraft(Number(e.target.value))}>
                <option value={0}>{t('deck.sleevedNone')}</option>
                <option value={1}>{t('deck.sleevedOne')}</option>
                <option value={2}>{t('deck.sleevedDouble')}</option>
                <option value={3}>{t('deck.sleevedTriple')}</option>
              </select>
            </label>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.75rem' }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', fontSize: '0.72rem', color: 'var(--text-secondary)' }}>
                {t(isBinderType ? 'loc.numberOfPages' : 'loc.numberOfRows')}
                <input
                  type="number"
                  min="1"
                  max="500"
                  className="input-control"
                  value={countDraft}
                  onChange={(e) => setCountDraft(e.target.value)}
                  style={{ padding: '0.35rem 0.5rem', fontSize: '0.85rem' }}
                />
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', fontSize: '0.72rem', color: 'var(--text-secondary)' }}>
                {t(`container.${isBinderType ? 'page' : 'row'}.perLabel`)}
                <input
                  type="number"
                  min="1"
                  className="input-control"
                  value={capacityDraft}
                  onChange={(e) => setCapacityDraft(e.target.value)}
                  placeholder={t('loc.varies')}
                  style={{ padding: '0.35rem 0.5rem', fontSize: '0.85rem' }}
                />
              </label>
            </div>

            {/* Binders only: a box row shows its cards in a coverflow, where a
                shared slot has nothing to show — the pocket grid is what makes a
                stack visible. */}
            {isBinderType && (
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem' }}>
                <input
                  type="checkbox"
                  id="allowStackingOpt"
                  checked={stackingDraft}
                  onChange={(e) => setStackingDraft(e.target.checked)}
                  style={{ width: '16px', height: '16px', cursor: 'pointer', marginTop: '0.1rem', flexShrink: 0 }}
                />
                <label htmlFor="allowStackingOpt" style={{ cursor: 'pointer', margin: 0, fontSize: '0.75rem', color: 'var(--text-primary)', lineHeight: 1.35 }}>
                  <strong>{t('loc.allowStacking')}</strong>
                  <span style={{ display: 'block', color: 'var(--text-muted)', fontSize: '0.7rem' }}>
                    {t('loc.allowStackingHint')}
                  </span>
                </label>
              </div>
            )}

            <div style={{ background: 'var(--surface-1)', borderRadius: 'var(--radius-sm)', padding: '0.4rem 0.55rem', fontSize: '0.72rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              {/* Label only — the count sits in the value beside it, so this is
                  not loc.cardsCurrentlyStored, whose sentence carries a {count}
                  this row has nowhere to put. */}
              <span style={{ color: 'var(--text-muted)' }}>{t(selectedLoc.allow_stacking ? 'loc.slotsUsedLabel' : 'loc.cardsStoredLabel')}</span>
              <strong style={{ fontSize: '0.9rem', color: 'var(--text-strong)' }}>{selectedLoc.total_cards ?? 0} / {selectedLoc.total_capacity || 0}</strong>
            </div>
            {selectedLoc.total_cards > selectedLoc.total_capacity && (
              <span className="storage-capacity-warning">{t('loc.overLimit', { used: selectedLoc.total_cards.toLocaleString(locale), capacity: selectedLoc.total_capacity.toLocaleString(locale) })}</span>
            )}

            <div style={{ background: 'var(--surface-2)', border: '1px solid var(--accent-yellow)', padding: '0.6rem 0.75rem', borderRadius: 'var(--radius-sm)', fontSize: '0.72rem', color: 'var(--text-primary)', lineHeight: 1.4 }}>
              <strong>{t('loc.reorganizeWarningTitle')}</strong>
              <ul style={{ margin: '0.35rem 0 0', paddingLeft: '1.1rem' }}>
                <li>{t('loc.ruleNoteResort', { containerType: isBinderType ? t('loc.binderLower') : t('loc.boxLower') })}</li>
                <li>{t('loc.ruleNoteFilter')}</li>
                <li>{t('loc.ruleNoteCustom')}</li>
                <li>{t('loc.ruleNoteShrink', { compartment: isBinderType ? t('loc.pageLower') : t('loc.rowLower') })}</li>
              </ul>
            </div>

            <span style={{ fontSize: '0.72rem', color: 'var(--text-secondary)' }}>
              {t('loc.sortHint')}
            </span>
            <SortBuilder value={sortDraft} onChange={setSortDraft} />
            <FilterBuilder value={filterDraft} onChange={setFilterDraft} setsList={setsList} fieldOptions={filterFieldOptions} />

            {settingsError && <div role="alert"><p>{settingsError}</p><p>{t('loc.settingsPartialFailure')}</p></div>}
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '1rem' }}>
              <button type="button" className="btn btn-secondary" onClick={() => setShowRulesModal(false)}>{t('common.cancel')}</button>
              <button type="submit" className="btn btn-primary">{t('admin.saveSettings')}</button>
            </div>
            </fieldset>
          </form>
        </Modal>
      )}


      {/* Selected location detail. During mobile filing the binder stays visible
          (the recommended slot blinks in it); the compact filing bar is pinned
          at the bottom of the screen. */}
      <div className="storage-workspace-main">
        <h1 className="page-title" key={activeLocationId} ref={focusWorkspace} tabIndex={-1}>
          {selectedLoc?.name || t(activeLocationId ? 'loc.paneContainer' : 'bulk.unassignedPile')}
        </h1>
        {locationsFeedback}
        {unitsFeedback}
        <div className="view-toolbar storage-workspace-toolbar">
          <div className="storage-workspace-identity">
            <button className="btn btn-secondary" disabled={storage.bulkPending} onClick={returnToGallery} title={t('nav.storage')} aria-label={t('nav.storage')}><LayoutGrid size={16} /></button>
            {inventorySelector}
            <select
              className="select-control"
              aria-label={t('loc.selectContainer')}
              value={activeLocationId || ''}
              disabled={storage.bulkPending}
              onChange={(e) => setActiveLocationId(parseInt(e.target.value, 10))}
              style={{ fontSize: '1rem', fontWeight: 'bold', maxWidth: '100%' }}
            >
              <option value="" disabled>{t('loc.selectContainer')}</option>
              {locations.slice().sort((a, b) => a.name.localeCompare(b.name)).map(loc => <option key={loc.id} value={loc.id}>{loc.locked ? `${t('compartment.locked')}: ` : ''}{loc.storage_unit_name && `${loc.storage_unit_name} · `}{loc.name} ({typeName(loc.type)})</option>)}
            </select>
            {selectedLoc && (
              <div className="storage-container-summary">
                <span>
                  <Layers size={16} aria-hidden="true" />
                  <span>{t('deck.sleeved')}: {t(['deck.sleevedNone', 'deck.sleevedOne', 'deck.sleevedDouble', 'deck.sleevedTriple'][selectedLoc.sleeved ?? 0])}</span>
                </span>
                <span>
                  <ClipboardCheck size={16} aria-hidden="true" />
                  <span>{t('stocktake.lastChecked', { date: selectedLoc.last_checked_at ? new Date(selectedLoc.last_checked_at).toLocaleString(locale) : t('stocktake.never') })}</span>
                </span>
              </div>
            )}
            {selectedLoc && !!selectedLoc.locked && (
              <button type="button" className="btn btn-secondary" onClick={handleToggleContainerLock} title={t('loc.lockedBadgeHint')} style={{ borderColor: 'var(--accent-yellow)', color: 'var(--accent-yellow)' }}>
                <Lock size={14} aria-hidden="true" /> {t('compartment.locked')}
              </button>
            )}
          </div>
          <div className="storage-workspace-controls">
            {containerViewMode === 'layout' && isBinderType && compartments.length > 0 && (
              <div className="storage-page-nav" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={activePageIndex <= 0}
                  onClick={() => setActivePageIndex(prev => {
                    if (isMobile) return Math.max(0, prev - 1);
                    const { spread } = binderSpread(prev);
                    return spread <= 1 ? 0 : (spread - 1) * 2 - 1;
                  })}
                  style={{ padding: '0.25rem 0.5rem', fontSize: '0.75rem' }}
                >
                  <ChevronLeft size={16} aria-hidden="true" /> {t('loc.prev')}
                </button>
                <select
                  className="select-control"
                  aria-label={t('container.page.label')}
                  value={activePageIndex}
                  onChange={(e) => {
                    if (e.target.value === '__add_new__') {
                      handleAddCompartment();
                    } else {
                      setActivePageIndex(parseInt(e.target.value, 10));
                    }
                  }}
                  style={{ fontSize: '0.75rem', padding: '0.15rem 0.35rem', fontWeight: 600 }}
                >
                  {compartments.map((c, idx) => (
                    <option key={c.id} value={idx}>
                      {c.display_label || t('loc.pageName', { number: idx + 1 })} ({idx + 1}/{compartments.length}){(c.capacity_count ?? c.count) > c.capacity ? ` · ${t('loc.overLimit', { used: (c.capacity_count ?? c.count).toLocaleString(locale), capacity: c.capacity.toLocaleString(locale) })}` : ''}
                    </option>
                  ))}
                  <option value="__add_new__" disabled={!!selectedLoc.locked}>+ {t('loc.addPage')}</option>
                </select>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={isMobile
                    ? activePageIndex >= compartments.length - 1
                    : binderSpread(activePageIndex).spread * 2 + 1 >= compartments.length}
                  onClick={() => setActivePageIndex(prev => {
                    // Next spread's left page — the opening spread has none, so
                    // stepping off page 1 lands on page 2.
                    const next = isMobile ? prev + 1 : binderSpread(prev).spread * 2 + 1;
                    return next < compartments.length ? next : prev;
                  })}
                  style={{ padding: '0.25rem 0.5rem', fontSize: '0.75rem' }}
                >
                  {t('loc.next')} <ChevronRight size={16} aria-hidden="true" />
                </button>
              </div>
            )}
          
            <div className="storage-workspace-actions">
            {selectedLoc && <>
            {!filingMode && !moveMode && (
              <div style={{ display: 'flex', background: 'var(--surface-2)', padding: '2px', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-glass)' }}>
                <button
                  type="button"
                  className={`btn btn-icon-only ${containerViewMode === 'layout' ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setContainerViewMode('layout')}
                  style={{ borderRadius: 'var(--radius-sm)', padding: '0.25rem 0.35rem', width: '28px', height: '24px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
                  title={t('loc.physicalLayout')}
                  aria-label={t('loc.physicalLayout')}
                  aria-pressed={containerViewMode === 'layout'}
                >
                  {isBinderType ? <BookOpen size={16} aria-hidden="true" /> : <Box size={16} aria-hidden="true" />}
                </button>
                <button
                  type="button"
                  className={`btn btn-icon-only ${containerViewMode === 'list' ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setContainerViewMode('list')}
                  style={{ borderRadius: 'var(--radius-sm)', padding: '0.25rem 0.35rem', width: '28px', height: '24px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
                  title={t('loc.cardGallery')}
                  aria-label={t('loc.cardGallery')}
                  aria-pressed={containerViewMode === 'list'}
                >
                  <LayoutGrid size={16} aria-hidden="true" />
                </button>
              </div>
            )}
            {containerViewMode === 'list' && !filingMode && !moveMode && (
              <div style={{ display: 'flex', background: 'var(--surface-2)', padding: '2px', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-glass)' }}>
                <button
                  type="button"
                  className="btn btn-icon-only btn-secondary"
                  disabled={containerCardScale <= 0.6}
                  onClick={() => setContainerCardScale(scale => Math.max(0.6, +(scale - 0.2).toFixed(1)))}
                  aria-label={t('loc.decreaseCardScale')}
                  title={t('loc.decreaseCardScale')}
                  style={{ borderRadius: 'var(--radius-sm)', padding: '0.25rem 0.35rem', width: '28px', height: '24px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
                >
                  <Minus size={13} />
                </button>
                <button
                  type="button"
                  className="btn btn-icon-only btn-secondary"
                  disabled={containerCardScale >= 2.5}
                  onClick={() => setContainerCardScale(scale => Math.min(2.5, +(scale + 0.2).toFixed(1)))}
                  aria-label={t('loc.increaseCardScale')}
                  title={t('loc.increaseCardScale')}
                  style={{ borderRadius: 'var(--radius-sm)', padding: '0.25rem 0.35rem', width: '28px', height: '24px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
                >
                  <Plus size={13} />
                </button>
              </div>
            )}
            {!filingMode && !moveMode && (selectedLoc.occupied_slots ?? selectedLoc.total_cards ?? 0) > 0 && (
              <button
                type="button"
                className={`btn ${storage.selectMode ? 'btn-primary' : 'btn-secondary'}`}
                disabled={storage.bulkPending || !!selectedLoc.locked}
                onClick={() => (storage.selectMode ? storage.exitSelectMode() : storage.setSelectMode(true))}
                aria-pressed={storage.selectMode}
                title={t(selectedLoc.locked ? 'loc.lockedSelectHint' : 'loc.selectHint')}
              >
                {t(storage.selectMode ? 'bulk.done' : 'collection.select')}
              </button>
            )}
            {!filingMode && !storage.selectMode && isCustom && (
              <button
                type="button"
                className={`btn ${moveMode ? 'btn-primary' : 'btn-secondary'}`}
                disabled={!!selectedLoc.locked}
                onClick={() => { setMoveMode(m => !m); setPickedEntryId(null); }}
                aria-pressed={moveMode}
                title={t(selectedLoc.locked ? 'loc.lockedArrangeHint' : 'loc.arrangeHint')}
              >
                {t(moveMode ? 'loc.doneArranging' : 'loc.arrange')}
              </button>
            )}
            </>}
            <div className="kebab-menu" style={{ marginLeft: 'auto' }} onKeyDown={event => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                setShowKebabMenu(false);
                containerMenuButton.current?.focus();
              }
            }} onBlur={event => {
              if (!event.currentTarget.contains(event.relatedTarget)) setShowKebabMenu(false);
            }}>
              <button ref={containerMenuButton} type="button" className="btn btn-secondary" aria-expanded={showKebabMenu} onClick={() => setShowKebabMenu(s => !s)}>
                {t('nav.more')}
              </button>
              {showKebabMenu && (
                <div className="kebab-dropdown">
                  {[
                  <button key={t('loc.createContainer')} type="button" className="kebab-item" onClick={() => { containerMenuButton.current?.focus(); setShowKebabMenu(false); setShowCreate(true); }}>
                    <Plus size={14} aria-hidden="true" /> {t('loc.createContainer')}
                  </button>,
                  ...(selectedLoc ? [
                  <button key={t('stocktake.title')} type="button" className="kebab-item" onClick={() => { containerMenuButton.current?.focus(); setShowKebabMenu(false); setStocktakeLocation(selectedLoc); }}>
                    <Check size={14} aria-hidden="true" /> {t('stocktake.title')}
                  </button>,
                  <button key={t('containerLabel.title')} type="button" className="kebab-item" onClick={() => { containerMenuButton.current?.focus(); setShowKebabMenu(false); setLabelContainer(selectedLoc); }}>
                    <Download size={14} aria-hidden="true" /> {t('containerLabel.title')}
                  </button>,
                  <button key={t('storageUnit.move')} type="button" className="kebab-item" disabled={unitsLoading || unitsError} onClick={() => { containerMenuButton.current?.focus(); setShowKebabMenu(false); setUnitDraft({ ...selectedLoc, mode: 'move' }); }}>
                    <Layers size={14} aria-hidden="true" /> {t('storageUnit.move')}
                  </button>,
                  <button key={t('deck.createDeck')} type="button" className="kebab-item" onClick={() => { containerMenuButton.current?.focus(); setShowKebabMenu(false); setContainerDeckError(''); setContainerDeckDraft({ location_id: selectedLoc.id, name: selectedLoc.name, format: 'Casual' }); }}>
                    <Layers size={14} aria-hidden="true" /> {t('deck.createDeck')}
                  </button>,
                  <button key={t('loc.containerSettings')} type="button" className="kebab-item" disabled={!!selectedLoc.locked} onClick={() => {
                    containerMenuButton.current?.focus();
                    setShowKebabMenu(false);
                    let sDraft = [];
                    if (selectedLoc.sort_order && selectedLoc.sort_order.startsWith('[')) {
                      try { sDraft = JSON.parse(selectedLoc.sort_order); } catch { /* ignore */ }
                    } else if (selectedLoc.sort_order && selectedLoc.sort_order !== 'custom') {
                      if (selectedLoc.sort_order === 'name-asc') sDraft = [{id: '1', by:'name', dir:'asc'}];
                      else if (selectedLoc.sort_order === 'price-desc') sDraft = [{id: '1', by:'price', dir:'desc'}];
                      else if (selectedLoc.sort_order === 'set-number') sDraft = [{id: '1', by:'set', dir:'asc'}];
                      else if (selectedLoc.sort_order === 'set-number-printing') sDraft = [{id: '1', by:'set', dir:'asc'}, {id: '2', by:'printing', dir:'asc'}];
                      else if (selectedLoc.sort_order === 'type-name') sDraft = [{id: '1', by:'type', dir:'asc'}, {id: '2', by:'name', dir:'asc'}];
                      else if (selectedLoc.sort_order === 'language') sDraft = [{id: '1', by:'language', dir:'asc'}];
                    }
                    setSortDraft(sDraft);

                    let fDraft = [];
                    if (selectedLoc.rule_type === 'compound') {
                      try {
                        const cfg = typeof selectedLoc.rule_config === 'string' ? JSON.parse(selectedLoc.rule_config) : selectedLoc.rule_config;
                        fDraft = cfg?.rules || [];
                      } catch { /* ignore */ }
                    } else if (selectedLoc.rule_type === 'alphabetical_range') {
                      let cfg = {};
                      try { cfg = typeof selectedLoc.rule_config === 'string' ? JSON.parse(selectedLoc.rule_config) : selectedLoc.rule_config; } catch { /* ignore */ }
                      if (cfg?.start) fDraft.push({ id: '1', action: 'include', field: 'name', operator: '>=', value: cfg.start });
                      if (cfg?.end) fDraft.push({ id: '2', action: 'include', field: 'name', operator: '<=', value: cfg.end });
                    }
                    setFilterDraft(fDraft);

                    setNameDraft(selectedLoc.name || '');
                    setTypeDraft(selectedLoc.type);
                    setSleevedDraft(selectedLoc.sleeved ?? 0);
                    setStorageUnitDraft(selectedLoc.storage_unit_id ?? null);
                    setStackingDraft(!!selectedLoc.allow_stacking);
                    setCountDraft(String(compartments.length));
                    const caps = compartments.map(c => c.capacity);
                    const uniform = caps.length > 0 && caps.every(c => c === caps[0]);
                    setCapacityDraft(uniform ? String(caps[0]) : '');

                    setSettingsError('');
                    setShowRulesModal(true);
                  }}>
                    <Settings size={16} aria-hidden="true" /> {t('loc.containerSettings')}
                  </button>,
                  <button key={t(isBinderType ? 'loc.addPage' : 'loc.addCompartment')} className="kebab-item" disabled={!!selectedLoc.locked} onClick={() => { setShowKebabMenu(false); handleAddCompartment(); }}>
                    <Plus size={14} /> {t(isBinderType ? 'loc.addPage' : 'loc.addCompartment')}
                  </button>,
                  <button key={t(isBinderType ? 'loc.removeLastPage' : 'loc.removeLastCompartment')} className="kebab-item"
                          disabled={!!selectedLoc.locked || compartments.length <= 1 || (cardsByCompartment.get(compartments[compartments.length-1]?.id) || []).length > 0} 
                          onClick={() => { setShowKebabMenu(false); handleRemoveCompartment(compartments[compartments.length-1].id); }}
                          title={t(selectedLoc.locked ? 'loc.containerLockedShort' : 'loc.removeLastHint')}
                  >
                    <Trash2 size={14} /> {t(isBinderType ? 'loc.removeLastPage' : 'loc.removeLastCompartment')}
                  </button>,
                  <button key={t('loc.resortContainer')} className="kebab-item" onClick={() => { setShowKebabMenu(false); startResort(false, true); }} disabled={!!selectedLoc.locked || (selectedLoc.occupied_slots ?? selectedLoc.total_cards ?? 0) === 0}>
                    <RefreshCw size={14} /> {t('loc.resortContainer')}
                  </button>,
                  <button key={t(selectedLoc.locked ? 'loc.unlockContainer' : 'loc.lockContainer')} className="kebab-item" onClick={() => { setShowKebabMenu(false); handleToggleContainerLock(); }} title={t('loc.lockKebabHint')}>
                    <Lock size={14} /> {t(selectedLoc.locked ? 'loc.unlockContainer' : 'loc.lockContainer')}
                  </button>,
                  <button key={t(isArchive ? 'loc.restoreContainer' : 'loc.archiveContainer')} className="kebab-item" disabled={containerTransferLocked || transferringContainer} aria-busy={transferringContainer}
                    title={containerTransferLocked ? t('loc.lockedTransferContainer') : undefined}
                    onClick={() => { setShowKebabMenu(false); handleTransferContainer(); }}>
                    <RefreshCw size={14} /> {t(isArchive ? 'loc.restoreContainer' : 'loc.archiveContainer')}
                  </button>,
                  <button key={t('loc.deleteContainer')} className="kebab-item" disabled={!!selectedLoc.locked} onClick={() => { setShowKebabMenu(false); handleDeleteLocation(selectedLoc.id, selectedLoc.name); }} style={{ color: 'var(--accent-red)' }}>
                    <Trash2 size={14} /> {t('loc.deleteContainer')}
                  </button>
                  ] : [])
                  ].sort((a, b) => a.key.localeCompare(b.key, locale))}
                </div>
              )}
            </div>
            </div>
          </div>
        </div>

        {storage.selectMode && (
          <fieldset disabled={storage.bulkPending} aria-busy={storage.bulkPending} className="glass-panel" style={{ minWidth: 0, margin: 0, padding: '0.6rem 0.8rem', display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap', background: 'var(--surface-2)' }}>
            <span role="status" style={{ fontWeight: 800, color: 'var(--text-strong)', fontSize: 'var(--text-sm)' }}>{t('bulk.selectedCount', { count: storage.selectedIds.size })}</span>
            <button className="btn btn-secondary" style={{ fontSize: '0.875rem', padding: '0.25rem 0.5rem' }} onClick={() => storage.setSelectedIds(new Set(selectableContainerCards.map(c => c.entry_id)))}>{t('bulk.selectAll', { count: selectableContainerCards.length })}</button>
            <button className="btn btn-secondary" style={{ fontSize: '0.875rem', padding: '0.25rem 0.5rem' }} onClick={() => storage.setSelectedIds(new Set())}>{t('bulk.clear')}</button>
            <div style={{ width: '1px', height: '20px', background: 'var(--border-glass)' }} />
            {!isArchive && (
            <AddToDeckSelect
              onAdd={(id) => storage.runBulk('add_to_deck', id)}
              disabled={storage.bulkPending || !storage.selectedIds.size}
              style={{ fontSize: '0.875rem', padding: '0.25rem 0.4rem', maxWidth: '160px' }}
            />
            )}
            <label className="control-label" htmlFor="storage-bulk-target">{t('loc.moveSelectedTo')}</label>
            <select
              id="storage-bulk-target"
              className="select-control"
              value={storage.bulkMoveTarget}
              onChange={(e) => storage.setBulkMoveTarget(e.target.value)}
              style={{ fontSize: '0.875rem', padding: '0.25rem 0.4rem', minWidth: '150px' }}
            >
              <option value="">{t('loc.selectContainer')}</option>
              {locations.filter(location => location.id !== selectedLoc?.id).sort((a, b) => a.name.localeCompare(b.name)).map(location => (
                <option key={location.id} value={location.id}>{location.name}</option>
              ))}
            </select>
            <button
              className="btn btn-secondary"
              style={{ fontSize: '0.875rem', padding: '0.25rem 0.6rem' }}
              disabled={!storage.selectedIds.size || !storage.bulkMoveTarget}
              onClick={async () => {
                const target = locations.find(location => String(location.id) === storage.bulkMoveTarget);
                await storage.runBulk('move', storage.bulkMoveTarget, t('loc.confirmBulkFile', { count: storage.selectedIds.size, name: target?.name || t('loc.containerLower') }));
                storage.setBulkMoveTarget('');
              }}
            >
              {t('loc.file')}
            </button>
            <button
              className="btn btn-primary"
              style={{ fontSize: '0.875rem', padding: '0.25rem 0.6rem' }}
              disabled={!storage.selectedIds.size}
              onClick={() => storage.runBulk('move', null, t('loc.confirmRemoveFromStorage', { count: storage.selectedIds.size }))}
            >
              {t('loc.removeFromStorage')}
            </button>
            {isArchive ? (
              <>
                <button className="btn btn-secondary" style={{ fontSize: '0.875rem', padding: '0.25rem 0.6rem' }} disabled={!storage.selectedIds.size} onClick={() => storage.runBulk('list_type', 'collection')}>{t('bulk.restoreToCollection')}</button>
                <button className="btn btn-secondary" style={{ fontSize: '0.875rem', padding: '0.25rem 0.6rem' }} disabled={!storage.selectedIds.size} onClick={() => storage.runBulk('list_type', 'arena')}>{t('bulk.restoreToArena')}</button>
              </>
            ) : (
              <button className="btn btn-secondary" style={{ fontSize: '0.875rem', padding: '0.25rem 0.6rem' }} disabled={!storage.selectedIds.size} onClick={() => storage.runBulk('list_type', 'graveyard')}>
                {t('bulk.archive')}
              </button>
            )}
            <button className="btn btn-secondary" style={{ fontSize: '0.875rem', padding: '0.25rem 0.6rem' }} disabled={!storage.selectedIds.size} onClick={() => storage.runBulk('missing', true)}>
              {t('inspector.markMissing')}
            </button>
            <button className="btn btn-secondary" style={{ fontSize: '0.875rem', padding: '0.25rem 0.6rem' }} disabled={!storage.selectedIds.size} onClick={() => storage.runBulk('missing', false)}>
              {t('inspector.markFound')}
            </button>
            <button
              className="btn btn-danger"
              style={{ fontSize: '0.875rem', padding: '0.25rem 0.6rem' }}
              disabled={!storage.selectedIds.size}
              onClick={() => storage.runBulk('delete', null, t('loc.confirmDeleteFromCollection', { count: storage.selectedIds.size }))}
            >
              {t('common.delete')}
            </button>
            <button className="btn btn-secondary" style={{ fontSize: '0.875rem', padding: '0.25rem 0.5rem', marginLeft: 'auto' }} onClick={storage.exitSelectMode}>{t('bulk.done')}</button>
          </fieldset>
        )}

        {!selectedLoc ? (
          <p style={{ color: 'var(--text-secondary)' }}>{t('loc.selectPrompt')}</p>
        ) : (
          <>
            {!!selectedLoc.locked && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', background: 'var(--surface-2)', border: '1px solid var(--accent-yellow)', padding: '0.55rem 0.75rem', borderRadius: 'var(--radius-sm)', fontSize: '0.72rem', color: 'var(--text-primary)', lineHeight: 1.4 }}>
                <Lock size={16} color="var(--accent-yellow)" style={{ flexShrink: 0 }} />
                <span style={{ flex: 1 }}>{t('loc.lockedBanner')}</span>
                <button type="button" className="btn btn-secondary" onClick={handleToggleContainerLock} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', fontSize: '0.68rem', padding: '0.25rem 0.6rem', flexShrink: 0, borderColor: 'var(--accent-yellow)', color: 'var(--accent-yellow)' }}>
                  <Lock size={13} /> {t('loc.unlockContainer')}
                </button>
              </div>
            )}

            {isBinderType && !isCustom && !binderTipDismissed && (
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.6rem', background: 'var(--surface-2)', border: '1px solid var(--accent-yellow)', padding: '0.6rem 0.75rem', borderRadius: 'var(--radius-sm)', fontSize: '0.72rem', color: 'var(--text-primary)', lineHeight: 1.4 }}>
                <span style={{ flex: 1 }}>
                  {t('loc.binderTip')}
                </span>
                <button type="button" onClick={dismissBinderTip} title={t('loc.dismiss')} aria-label={t('loc.dismiss')} style={{ flexShrink: 0, background: 'transparent', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', padding: '0.1rem', lineHeight: 0 }}>
                  <X size={15} />
                </button>
              </div>
            )}

            {moveMode && (
              <div style={{ background: 'var(--surface-2)', border: '1px solid var(--accent-red)', padding: '0.5rem 0.7rem', borderRadius: 'var(--radius-sm)', fontSize: '0.72rem', color: 'var(--text-primary)' }}>
                {pickedEntryId
                  ? t(isBinderType ? 'loc.arrangeStepPocket' : 'loc.arrangeStepSlot')
                  : t('loc.arrangePick')}
              </div>
            )}

            {compartmentsLoading && <p role="status">{t('common.loading')}</p>}
            {compartmentsError && <div role="alert">
              <p>{t('loc.errLoadCompartments')}</p>
              {compartments.length > 0 && <p>{t('common.showingLastLoaded')}</p>}
              <button type="button" className="btn btn-secondary" onClick={() => fetchCompartments(activeLocationId)}>{t('common.retry')}</button>
            </div>}
            {capacityError && !capacityUpdatePending && <p role="alert">{capacityError}</p>}
            {renameFailure?.locationId === activeLocationId && <div role="alert">
              <p>{renameFailure.error}</p>
              <button type="button" className="btn btn-secondary" onClick={() => handleRenameCompartment(renameFailure.compartmentId, renameFailure.label)}>{t('common.retry')}</button>
            </div>}

            {containerViewMode === 'list' && (
              <div className="view-section" style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                <div className="view-toolbar">
                  <div className="storage-card-search">
                    <Search size={14} style={{ position: 'absolute', left: '0.55rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                    <input className="input-control" aria-label={t('shared.search')} value={containerFilters.search} onChange={(e) => setContainerFilters(filters => ({ ...filters, search: e.target.value }))} placeholder={t('collection.searchPlaceholder')} style={{ width: '100%', paddingLeft: '2rem' }} />
                  </div>
                  <button className={`btn ${showContainerFilters ? 'btn-primary' : 'btn-secondary'}`} aria-expanded={showContainerFilters} onClick={() => setShowContainerFilters(show => !show)} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                    <SlidersHorizontal size={13} /> {t('collection.filters')}
                  </button>
                  <select className="select-control" value={containerSortBy} onChange={(e) => setContainerSortBy(e.target.value)} style={{ maxWidth: '150px', fontSize: '0.875rem', padding: '0.35rem 0.5rem' }} aria-label={t('collection.sortBy')}>
                    <option value="storage">{t('loc.storageOrder')}</option>
                    {['name-asc', 'name-desc', 'price-desc', 'price-asc', 'set-asc', 'type-asc', 'rarity-desc'].map(key => <option key={key} value={key}>{t(`collection.sort.${key}`)}</option>)}
                  </select>
                </div>
                <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <input type="checkbox" id="stackContainerCardsOpt" checked={stackContainerCards} onChange={(e) => setStackContainerCards(e.target.checked)} />
                    <label htmlFor="stackContainerCardsOpt" style={{ cursor: 'pointer', margin: 0, fontSize: '0.875rem', fontWeight: 700, color: 'var(--text-strong)' }}>{t('collection.stackDuplicates')}</label>
                  </div>
                  {stackContainerCards && (
                    <>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <input type="checkbox" id="stackContainerByConditionOpt" checked={stackContainerByCondition} onChange={(e) => setStackContainerByCondition(e.target.checked)} />
                        <label htmlFor="stackContainerByConditionOpt" style={{ cursor: 'pointer', margin: 0, fontSize: '0.875rem', color: 'var(--text-secondary)' }}>{t('collection.splitByCondition')}</label>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <input type="checkbox" id="stackContainerByPrintingOpt" checked={stackContainerByPrinting} onChange={(e) => setStackContainerByPrinting(e.target.checked)} />
                        <label htmlFor="stackContainerByPrintingOpt" style={{ cursor: 'pointer', margin: 0, fontSize: '0.875rem', color: 'var(--text-secondary)' }}>{t('collection.splitByPrinting')}</label>
                      </div>
                    </>
                  )}
                </div>
                {showContainerFilters && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.5rem' }}>
                    {[
                      ['set', t('collection.allSets'), containerFilterOptions.sets],
                      ['type', t('collection.allTypes'), containerFilterOptions.types],
                      ['color', t('collection.allColors'), containerFilterOptions.colors],
                      ['rarity', t('collection.allRarities'), containerFilterOptions.rarities],
                      ['condition', t('collection.allConditions'), containerFilterOptions.conditions],
                      ['printing', t('collection.allPrintings'), containerFilterOptions.printings],
                      ['language', t('collection.allLanguages'), containerFilterOptions.languages]
                    ].map(([key, label, options]) => (
                      <select key={key} className="select-control" aria-label={label} value={containerFilters[key]} onChange={(e) => setContainerFilters(filters => ({ ...filters, [key]: e.target.value }))} style={{ fontSize: '0.875rem', padding: '0.3rem' }}>
                        <option value="">{label}</option>
                        {options.map(option => <option key={option} value={option}>{option}</option>)}
                      </select>
                    ))}
                    <select className="select-control" aria-label={t('loc.allDeckStatuses')} value={containerFilters.deckStatus} onChange={(e) => setContainerFilters(filters => ({ ...filters, deckStatus: e.target.value }))} style={{ fontSize: '0.875rem', padding: '0.3rem' }}>
                      <option value="">{t('loc.allDeckStatuses')}</option>
                      <option value="inPlay">{t('loc.inPlay')}</option>
                      <option value="notInPlay">{t('loc.notInPlay')}</option>
                    </select>
                    <button className="btn btn-secondary" onClick={() => setContainerFilters({ search: '', set: '', type: '', color: '', rarity: '', condition: '', printing: '', language: '', deckStatus: '' })} style={{ fontSize: '0.875rem', padding: '0.3rem' }}>{t('collection.clearFilters')}</button>
                  </div>
                )}
              </div>
            )}
            {containerViewMode === 'list' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                {containerListSections.map(section => (
                  <section key={section.tokens ? 'tokens' : `cards:${section.cards[0].entry_id}`} aria-label={section.label || undefined}>
                    {section.label && <h3 style={{ margin: '0 0 0.4rem', color: 'var(--text-strong)', fontSize: '0.85rem', display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                      {section.categories?.length ? section.categories.map((category, index) => (
                        <span key={`${category.field}:${index}`} style={{ borderBottom: `2px solid ${category.color}`, paddingBottom: '0.2rem' }}>{category.label}</span>
                      )) : section.label}
                    </h3>}
                    <div style={{ display: 'grid', gridTemplateColumns: `repeat(auto-fill, minmax(min(100%, ${110 * containerCardScale}px), 1fr))`, gap: '0.75rem' }}>
                      {section.cards.map(card => {
                  const selected = storage.selectedIds.has(card.entry_id);
                  const foilQuantity = card.foil_quantity ?? (card.printing === 'Holofoil' ? card.quantity : 0);
                  const reverseImage = card.reverse_card_id || section.tokens ? reverseFace(card) : null;
                  const loading = card === containerListSections[0].cards[0] ? undefined : 'lazy';
                  return (
                    <button
                      key={card.entry_id}
                      type="button"
                      className="storage-gallery-entry"
                      aria-pressed={storage.selectMode ? selected : undefined}
                      data-missing={Boolean(card.missing || card.stack_entries?.some(entry => entry.missing))}
                      disabled={storage.bulkPending}
                      onClick={() => storage.selectMode ? storage.toggleSelect(card.entry_id) : setInspectorCard(card)}
                    >
                      <span className="storage-entry-art">
                        <CardImage card={card} loading={loading} decoding="async" />
                        {reverseImage && <CardImage card={reverseImage} loading={loading} decoding="async" />}
                        {storage.selectMode && <span className="storage-selection-check" aria-hidden="true">{selected ? '✓' : ''}</span>}
                      </span>
                      {card.quantity > 1 && (
                        <span style={{ position: 'absolute', top: '0.35rem', right: '0.35rem', padding: '0.25rem 0.5rem', borderRadius: '999px', background: 'var(--media-background)', color: 'var(--media-foreground)', fontSize: '1rem', fontWeight: 800 }}>
                          ×{card.quantity}
                        </span>
                      )}
                      <strong className="storage-entry-name">{displayName(card)}</strong>
                      {renderPositions(card)}
                      <span className="storage-entry-verified">
                        {t('stocktake.lastVerified', { date: card.last_verified_at ? new Date(card.last_verified_at).toLocaleDateString(locale) : t('stocktake.never') })}
                      </span>
                      {(card.missing || card.stack_entries?.some(entry => entry.missing)) && (
                        <span className="card-missing-status">{t('inspector.missing')}</span>
                      )}
                      <CardDeckStatus card={card} />
                      {foilQuantity > 0 && (
                        <span style={{ position: 'absolute', top: '0.35rem', left: '0.35rem', padding: '2px 6px', borderRadius: '4px', fontSize: '0.7rem', fontWeight: 900, ...getPrintingBadgeStyle('Holofoil', card.foil_treatment) }}>
                          {getPrintingBadgeLabel('Holofoil', card.foil_treatment)}{foilQuantity < card.quantity && ` ${foilQuantity}/${card.quantity}`}
                        </span>
                      )}
                    </button>
                  );
                      })}
                    </div>
                  </section>
                ))}
              </div>
            )}
            <div style={{ display: containerViewMode === 'layout' ? 'flex' : 'none', flexDirection: 'column', gap: isBinderType ? '1rem' : '0.6rem' }}>
              {isBinderType ? (() => {
                if (compartments.length === 0) return null;
                const pageProps = (c, i) => ({
                  compartment: c,
                  cards: cardsByCompartment.get(c.id) || [],
                  allowStacking: !!selectedLoc.allow_stacking,
                  sortOrder: selectedLoc.sort_order,
                  setsList,
                  canRemove: i === compartments.length - 1 && compartments.length > 1 && (cardsByCompartment.get(c.id) || []).length === 0,
                  moveTargets: compartments,
                  onRename: (label) => handleRenameCompartment(c.id, label),
                  onSetCapacity: (cap, input) => handleSetCapacity(c.id, cap, false, input),
                  onRemove: () => handleRemoveCompartment(c.id),
                  onToggleLock: () => handleToggleCompartmentLock(c.id, !c.locked),
                  containerLocked: !!selectedLoc.locked,
                  onCardClick: setInspectorCard,
                  onMoveCard: handleMoveCard,
                  recommendedSpot: currentRecSpot && currentRecSpot.compartment_id === c.id ? {
                    index: Math.floor(currentRecSpot.position / 1000) - 1,
                    image_url: recCard?.image_url,
                    name: recCard ? displayName(recCard) : undefined,
                    set_name: recCard?.set_name,
                    card: recCard
                  } : null,
                  focusEntryId,
                  selectMode: storage.selectMode,
                  selectedIds: storage.selectedIds,
                  onCardLongPress: storage.arm,
                  onCardToggle: storage.toggleSelect,
                  onEditRules: openCompartmentRules,
                  placementMode: moveMode,
                  pickedEntryId,
                  onPickCard: handlePickCard,
                  onPlaceSlot: handlePlaceSlot,
                  dropEnabled: dndEnabled,
                  activeEntryId: binderActiveEntryId,
                  onActiveEntryIdChange: setBinderActiveEntryId,
                  hideFocusedCardInfo: true
                });

                let binderPages = null;
                if (isMobile) {
                  const targetIdx = Math.min(activePageIndex, compartments.length - 1);
                  const activePage = compartments[targetIdx];
                  if (!activePage) return null;
                  binderPages = (
                    <div
                      className="binder-page-container"
                      onTouchStart={handleTouchStart}
                      onTouchEnd={handleTouchEnd}
                      style={{ touchAction: 'pan-y' }}
                    >
                      <div className="binder-page-left" style={{ width: '100%' }}>
                        <CompartmentView {...pageProps(activePage, targetIdx)} locationType={selectedLoc.type} />
                      </div>
                    </div>
                  );
                } else {
                  const { leftIdx, rightIdx } = binderSpread(Math.min(activePageIndex, compartments.length - 1));
                  const left = leftIdx >= 0 ? compartments[leftIdx] : null;
                  const right = compartments[rightIdx];

                  // The missing half of an opening or closing spread still holds
                  // its side of the binder, so the page that is there stays on
                  // its own side of the spine instead of sliding across it.
                  binderPages = (
                    <div className="binder-page-container">
                      <div className="binder-page-left">
                        {left && <CompartmentView {...pageProps(left, leftIdx)} locationType={selectedLoc.type} />}
                      </div>
                      <div className="binder-spine" />
                      <div className="binder-page-right">
                        {right && <CompartmentView {...pageProps(right, rightIdx)} locationType={selectedLoc.type} />}
                      </div>
                    </div>
                  );
                }

                return (
                  <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
                    {binderPages}
                    {(() => {
                      if (!binderActiveEntryId) return null;
                      const activeCard = cardsInActiveLocation.find(c => c.entry_id === binderActiveEntryId);
                      if (!activeCard) return null;
                      const compartment = compartments.find(item => item.id === activeCard.compartment_id);
                      const slotNumber = getSlotNumber(activeCard);
                      
                      const moveSelect = selectedLoc.sort_order === 'custom' && compartments.length > 1 ? (
                        <select
                          className="select-control"
                          aria-label={t('compartment.moveTo')}
                          value=""
                          onChange={(e) => { if (e.target.value) handleMoveCard(activeCard.entry_id, parseInt(e.target.value, 10)); }}
                        >
                          <option value="">{t('compartment.moveTo')}</option>
                          {compartments.filter(t => t.id !== activeCard.compartment_id).map(t => (
                            <option key={t.id} value={t.id}>{t.display_label}</option>
                          ))}
                        </select>
                      ) : null;
                      
                      return <FocusedCardInfo card={activeCard} slotNumber={slotNumber} compartmentLabel={compartment?.display_label} moveSelect={moveSelect} />;
                    })()}
                  </div>
                );
              })() : (() => {
                if (compartments.length === 0) return compartmentsLoading || compartmentsError ? null : <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t('loc.noCompartments')}</p>;

                const activeComp = compartments.find(c => c.id === activeCompartmentId) || compartments[0];
                if (!activeComp) return null;
                const activeCompIdx = compartments.findIndex(c => c.id === activeComp.id);
                const activeCompRuleCount = Array.isArray(activeComp.assignedFilters) ? activeComp.assignedFilters.length : (activeComp.rule_config ? 1 : 0);
                const activeAcceptsLabel = activeCompRuleCount > 0 ? t('compartment.acceptsCount', { count: activeCompRuleCount }) : t('compartment.accepts');

                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    <div key={activeComp.id} className="row-flash" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', background: 'var(--surface-2)', padding: '0.4rem 0.6rem', borderRadius: 'var(--radius-sm)', flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <button className="btn btn-secondary btn-icon-only" aria-label={t('loc.prev')} disabled={activeCompIdx <= 0} onClick={() => setActiveCompartmentId(compartments[activeCompIdx - 1]?.id)} style={{ width: '24px', height: '24px', padding: 0 }}>
                          <ChevronLeft size={18} aria-hidden="true" />
                        </button>
                        <select
                          className="select-control"
                          aria-label={t('container.row.label')}
                          value={activeComp.id}
                          onChange={(e) => {
                            if (e.target.value === '__add_new__') {
                              handleAddCompartment();
                            } else {
                              setActiveCompartmentId(parseInt(e.target.value, 10));
                            }
                          }}
                          style={{ fontSize: '0.8rem', padding: '0.2rem 0.4rem' }}
                        >
                          {compartments.map(c => <option key={c.id} value={c.id}>{c.display_label}{(c.capacity_count ?? c.count) > c.capacity ? ` · ${t('loc.overLimit', { used: (c.capacity_count ?? c.count).toLocaleString(locale), capacity: c.capacity.toLocaleString(locale) })}` : ''}</option>)}
                          <option value="__add_new__" disabled={!!selectedLoc.locked}>+ {t('loc.addRow')}</option>
                        </select>
                        <button className="btn btn-secondary btn-icon-only" aria-label={t('common.next')} disabled={activeCompIdx >= compartments.length - 1} onClick={() => setActiveCompartmentId(compartments[activeCompIdx + 1]?.id)} style={{ width: '24px', height: '24px', padding: 0 }}>
                          <ChevronRight size={18} aria-hidden="true" />
                        </button>
                      </div>
                      {(activeComp.capacity_count ?? activeComp.count) > activeComp.capacity && (
                        <span className="storage-capacity-warning">{t('loc.overLimit', { used: (activeComp.capacity_count ?? activeComp.count).toLocaleString(locale), capacity: activeComp.capacity.toLocaleString(locale) })}</span>
                      )}

                      <div className="storage-row-actions">
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => {
                            const newLabel = window.prompt(t('loc.promptRename', { name: activeComp.display_label }), activeComp.label || '');
                            if (newLabel !== null) handleRenameCompartment(activeComp.id, newLabel);
                          }}
                          title={t('loc.renameRow')}
                        >
                          <Edit3 size={11} /> {t('common.rename')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => openCompartmentRules(activeComp)}
                          title={t('compartment.acceptsHintRow')}
                          style={activeCompRuleCount > 0 ? { borderColor: 'var(--accent-red)', color: 'var(--text-strong)' } : undefined}
                        >
                          {activeAcceptsLabel}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => handleToggleCompartmentLock(activeComp.id, !activeComp.locked)}
                          disabled={!!selectedLoc.locked}
                          title={t(selectedLoc.locked ? 'compartment.lockContainerRow' : activeComp.locked ? 'compartment.lockedHintRow' : 'compartment.lockHintRow')}
                          style={activeComp.locked || selectedLoc.locked ? { borderColor: 'var(--accent-yellow)', color: 'var(--accent-yellow)' } : undefined}
                        >
                          <Lock size={12} /> {t(activeComp.locked ? 'compartment.locked' : 'compartment.lock')}
                        </button>
                      </div>
                    </div>
                    
                    <CompartmentView 
                      compartment={activeComp}
                      cards={cardsByCompartment.get(activeComp.id) || []}
                      locationType={selectedLoc.type}
                      sortOrder={selectedLoc.sort_order}
                      setsList={setsList}
                      moveTargets={compartments}
                      onCardClick={setInspectorCard}
                      onMoveCard={handleMoveCard}
                      recommendedSpot={currentRecSpot && currentRecSpot.compartment_id === activeComp.id ? {
                        index: Math.floor(currentRecSpot.position / 1000) - 1,
                        image_url: recCard?.image_url,
                        name: recCard ? displayName(recCard) : undefined,
                        set_name: recCard?.set_name,
                        card: recCard
                      } : null}
                      focusEntryId={focusEntryId}
                      targetActiveIndex={currentRecSpot && currentRecSpot.compartment_id === activeComp.id ? Math.floor(currentRecSpot.position / 1000) - 1 : null}
                      selectMode={storage.selectMode}
                      selectedIds={storage.selectedIds}
                      onCardLongPress={storage.arm}
                      onCardToggle={storage.toggleSelect}
                      placementMode={moveMode}
                      pickedEntryId={pickedEntryId}
                      onPickCard={handlePickCard}
                      onPlaceSlot={handlePlaceSlot}
                    />
                  </div>
                );
              })()}
            </div>
          </>
        )}
      </div>

      {/* Unsorted queue */}
      <div className="view-section location-unsorted-col" style={{ minWidth: 0, display: isStacked && filingMode ? 'none' : 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        {filingMode ? (
          filingGuide
        ) : (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ fontSize: 'max(0.85rem, var(--unsorted-text-min, 0rem))' }}>{t('loc.unsortedCount', { count: unsortedCards.length })}</strong>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                <button
                  type="button"
                  className={`btn ${unsortedSelectMode ? 'btn-primary' : 'btn-secondary'}`}
                  aria-pressed={unsortedSelectMode}
                  onClick={() => (unsortedSelectMode ? exitUnsortedSelectMode() : setUnsortedSelectMode(true))}
                  style={{ fontSize: 'max(0.7rem, var(--unsorted-text-min, 0rem))', padding: '0.2rem 0.5rem', display: 'inline-flex', alignItems: 'center', gap: '0.25rem', height: '24px' }}
                  title={t('loc.toggleMultiSelect')}
                >
                  <MousePointerClick size={12} />
                  {t(unsortedSelectMode ? 'bulk.done' : 'collection.select')}
                </button>
                <div style={{ display: 'flex', background: 'var(--surface-2)', padding: '2px', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-glass)' }}>
                  <button
                    type="button"
                    className={`btn btn-icon-only ${unsortedViewMode === 'grid' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setUnsortedViewMode('grid')}
                    style={{ borderRadius: 'var(--radius-sm)', padding: '0.25rem 0.35rem', width: '28px', height: '24px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
                    title={t('loc.gridView')}
                    aria-label={t('loc.gridView')}
                    aria-pressed={unsortedViewMode === 'grid'}
                  >
                    <LayoutGrid size={13} />
                  </button>
                  <button
                    type="button"
                    className={`btn btn-icon-only ${unsortedViewMode === 'detail' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setUnsortedViewMode('detail')}
                    style={{ borderRadius: 'var(--radius-sm)', padding: '0.25rem 0.35rem', width: '28px', height: '24px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
                    title={t('loc.detailView')}
                    aria-label={t('loc.detailView')}
                    aria-pressed={unsortedViewMode === 'detail'}
                  >
                    <List size={13} />
                  </button>
                </div>
              </div>
            </div>

            {unsortedSelectMode && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', background: 'var(--surface-2)', padding: '0.5rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-glass)', marginTop: '0.25rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: 'max(0.75rem, var(--unsorted-text-min, 0rem))', fontWeight: 700, color: 'var(--text-strong)' }}>{t('bulk.selectedCount', { count: unsortedSelectedIds.size })}</span>
                  <div style={{ display: 'flex', gap: '0.3rem' }}>
                    <button type="button" className="btn btn-secondary" style={{ fontSize: 'max(0.65rem, var(--unsorted-text-min, 0rem))', padding: '0.15rem 0.4rem' }} onClick={() => setUnsortedSelectedIds(new Set(unsortedCards.map(c => c.entry_id)))}>{t('loc.selectAll')}</button>
                    <button type="button" className="btn btn-secondary" style={{ fontSize: 'max(0.65rem, var(--unsorted-text-min, 0rem))', padding: '0.15rem 0.4rem' }} onClick={clearUnsortedSelection}>{t('bulk.clear')}</button>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: '0.3rem' }}>
                  <label className="sr-only" htmlFor="unsorted-bulk-target">{t('loc.fileSelectedTo')}</label>
                  <select
                    id="unsorted-bulk-target"
                    className="select-control"
                    value={unsortedBulkLocation}
                    onChange={(e) => setUnsortedBulkLocation(e.target.value)}
                    style={{ fontSize: 'max(0.7rem, var(--unsorted-text-min, 0rem))', padding: '0.25rem 0.4rem', flex: 1, minWidth: 0 }}
                  >
                    <option value="">{t('loc.fileSelectedTo')}</option>
                    {locations.slice().sort((a, b) => a.name.localeCompare(b.name)).map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                  </select>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!unsortedBulkLocation || !unsortedSelectedIds.size}
                    onClick={() => {
                      if (!unsortedBulkLocation) return;
                      const locObj = locations.find(l => String(l.id) === String(unsortedBulkLocation));
                      runUnsortedBulk('move', unsortedBulkLocation, t('loc.confirmBulkFile', { count: unsortedSelectedIds.size, name: locObj?.name || t('loc.containerLower') }));
                      setUnsortedBulkLocation('');
                    }}
                    style={{ fontSize: 'max(0.7rem, var(--unsorted-text-min, 0rem))', padding: '0.25rem 0.5rem', fontWeight: 'bold' }}
                  >
                    {t('loc.file')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={!unsortedSelectedIds.size}
                    onClick={() => runUnsortedBulk('delete', null, t('bulk.confirmDelete', { count: unsortedSelectedIds.size }))}
                    style={{ fontSize: 'max(0.7rem, var(--unsorted-text-min, 0rem))', padding: '0.25rem 0.5rem' }}
                  >
                    {t('common.delete')}
                  </button>
                </div>
                {isArchive && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3rem' }}>
                    <button className="btn btn-secondary" style={{ fontSize: 'max(0.65rem, var(--unsorted-text-min, 0rem))', padding: '0.25rem 0.4rem' }} disabled={!unsortedSelectedIds.size} onClick={() => runUnsortedBulk('list_type', 'collection')}>{t('bulk.restoreToCollection')}</button>
                    <button className="btn btn-secondary" style={{ fontSize: 'max(0.65rem, var(--unsorted-text-min, 0rem))', padding: '0.25rem 0.4rem' }} disabled={!unsortedSelectedIds.size} onClick={() => runUnsortedBulk('list_type', 'arena')}>{t('bulk.restoreToArena')}</button>
                  </div>
                )}
              </div>
            )}

            <div className="storage-queue-filters" style={{ display: 'flex', gap: '0.4rem' }}>
              <input
                className="input-control" aria-label={t('shared.search')} placeholder={t('loc.searchPlaceholder')} value={unsortedFilters.search}
                onChange={(e) => setUnsortedFilters(filters => ({ ...filters, search: e.target.value }))} style={{ fontSize: 'max(0.75rem, var(--unsorted-text-min, 0rem))', padding: '0.3rem 0.5rem', flex: 1, minWidth: 0 }}
              />
              <button className={`btn ${showUnsortedFilters ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setShowUnsortedFilters(show => !show)} style={{ padding: '0.3rem 0.5rem', display: 'inline-flex', alignItems: 'center' }} title={t('collection.filters')}>
                <SlidersHorizontal size={13} />
              </button>
              <select className="select-control" aria-label={t('collection.sortBy')} value={unsortedSort} onChange={(e) => setUnsortedSort(e.target.value)} style={{ fontSize: 'max(0.7rem, var(--unsorted-text-min, 0rem))', padding: '0.3rem 0.5rem', maxWidth: '150px' }}>
                <option value="scanned-desc">{t('collection.sort.scanned-desc')}</option>
                <option value="scanned-asc">{t('collection.sort.scanned-asc')}</option>
                <option value="name-asc">{t('loc.sortAZ')}</option>
                <option value="price-desc">{t('collection.sort.price-desc')}</option>
                <option value="set-number">{t('loc.sortSetNumber')}</option>
              </select>
            </div>
            {showUnsortedFilters && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.5rem' }}>
                {[
                  ['set', t('collection.allSets'), unsortedFilterOptions.sets],
                  ['type', t('collection.allTypes'), unsortedFilterOptions.types],
                  ['color', t('collection.allColors'), unsortedFilterOptions.colors],
                  ['rarity', t('collection.allRarities'), unsortedFilterOptions.rarities],
                  ['condition', t('collection.allConditions'), unsortedFilterOptions.conditions],
                  ['printing', t('collection.allPrintings'), unsortedFilterOptions.printings],
                  ['language', t('collection.allLanguages'), unsortedFilterOptions.languages]
                ].map(([key, label, options]) => (
                  <select key={key} className="select-control" aria-label={label} value={unsortedFilters[key]} onChange={(e) => setUnsortedFilters(filters => ({ ...filters, [key]: e.target.value }))} style={{ fontSize: 'max(0.72rem, var(--unsorted-text-min, 0rem))', padding: '0.3rem' }}>
                    <option value="">{label}</option>
                    {options.map(option => <option key={option} value={option}>{key === 'color' ? t(`dash.color.${option}`) : option}</option>)}
                  </select>
                ))}
                <select className="select-control" aria-label={t('loc.allDeckStatuses')} value={unsortedFilters.deckStatus} onChange={(e) => setUnsortedFilters(filters => ({ ...filters, deckStatus: e.target.value }))} style={{ fontSize: 'max(0.72rem, var(--unsorted-text-min, 0rem))', padding: '0.3rem' }}>
                  <option value="">{t('loc.allDeckStatuses')}</option>
                  <option value="inPlay">{t('loc.inPlay')}</option>
                  <option value="notInPlay">{t('loc.notInPlay')}</option>
                </select>
                <button className="btn btn-secondary" onClick={() => setUnsortedFilters({ search: '', set: '', type: '', color: '', rarity: '', condition: '', printing: '', language: '', deckStatus: '' })} style={{ fontSize: 'max(0.72rem, var(--unsorted-text-min, 0rem))', padding: '0.3rem' }}>{t('collection.clearFilters')}</button>
              </div>
            )}

            {unsortedCards.length > 0 && !unsortedSelectMode && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={startFilingMode}
                  disabled={!activeLocationId}
                  title={t(activeLocationId ? 'loc.fileWalkHint' : 'loc.selectContainerFirst')}
                  style={{ fontSize: 'max(0.8rem, var(--unsorted-text-min, 0rem))', padding: '0.45rem', width: '100%' }}
                >
                  {t('loc.sortAndFile')}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleApplyAll}
                  disabled={!activeLocationId}
                  title={t(activeLocationId ? 'loc.autoFileHint' : 'loc.selectContainerFirst')}
                  style={{ fontSize: 'max(0.7rem, var(--unsorted-text-min, 0rem))', padding: '0.35rem', width: '100%' }}
                >
                  {t('loc.autoFileAll')}
                </button>
              </div>
            )}

            {/* Drop a filed card here to take it back out of the container. */}
            <UnsortedDropZone enabled={dndEnabled}>
            {/* ponytail: share card actions; keep each view's presentation inline. */}
            <div style={unsortedViewMode === 'grid'
              ? { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(110px, 1fr))', gap: '0.6rem', marginTop: '0.25rem' }
              : { display: 'flex', flexDirection: 'column', gap: '0.35rem', marginTop: '0.25rem' }}>
                {unsortedCards.map(card => {
                  const picked = moveMode && pickedEntryId === card.entry_id;
                  const isSelected = unsortedSelectMode && unsortedSelectedIds.has(card.entry_id);
                  const isHighlighted = picked || isSelected;
                  const rarityBorder = getCardRarityBorder(card.rarity);
                  const foilClass = getFoilOverlayClass(card.printing);
                  const printingBadgeLabel = getPrintingBadgeLabel(card.printing, card.foil_treatment);

                  return (
                    <DraggableCard
                      enabled={dndEnabled}
                      entryId={card.entry_id}
                      card={card}
                      key={card.entry_id}
                      id={`card-${card.entry_id}`}
                      className={`storage-queue-entry${card.entry_id === focusEntryId ? ' focus-flash' : ''}`}
                      aria-pressed={unsortedSelectMode ? isSelected : moveMode ? picked : undefined}
                      {...unsortedPressHandlers(card.entry_id)}
                      onClick={() => activateUnsortedCard(card)}
                      style={unsortedViewMode === 'grid' ? {
                        display: 'flex',
                        flexDirection: 'column',
                        background: isHighlighted ? 'var(--surface-2)' : 'var(--surface-1)',
                        border: isHighlighted ? '2px solid var(--accent-red)' : '1px solid var(--border-glass)',
                        borderRadius: 'var(--radius-sm)',
                        padding: '0.35rem',
                        position: 'relative',
                        cursor: 'pointer',
                        userSelect: 'none',
                        transition: 'background-color 150ms ease-out, border-color 150ms ease-out'
                      } : {
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.5rem',
                        fontSize: 'max(0.72rem, var(--unsorted-text-min, 0rem))',
                        padding: '0.4rem',
                        background: isHighlighted ? 'var(--surface-2)' : 'var(--surface-1)',
                        border: isHighlighted ? '2px solid var(--accent-red)' : '1px solid var(--border-glass)',
                        borderRadius: 'var(--radius-sm)',
                        cursor: 'pointer',
                        userSelect: 'none',
                        transition: 'background-color 150ms ease-out, border-color 150ms ease-out'
                      }}
                    >
                      {unsortedViewMode === 'grid' ? (
                        <>
                      {/* Card Thumbnail Box */}
                      <div
                        style={{
                          position: 'relative',
                          width: '100%',
                          aspectRatio: 0.718,
                          borderRadius: 'var(--radius-sm)',
                          overflow: 'hidden',
                          ...rarityBorder
                        }}
                      >
                        <CardImage card={card} loading="lazy" decoding="async" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                        {foilClass && <div className={foilClass} style={{ borderRadius: 'var(--radius-sm)' }} />}
                        
                        {/* Selected / Picked checkmark badge */}
                        {isHighlighted && (
                          <div style={{ position: 'absolute', top: '4px', right: '4px', zIndex: 20, width: '20px', height: '20px', borderRadius: '50%', background: 'var(--accent-red)', border: '2px solid var(--media-foreground)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-on-accent)', fontSize: 'max(0.75rem, var(--unsorted-text-min, 0rem))', fontWeight: 900 }}>
                            ✓
                          </div>
                        )}

                        {/* Rarity badge */}
                        <span style={{
                          position: 'absolute',
                          top: '4px',
                          left: '4px',
                          fontSize: 'max(0.5rem, var(--unsorted-text-min, 0rem))',
                          fontWeight: 900,
                          padding: '1px 3px',
                          borderRadius: '2px',
                          zIndex: 10,
                          boxShadow: 'none',
                          ...getRarityBadgeStyle(card.rarity)
                        }}>
                          {getRarityBadgeLabel(card.rarity)}
                        </span>

                        {/* Printing badge overlay */}
                        {printingBadgeLabel && (
                          <span style={{
                            position: 'absolute',
                            bottom: '4px',
                            right: '4px',
                            fontSize: 'max(0.5rem, var(--unsorted-text-min, 0rem))',
                            fontWeight: 900,
                            padding: '1px 3px',
                            borderRadius: '2px',
                            zIndex: 10,
                            border: '1px solid var(--border-glass)',
                            boxShadow: 'none',
                            ...getPrintingBadgeStyle(card.printing, card.foil_treatment)
                          }}>
                            {printingBadgeLabel}
                          </span>
                        )}
                      </div>

                      {/* Card Info */}
                      <div style={{ marginTop: '0.35rem', flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: '0.15rem' }}>
                        <div
                          style={{
                            fontSize: 'max(0.72rem, var(--unsorted-text-min, 0rem))',
                            fontWeight: isHighlighted ? 700 : 600,
                            color: 'var(--text-primary)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis'
                          }}
                        >
                          {isHighlighted ? '✓ ' : ''}{displayName(card)}
                        </div>
                        <div style={{ fontSize: 'max(0.62rem, var(--unsorted-text-min, 0rem))', color: 'var(--text-secondary)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{card.set_name || ''}</span>
                          {card.price_trend > 0 && <span style={{ color: 'var(--accent-yellow)', fontWeight: 600, flexShrink: 0 }}>{priceText(card.price_trend, card.price_currency)}</span>}
                        </div>
                      </div>
                        </>
                      ) : (
                        <>
                      <div
                        style={{ position: 'relative', width: '42px', flexShrink: 0, overflow: 'hidden', borderRadius: '4px', ...rarityBorder }}
                      >
                        <CardImage card={card} loading="lazy" decoding="async" style={{ width: '100%', aspectRatio: 0.718, objectFit: 'cover', display: 'block' }} />
                        {foilClass && <div className={foilClass} style={{ borderRadius: '4px' }} />}
                        {isHighlighted && (
                          <div style={{ position: 'absolute', inset: 0, background: 'color-mix(in srgb, var(--accent-red) 40%, transparent)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-strong)', fontWeight: 900, fontSize: 'max(0.8rem, var(--unsorted-text-min, 0rem))' }}>
                            ✓
                          </div>
                        )}
                      </div>

                      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '0.1rem' }}>
                        <div style={{ fontWeight: isHighlighted ? 700 : 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {isHighlighted ? '✓ ' : ''}{displayName(card)}
                        </div>
                        <div style={{ fontSize: 'max(0.65rem, var(--unsorted-text-min, 0rem))', color: 'var(--text-secondary)', display: 'flex', gap: '0.4rem', alignItems: 'center', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          <span>{card.set_name || t('offline.unknown')} {card.number ? `#${card.number}` : ''}</span>
                          <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '0.25rem', whiteSpace: 'normal' }}>
                          {card.condition && (
                            <span style={{ padding: '1px 3px', borderRadius: '2px', background: 'var(--surface-2)', fontSize: 'max(0.55rem, var(--unsorted-text-min, 0rem))', fontWeight: 700 }}>
                              {card.condition}
                            </span>
                          )}
                          {printingBadgeLabel && (
                            <span style={{ padding: '1px 3px', borderRadius: '2px', fontSize: 'max(0.55rem, var(--unsorted-text-min, 0rem))', fontWeight: 700, ...getPrintingBadgeStyle(card.printing, card.foil_treatment) }}>
                              {printingBadgeLabel}
                            </span>
                          )}
                          </span>
                        </div>
                      </div>

                      {card.price_trend > 0 && (
                        <span style={{ fontSize: 'max(0.7rem, var(--unsorted-text-min, 0rem))', fontWeight: 600, color: 'var(--accent-yellow)', flexShrink: 0 }}>
                          {priceText(card.price_trend, card.price_currency)}
                        </span>
                      )}
                        </>
                      )}
                    </DraggableCard>
                  );
                })}
              </div>

            {unsortedCards.length === 0 && <p style={{ fontSize: 'max(0.7rem, var(--unsorted-text-min, 0rem))', color: 'var(--text-muted)', fontStyle: 'italic', marginTop: '0.5rem' }}>{t('loc.nothingUnsorted')}</p>}
            </UnsortedDropZone>
          </>
        )}
      </div>

      {/* Filing card (mobile): the container shows the blinking slot; this card
          shows what to file, where, and which physical card it goes behind, and
          carries Locate / Placed / Skip. Replaces the full desktop guide so the
          container and the guide share one screen. */}
      {isStacked && filingMode && filingQueue[filingIndex] && (
        <div style={{ position: 'fixed', left: 0, right: 0, bottom: 'calc(6rem + env(safe-area-inset-bottom, 0px))', zIndex: 90, padding: '0 0.6rem' }}>
          <div className="glass-panel" style={{ padding: '0.7rem 0.8rem', display: 'flex', flexDirection: 'column', gap: '0.6rem', background: 'var(--bg-secondary)', boxShadow: 'none' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
              <span style={{ fontSize: '0.6rem', color: 'var(--text-muted)', fontWeight: 700, whiteSpace: 'nowrap' }}>
                {t('loc.filing')} {filingIndex + 1} / {filingQueue.length}
              </span>
              {filingBarCollapsed && (
                <span style={{ flex: 1, minWidth: 0, fontSize: '0.72rem', fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {filingQueue[filingIndex].entry.name}
                </span>
              )}
              <div style={{ display: 'flex', gap: '0.3rem', flexShrink: 0 }}>
                <button type="button" className="btn btn-secondary btn-icon-only" onClick={() => setFilingBarCollapsed(c => !c)} title={t(filingBarCollapsed ? 'loc.expand' : 'loc.collapse')} style={{ width: '26px', height: '26px', padding: 0 }}>
                  {filingBarCollapsed ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                </button>
                <button type="button" className="btn btn-secondary btn-icon-only" onClick={() => { setFilingMode(false); refreshAll(); }} title={t('loc.exitFiling')} style={{ width: '26px', height: '26px', padding: 0 }}>
                  <X size={13} />
                </button>
              </div>
            </div>

            {!filingBarCollapsed && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
              <CardImage card={filingQueue[filingIndex].entry} style={{ width: '48px', borderRadius: '4px', boxShadow: 'none', flexShrink: 0 }} />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: '0.95rem', fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {filingQueue[filingIndex].entry.name}
                </div>
                <div style={{ fontSize: '0.68rem', color: 'var(--text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {filingQueue[filingIndex].entry.set_name} &middot; {finishLabel(filingQueue[filingIndex].entry.printing, filingQueue[filingIndex].entry.foil_treatment, t)}
                </div>
              </div>
            </div>
            )}

            {currentRecSpot ? (
              <>
                <div
                  onClick={() => locateRecommendedSpot(currentRecSpot)}
                  title={t('loc.tapToSnap')}
                  style={{ background: 'var(--surface-2)', border: '1px solid var(--accent-yellow)', borderRadius: 'var(--radius-sm)', padding: '0.5rem 0.6rem', cursor: 'pointer' }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '0.5rem' }}>
                    <span style={{ fontSize: '0.6rem', color: 'var(--accent-yellow)', fontWeight: 700 }}>{t('loc.tapToLocate')}</span>
                    <strong style={{ fontSize: '0.95rem', color: 'var(--accent-yellow)', whiteSpace: 'nowrap' }}>{t('loc.slotNumber', { n: Math.floor(currentRecSpot.position / 1000) })}</strong>
                  </div>
                  {!filingBarCollapsed && (<>
                  <div style={{ fontSize: '0.72rem', color: 'var(--text-strong)', fontWeight: 600, marginTop: '0.1rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {currentRecSpot.label}
                  </div>
                  {currentRecSpot.after ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', marginTop: '0.4rem' }}>
                      <CardImage card={currentRecSpot.after} style={{ width: '26px', borderRadius: '3px', flexShrink: 0 }} />
                      <span style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t('loc.fileAfter')} <strong style={{ color: 'var(--text-strong)' }}>{currentRecSpot.after.name}</strong></span>
                    </div>
                  ) : currentRecSpot.before ? (
                    <div style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', marginTop: '0.4rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t('loc.fileBefore')} <strong style={{ color: 'var(--text-strong)' }}>{currentRecSpot.before.name}</strong></div>
                  ) : (
                    <div style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', marginTop: '0.4rem' }}>{t('loc.firstInSection')}</div>
                  )}
                  </>)}
                </div>

                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <button type="button" className="btn btn-secondary" onClick={advanceFiling} style={{ flex: 1, padding: '0.55rem', fontSize: '0.8rem' }}>{t('loc.skip')}</button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => handleFilingPlaced(filingQueue[filingIndex].entry.entry_id, currentRecSpot.location_id, currentRecSpot.compartment_id, currentRecSpot.position)}
                    style={{ flex: 2, padding: '0.55rem', fontSize: '0.85rem', fontWeight: 700 }}
                  >
                    {t('loc.placed')}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div style={{ fontSize: '0.75rem', color: 'var(--accent-red)', fontWeight: 700, textAlign: 'center' }}>
                  {t(filingQueue[filingIndex].rejected ? 'loc.rejectedRule' : 'loc.containerFull')}
                </div>
                <button type="button" className="btn btn-secondary" onClick={advanceFiling} style={{ padding: '0.55rem', fontSize: '0.82rem', fontWeight: 700 }}>{t('loc.skip')}</button>
              </>
            )}
          </div>
        </div>
      )}

      <CardInspectorModal
        onOpenDeck={onOpenDeck}
        card={inspectorCard}
        cards={inspectorCards}
        onNavigate={setInspectorCard}
        onClose={() => setInspectorCard(null)}
        onUpdate={() => { refreshAll(); onUpdate?.(); }}
        showToast={showToast}
        onViewStorage={(card) => {
          setInspectorCard(null);
          setShowGallery(false);
          setActiveLocationId(card.location_id || null);
          const compIndex = compartments.findIndex(compartment => compartment.id === card.compartment_id);
          if (compIndex !== -1) {
            setActivePageIndex(compIndex);
            setActiveCompartmentId(card.compartment_id);
            setBinderActiveEntryId(card.entry_id);
          }
        }}
      />
    </div>
    </DndContext>
  );
}

export default LocationManager;
