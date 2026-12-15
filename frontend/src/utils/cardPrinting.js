// Single source of truth for how a card's printing/finish is displayed across
// every view (Collection gallery/list, Storage visualizers, inspectors).
//
// Previously each view invented its own badge text ("HOLO" vs "Holo"), colors
// (amber/blue vs amber/gray), and foil overlay treatment, so the same card
// looked different depending on where you saw it. Everything now routes here.

// Short badge label shown on card thumbnails.
export function getPrintingBadgeLabel(printing, foilTreatment) {
  if (printing === 'Holofoil' && foilTreatment) return ({
    etched: 'Foil-etched', traditional: 'Traditional foil', textured: 'Textured foil',
    surge: 'Surge foil', galaxy: 'Galaxy foil', halo: 'Halo foil',
    raised: 'Raised foil', neon_ink: 'Neon ink foil', double_rainbow: 'Double rainbow foil',
  })[foilTreatment] || 'Foil';
  switch (printing) {
    case 'Holofoil': return 'Foil';
    default: return '';
  }
}

// Unlike a compact foil badge, a copy description must also identify nonfoil.
export function finishLabel(printing, foilTreatment, t) {
  if (printing === 'Normal') return t('priceCheck.normal');
  if (printing === 'Etched') return t('offline.finish.etched');
  if (printing !== 'Holofoil') return printing || t('offline.unknown');
  return foilTreatment ? getPrintingBadgeLabel(printing, foilTreatment) : t('card.unspecifiedFoil');
}

// Badge background/text colors.
export function getPrintingBadgeStyle(printing, foilTreatment) {
  switch (printing) {
    case 'Holofoil':
      return {
        background: ({
          traditional: '#e5cf9f',
          etched: '#b9c5d2',
          textured: '#e8ac85',
          surge: '#8dcaf4',
          galaxy: '#c5acf0',
          halo: '#f4b9d6',
          raised: '#a5d6a7',
          neon_ink: '#d3e77c',
          double_rainbow: '#86dace',
        })[foilTreatment] || '#d3ba89',
        color: '#1a1206',
      };
    default:
      return { background: 'rgba(148, 163, 184, 0.85)', color: '#0a0f1d' };
  }
}

// Returns the static foil overlay class, or null for finishes without shine.
export function getFoilOverlayClass(printing) {
  if (printing === 'Holofoil') return 'holo-shine-overlay';
  return null;
}
