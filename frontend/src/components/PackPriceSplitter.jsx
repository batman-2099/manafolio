import { useId, useState } from 'react';
import { currencySymbol } from '../utils/formatPrice';
import { useT } from '../utils/i18n';

// Distribute a total price paid (a pack/deck) across a set of collection
// entries, setting each card's per-card purchase_price. The split math lives
// server-side in POST /api/collection/bulk (action 'purchase_split'); this is
// just the total input + method picker for the collection bulk bar.
export default function PackPriceSplitter({ entryIds, showToast, runBulk, pending = false }) {
  const { t } = useT();
  const hintId = useId();
  const [total, setTotal] = useState('');
  const [method, setMethod] = useState('weighted');
  const [busy, setBusy] = useState(false);

  const apply = async () => {
    if (pending || busy) return;
    const amount = parseFloat(total);
    if (!(amount >= 0)) { showToast(t('split.errNoTotal'), 'error'); return; }
    if (!entryIds.length) { showToast(t('split.errNoCards'), 'error'); return; }
    setBusy(true);
    try {
      if (await runBulk('purchase_split', { total: amount, method })) setTotal('');
    } catch {
      showToast(t('split.error'), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="bulk-field" onSubmit={event => { event.preventDefault(); apply(); }}>
      <label>{t('split.totalPaid')} ({currencySymbol()})
        <input className="input-control" type="number" inputMode="decimal" step="0.01" min="0" value={total}
          disabled={pending || busy} onChange={e => setTotal(e.target.value)} placeholder="0.00" required />
      </label>
      <label>{t('split.method')}
        <select className="select-control" value={method} onChange={e => setMethod(e.target.value)}
          disabled={pending || busy} aria-describedby={hintId}>
          <option value="weighted">{t('split.byValue')}</option>
          <option value="equal">{t('split.evenly')}</option>
        </select>
      </label>
      <button className="btn btn-secondary" disabled={pending || busy || !entryIds.length}>
        {t('split.splitAcross', { count: entryIds.length })}
      </button>
      <small id={hintId}>{t('split.methodHint')}</small>
    </form>
  );
}
