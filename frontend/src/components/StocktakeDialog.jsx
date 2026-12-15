import { useEffect, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import Modal from './Modal';
import CardImage from './CardImage';
import CardImageZoom from './CardImageZoom';
import { useT } from '../utils/i18n';
import { displayName } from '../utils/languages';
import { getPrintingBadgeLabel, getPrintingBadgeStyle } from '../utils/cardPrinting';
import { useBackGuard } from '../utils/useBackGuard';
import './LocationManager.css';

const PAGE_SIZE = 48;

export default function StocktakeDialog({ location, onClose, onApplied }) {
  const { t, locale } = useT();
  const [snapshot, setSnapshot] = useState(null);
  const [page, setPage] = useState(1);
  const [pending, setPending] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [zoomCard, setZoomCard] = useState(null);
  const [saved, setSaved] = useState(null);
  const saving = useRef(false);
  const changed = useRef(false);
  const panel = useRef(null);
  const focusAfterSave = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    fetch(`/api/locations/${location.id}/stocktake`, { signal: controller.signal })
      .then(async response => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.code || 'stocktake.loadError');
        if (controller.signal.aborted) return;
        setSnapshot(data);
        setPage(1);
        setError(null);
      }).catch(err => {
        if (!controller.signal.aborted) setError({ message: err.message.startsWith('stocktake.') ? err.message : 'stocktake.loadError' });
      }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [location.id, attempt]);

  useEffect(() => {
    if (pending || !focusAfterSave.current) return;
    const { entryId, status } = focusAfterSave.current;
    panel.current?.querySelector(`[data-copy="${entryId}:0"] [data-status="${status}"]`)?.focus({ preventScroll: true });
    focusAfterSave.current = null;
  }, [snapshot, pending]);

  const close = () => {
    if (saving.current) return false;
    if (changed.current) onApplied();
    else onClose();
  };
  useBackGuard(true, close);
  useBackGuard(!!zoomCard, () => setZoomCard(null));

  const markCopy = async (entry, copyIndex, status) => {
    if (saving.current || loading || error) return;
    saving.current = true;
    const key = `${entry.entry_id}:${copyIndex}`;
    setPending({ key, status });
    setSaved(null);
    try {
      const response = await fetch(`/api/locations/${location.id}/stocktake`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: snapshot.revision, entry_id: entry.entry_id, copy_index: copyIndex, status }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.code || 'stocktake.saveError');
      changed.current = true;
      focusAfterSave.current = { entryId: data.updated_entry_id, status };
      setSnapshot(data);
      setSaved({ name: displayName(entry) || entry.card_id, status });
    } catch (err) {
      setError({ key, message: err.message.startsWith('stocktake.') ? err.message : 'stocktake.saveError' });
    } finally {
      saving.current = false;
      setPending(null);
    }
  };

  const copies = [];
  const offset = (page - 1) * PAGE_SIZE;
  let total = 0;
  for (const entry of snapshot?.entries || []) {
    const first = Math.max(0, offset - total);
    const end = Math.min(entry.quantity, offset + PAGE_SIZE - total);
    for (let copyIndex = first; copyIndex < end; copyIndex++) copies.push({ entry, copyIndex });
    total += entry.quantity;
  }
  const pages = Math.ceil(total / PAGE_SIZE);

  return <Modal onClose={close} aria-labelledby="stocktake-title">
    <section ref={panel} className="glass-panel dialog-panel-spacing stocktake-panel">
      <div className="stocktake-heading">
        <h2 id="stocktake-title">{t('stocktake.title')}: {location.name}</h2>
        <button type="button" className="btn btn-secondary" disabled={!!pending} onClick={close}>{t('common.close')}</button>
      </div>
      <p className="stocktake-hint">{t('stocktake.hint')}</p>
      {loading && <p role="status">{t('common.loading')}</p>}
      {error && <div role="alert" className="read-state">
        <p>{t(error.message)}</p>
        <button type="button" className="btn btn-secondary" disabled={loading || !!pending} onClick={() => { setSaved(null); setAttempt(value => value + 1); }}>{t('stocktake.reload')}</button>
      </div>}
      <p className="stocktake-status" role="status">{pending ? t('stocktake.applying') : saved ? `${t(`stocktake.${saved.status}`)}: ${saved.name}` : ''}</p>
      {snapshot && !snapshot.entries.length && <p>{t('stocktake.empty')}</p>}
      {pages > 1 && <div className="storage-dialog-actions">
        <button type="button" className="btn btn-secondary" disabled={page === 1 || !!pending || loading} onClick={() => setPage(page - 1)}>{t('collection.previousPage')}</button>
        <span role="status">{t('collection.pageCount', { page, count: pages })}</span>
        <button type="button" className="btn btn-secondary" disabled={page === pages || !!pending || loading} onClick={() => setPage(page + 1)}>{t('collection.nextPage')}</button>
      </div>}
      <ul className="stocktake-grid">
        {copies.map(({ entry, copyIndex }) => {
          const key = `${entry.entry_id}:${copyIndex}`;
          const name = displayName(entry) || entry.card_id;
          const disabled = !!pending || loading || !!error;
          let allocatedCopies = 0;
          const deck = entry.deck_allocations?.find(allocation => {
            allocatedCopies += allocation.quantity;
            return copyIndex < allocatedCopies;
          });
          return <li key={key} data-copy={key} className="stocktake-card" aria-busy={pending?.key === key}>
            <button type="button" className="stocktake-image" aria-label={`${t('inspector.zoomHint')}: ${name}`} aria-haspopup="dialog" onClick={() => setZoomCard(entry)}>
              <CardImage card={entry} loading="lazy" />
            </button>
            <strong>{name} {getPrintingBadgeLabel(entry.printing) && <span style={{ ...getPrintingBadgeStyle(entry.printing, entry.foil_treatment), display: 'inline-block', fontSize: '0.75rem', padding: '2px 6px', borderRadius: '4px' }}>{getPrintingBadgeLabel(entry.printing, entry.foil_treatment)}</span>}</strong>
            <span className="stocktake-meta">{t('stocktake.lastVerified', { date: entry.last_verified_at ? new Date(entry.last_verified_at).toLocaleDateString(locale) : t('stocktake.never') })}</span>
            {deck && <span className="stocktake-meta">{t(deck.checked_out ? 'deck.inPlay' : 'deck.pulled')}: {deck.name}</span>}
            {entry.quantity > 1 && <span className="stocktake-meta">{t('stocktake.copy', { number: copyIndex + 1, total: entry.quantity })}</span>}
            {error?.key === key && <p className="stocktake-error">{t(error.message)}</p>}
            <div className="stocktake-actions" role="group" aria-label={name}>
              <button type="button" data-status="verified" className="btn stocktake-verified" disabled={disabled} aria-pressed={!entry.missing && !!entry.last_verified_at} onClick={() => markCopy(entry, copyIndex, 'verified')}>
                <Check size={16} aria-hidden="true" /> {t('stocktake.verified')}
              </button>
              <button type="button" data-status="missing" className="btn stocktake-missing" disabled={disabled} aria-pressed={!!entry.missing} onClick={() => markCopy(entry, copyIndex, 'missing')}>
                <X size={16} aria-hidden="true" /> {t('stocktake.missing')}
              </button>
            </div>
          </li>;
        })}
      </ul>
    </section>
    {zoomCard && <CardImageZoom card={zoomCard} onClose={() => setZoomCard(null)} />}
  </Modal>;
}
