import { useId, useRef, useState } from 'react';
import './CatalogueWorkbench.css';
import { Award, Search, Plus } from 'lucide-react';
import CardImage from './CardImage';
import { useT } from '../utils/i18n';
import { marketPriceText } from '../utils/formatPrice';
import { displayName } from '../utils/languages';

// Add a graded slab by the cert number printed on its label.
//
// Why this is its own flow rather than a checkbox on the normal search: the number
// on the label identifies the slab exactly, so it is the fastest and least
// error-prone way in — type eight digits and the grader tells you what the card is
// and what it scored. Nothing else in the app can do that.
//
// It stops short of picking the printing, and that is deliberate. A PSA label's
// year, brand, name and number may not distinguish every edition or treatment.
// Choosing one automatically would file the wrong printing silently — right name,
// wrong set, wrong price, and nothing on screen to reveal it. So the server returns
// candidates and the collector picks, which they can do from the slab in their hand.
export default function SlabLookup({ onAddSuccess, showToast }) {
  const { t } = useT();
  const certId = useId();
  const [cert, setCert] = useState('');
  const digits = cert.replace(/\D/g, '');
  const invalidCert = !!cert.trim() && !digits;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const [adding, setAdding] = useState(null);
  const pending = useRef(false);

  const lookup = async (e) => {
    e.preventDefault();
    if (pending.current || !digits) return;
    pending.current = true;
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const res = await fetch(`/api/collection/cert/${digits}`);
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        // The server's message names the actual problem — no token configured, a
        // rejected token, a cert PSA has never issued. All three need different
        // action from the user, so none of them can share one generic string.
        setError(body?.error || t('slab.errLookup'));
        return;
      }
      setResult(body);
    } catch (err) {
      console.error(err);
      setError(t('slab.errLookup'));
    } finally {
      pending.current = false;
      setLoading(false);
    }
  };

  const addCandidate = async (card) => {
    if (pending.current || !result) return;
    pending.current = true;
    setAdding(card.id);
    try {
      const res = await fetch('/api/collection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          card_id: card.id,
          quantity: 1,
          // A slab's condition is the grade; the column still needs a value, and
          // this one is never shown for a graded row (see CardEntryFields).
          condition: 'Near Mint',
          printing: card.printing || 'Normal',
          foil_treatment: null,
          language: card.language || 'English',
          game: card.game || result.game,
          grader: result.cert.grader,
          grade: result.cert.grade,
          cert_number: result.cert.cert_number,
        }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        showToast && showToast(body?.error || t('slab.errAdd'), 'error');
        return;
      }
      showToast && showToast(t('slab.added', {
        grader: result.cert.grader,
        grade: result.cert.grade ?? '',
        name: card.name,
      }), 'success');
      onAddSuccess && onAddSuccess();
      // Cleared so the next slab starts from an empty box. The cert is cached
      // server-side, so re-entering this one costs nothing if they want it back.
      setCert('');
      setResult(null);
    } catch (err) {
      console.error(err);
      showToast && showToast(t('slab.errAdd'), 'error');
    } finally {
      pending.current = false;
      setAdding(null);
    }
  };

  const c = result?.cert;

  return (
    <div className="slab-workbench">
      <div className="slab-query">
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', marginBottom: '0.5rem' }}>
          <Award size={20} style={{ color: 'var(--accent-yellow)' }} />
          <h2 style={{ fontSize: 'var(--text-lg)', margin: 0, color: 'var(--text-strong)' }}>{t('slab.title')}</h2>
        </div>
        <p style={{ color: 'var(--text-secondary)', fontSize: 'var(--text-sm)', lineHeight: 1.5, marginBottom: '1rem' }}>
          {t('slab.blurb')}
        </p>
        <form onSubmit={lookup} className="form-group" style={{ marginBottom: 0 }}>
          <label htmlFor={certId}>{t('slab.certPlaceholder')}</label>
          <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
            <input
              id={certId}
              type="text"
              inputMode="numeric"
              className="input-control"
              required
              value={cert}
              disabled={loading || adding !== null}
              onChange={(e) => {
                if (pending.current) return;
                setCert(e.target.value);
                setError(null);
                setResult(null);
              }}
              aria-invalid={invalidCert}
              aria-describedby={invalidCert || error ? `${certId}-error` : undefined}
              placeholder={t('card.certPlaceholder')}
              style={{ flex: 1, minWidth: '180px' }}
            />
            <button type="submit" className="btn btn-primary" disabled={loading || adding !== null || !digits} style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
              <Search size={16} /> {loading ? t('slab.looking') : t('slab.lookUp')}
            </button>
          </div>
          {(invalidCert || error) && (
            <p id={`${certId}-error`} role="alert" style={{ fontSize: 'var(--text-sm)', color: 'var(--text-negative)' }}>
              {invalidCert ? t('slab.errDigits') : error}
            </p>
          )}
        </form>
      </div>

      {c && (
        <div className="slab-certificate">
          {/* What the grader says, before any guess about which printing it is. This
              is the part that is certain, so it is shown separately from the
              candidates below, which are not. */}
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.6rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
            <span style={{ fontSize: 'var(--text-xl)', fontWeight: 800, color: 'var(--accent-yellow)' }}>
              {c.grader}{c.grade != null ? ` ${c.grade}` : ''}
            </span>
            <span style={{ fontSize: 'var(--text-md)', color: 'var(--text-strong)', fontWeight: 600 }}>{c.subject}</span>
            {c.grade == null && c.grade_label && (
              // 'AUTHENTIC' is a real PSA label: genuine, encapsulated, ungraded.
              // Showing the words is the only way to say that without implying a 0.
              <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>({c.grade_label})</span>
            )}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '0.5rem 1rem', fontSize: 'var(--text-sm)' }}>
            {[
              [t('slab.fieldCert'), c.cert_number],
              [t('slab.fieldYear'), c.year],
              [t('slab.fieldBrand'), c.brand],
              [t('slab.fieldCardNumber'), c.card_number],
              [t('slab.fieldVariety'), c.variety],
              [t('slab.fieldPopulation'), c.population],
            ].filter(([, v]) => v != null && v !== '').map(([label, v]) => (
              <div key={label}>
                <span style={{ color: 'var(--text-muted)' }}>{label} </span>
                <span style={{ color: 'var(--text-strong)', fontWeight: 600 }}>{v}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {c && (
        <div className="slab-printings">
          <h3 style={{ fontSize: 'var(--text-md)', margin: '0 0 0.35rem', color: 'var(--text-strong)' }}>{t('slab.pickPrinting')}</h3>
          <p style={{ color: 'var(--text-secondary)', fontSize: 'var(--text-sm)', lineHeight: 1.45, marginBottom: '1rem' }}>
            {t('slab.pickPrintingHint')}
          </p>
          {result.candidates?.length ? (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '0.9rem' }}>
              {result.candidates.map((card) => (
                <div key={card.id} style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                  <CardImage card={card} alt={displayName(card)} style={{ width: '100%', borderRadius: 'var(--radius-sm)' }} loading="lazy" />
                  <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-strong)', fontWeight: 600, lineHeight: 1.3 }}>{displayName(card)}</div>
                  <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', lineHeight: 1.3 }}>
                    {card.set_name} &middot; #{card.number}
                  </div>
                  {/* The raw price, labelled as such. It is the only price any
                      provider here publishes, and a slab is worth a multiple of it —
                      so it is shown as context for identifying the printing, not as
                      what the slab is worth. */}
                  <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                    {card.price_trend > 0
                      ? t('slab.rawPrice', { price: marketPriceText(card.price_trend, card.price_currency, t) })
                      : t('priceCheck.unavailable')}
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={loading || adding !== null}
                    onClick={() => addCandidate(card)}
                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.3rem', fontSize: 'var(--text-sm)', padding: '0.4rem' }}
                  >
                    <Plus size={13} /> {adding === card.id ? t('slab.adding') : t('slab.thisOne')}
                  </button>
                </div>
              ))}
            </div>
          ) : (
            // No candidates is a real outcome, not a failure: PSA grades sports
            // cards and tickets this app does not track, and a Japan-exclusive
            // printing may not be cached yet. The cert facts above still stand, so
            // say what happened rather than showing an empty grid.
            <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', lineHeight: 1.5 }}>
              {result.game ? t('slab.noCandidates') : t('slab.unsupportedGame')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
