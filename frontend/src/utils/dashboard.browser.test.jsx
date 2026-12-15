import { act } from 'react';
import { createRoot } from 'react-dom/client';
import Dashboard from '../components/Dashboard';
import en from '../locales/en.json';

export async function runDashboardRegressions() {
  const assert = (value, message) => { if (!value) throw new Error(message); };
  const saved = { fetch: window.fetch, act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const unpriced = { name: 'Unknown quote', quantity: 3, price_trend: 0, price_currency: 'EUR' };
  const quoted = { name: 'Priced stack', quantity: 2, price_trend: 1.25, price_currency: 'EUR' };
  const stats = {
    summary: { physicalCards: 5, totalCards: 5, totalValue: 2.5, avgCardValue: 0.5, currencies: ['EUR'],
      change30d: { available: false }, change7d: { available: true, abs: 0.25, pct: 10 } },
    recentAdditions: [unpriced], topValuable: [quoted, unpriced], types: [], rarities: [], sets: [], setProgress: [],
  };
  const points = [{ date: '2026-10-01', value: 1 }, { date: '2026-10-02', value: 2.5 }];
  const history = { '30d': points, '7d': [points[1]], '1y': [] };
  const response = body => ({ ok: true, json: async () => body });
  const choosePeriod = period => act(async () => {
    [...host.querySelectorAll('.dashboard-periods button')].find(button => button.textContent === period).click();
  });
  try {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    window.fetch = async url => {
      const { pathname, searchParams } = new URL(url, location.href);
      if (pathname === '/api/card-art/index') return response({ ids: [] });
      if (pathname === '/api/sets') return response([]);
      if (pathname === '/api/stats') return response(stats);
      if (pathname === '/api/stats/history') return response(history[searchParams.get('period')]);
      throw new Error(`Unexpected fixture request: ${url}`);
    };
    await act(async () => root.render(<Dashboard />));
    const timeline = host.querySelector('.dashboard-timeline');
    assert(timeline.querySelectorAll('tbody tr').length === 2 && timeline.textContent.includes(en['dash.comparisonUnavailable'])
      && !timeline.textContent.includes(en['dash.noPriceHistory']) && !timeline.textContent.includes(en['dash.notEnoughHistory']),
    'a populated timeline without a comparison does not claim to lack chart history');
    const [recent, priced, missing] = host.querySelectorAll('.dashboard-card-price');
    assert([recent, missing].every(node => node.textContent.includes(en['priceCheck.unavailable']) && !node.textContent.includes('€0.00'))
      && missing.textContent.includes('x3'), 'unpriced entries retain quantity without a zero quote or stack total');
    assert(priced.textContent.includes('€1.25') && priced.textContent.includes('€2.50'), 'priced stacks retain unit and total values');
    await choosePeriod('7D');
    assert(timeline.textContent.includes('+€0.25') && timeline.textContent.includes(en['dash.notEnoughHistory'])
      && timeline.querySelectorAll('tbody tr').length === 1, 'a real comparison and single data point survive insufficient plot data');
    await choosePeriod('1Y');
    assert(timeline.textContent.includes(en['dash.noPriceHistory']) && !timeline.querySelector('table') && !timeline.textContent.includes('+€0.25'),
      'an empty period clears the previous values and comparison');
    return { passed: ['independent timeline and comparison availability', 'missing versus priced card stacks'] };
  } finally {
    await act(async () => root.unmount());
    host.remove();
    window.fetch = saved.fetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = saved.act;
  }
}
