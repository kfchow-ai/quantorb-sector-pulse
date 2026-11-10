'use strict';

const DATA_URL = 'https://www.quantorb.pro/data/daily.json';
const CACHE_KEY = 'sectorPulse';
const CACHE_TTL = 30 * 60 * 1000;
const SECTOR_NAMES = new Map([
  ['XLK', 'Information Technology'], ['XLE', 'Energy'], ['XLF', 'Financials'],
  ['XLI', 'Industrials'], ['XLV', 'Health Care'], ['XLY', 'Consumer Discretionary'],
  ['XLP', 'Consumer Staples'], ['XLB', 'Materials'], ['XLU', 'Utilities'],
  ['XLRE', 'Real Estate'], ['XLC', 'Communication Services']
]);
const CLASSIFICATIONS = new Set(['accumulation', 'distribution', 'neutral']);
const byId = id => document.getElementById(id);
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

function freshness(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(Date.now());
  const { year, month, day } = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const today = Date.UTC(Number(year), Number(month) - 1, Number(day));
  const source = Date.parse(`${date}T00:00:00Z`);
  const dayMs = 24 * 60 * 60 * 1000;
  const age = (today - source) / dayMs;
  const weekday = new Date(today).getUTCDay();
  // ponytail: weekdays only; add an exchange holiday calendar if approved.
  const latest = today - (weekday === 0 ? 2 : weekday === 6 ? 1 : 0) * dayMs;
  if (age < 0 || age > 7 || source > latest) throw new Error('Invalid source date');
  return source === latest ? '' : `Data as of ${date} (${age} ${age === 1 ? 'day' : 'days'} old)`;
}

function snapshotFrom(data) {
  if (!data || data.schema_version !== 1 || data.is_fixture !== false || data.mfi_period !== 14) throw new Error('Invalid source');
  const { as_of_date, fetched_at } = data;
  if (!validDate(as_of_date) || typeof fetched_at !== 'string' ||
      !validDate(fetched_at.slice(0, 10)) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(fetched_at) ||
      Number.isNaN(Date.parse(fetched_at)) || !Array.isArray(data.sectors)) throw new Error('Invalid source');
  freshness(as_of_date);
  const sectors = data.sectors.filter(row => row && SECTOR_NAMES.has(row.ticker)).map(row => ({
    ticker: row.ticker, name: row.name, mfi: row.mfi, rank: row.rank,
    previous_rank: row.previous_rank ?? null, classification: row.classification
  }));
  if (sectors.length !== 11 || new Set(sectors.map(row => row.ticker)).size !== 11 ||
      new Set(sectors.map(row => row.rank)).size !== 11 || sectors.some(row =>
        row.name !== SECTOR_NAMES.get(row.ticker) ||
        typeof row.mfi !== 'number' || !Number.isFinite(row.mfi) || row.mfi < 0 || row.mfi > 100 ||
        !Number.isInteger(row.rank) || row.rank < 1 || row.rank > 11 ||
        (row.previous_rank !== null && (!Number.isInteger(row.previous_rank) || row.previous_rank < 1 || row.previous_rank > 11)) ||
        !CLASSIFICATIONS.has(row.classification))) throw new Error('Invalid source');
  const allowed = new Set(sectors.map(row => row.ticker));
  const rotation = {};
  for (const label of ['leaders', 'laggards']) {
    if (!Array.isArray(data.rotation?.[label])) throw new Error('Invalid source');
    rotation[label] = [...new Set(data.rotation[label].filter(ticker => allowed.has(ticker)))];
  }
  sectors.sort((a, b) => a.rank - b.rank);
  return { schema_version: data.schema_version, is_fixture: data.is_fixture, mfi_period: data.mfi_period, as_of_date, fetched_at, sectors, rotation };
}

function render(snapshot) {
  const rows = document.createDocumentFragment();
  for (const sector of snapshot.sectors) {
    const tr = document.createElement('tr');
    const cell = (text, className = '') => {
      const td = document.createElement('td');
      td.textContent = text;
      if (className) td.className = className;
      tr.appendChild(td);
      return td;
    };
    cell(String(sector.rank));
    const name = cell(sector.ticker, 'ticker');
    const detail = document.createElement('span');
    detail.className = 'sector-name';
    detail.textContent = sector.name;
    name.appendChild(detail);
    cell(sector.mfi.toFixed(2));
    cell(sector.classification, `flow-${sector.classification}`);
    const delta = sector.previous_rank === null ? null : sector.previous_rank - sector.rank;
    const move = cell(delta === null ? 'N/A' : delta > 0 ? `up ${delta}` : delta < 0 ? `down ${Math.abs(delta)}` : '—', 'move');
    if (delta === null) move.setAttribute('aria-label', 'No previous rank');
    if (delta === 0) move.setAttribute('aria-label', 'Rank unchanged');
    rows.appendChild(tr);
  }
  byId('sector-rows').replaceChildren(rows);
  byId('leaders').textContent = snapshot.rotation.leaders.join(' · ') || '—';
  byId('laggards').textContent = snapshot.rotation.laggards.join(' · ') || '—';
  byId('as-of').textContent = freshness(snapshot.as_of_date) || `As of: ${snapshot.as_of_date}`;
  byId('fetched-at').textContent = `Fetched: ${snapshot.fetched_at}`;
  byId('status').hidden = true;
  byId('content').hidden = false;
}

async function load() {
  try {
    let cached;
    try { cached = (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY]; } catch { /* Cache miss. */ }
    const age = Date.now() - cached?.cachedAt;
    if (Number.isFinite(age) && age >= 0 && age < CACHE_TTL) {
      try {
        render(snapshotFrom(cached.snapshot));
        return;
      } catch {
        // Invalid cached data is treated as a cache miss.
      }
    }
    const response = await fetch(DATA_URL, { cache: 'no-store', credentials: 'omit', redirect: 'error' });
    if (!response.ok) throw new Error('Request failed');
    const snapshot = snapshotFrom(await response.json());
    try { await chrome.storage.local.set({ [CACHE_KEY]: { cachedAt: Date.now(), snapshot } }); } catch { /* Rendering does not depend on cache. */ }
    render(snapshot);
  } catch {
    byId('content').hidden = true;
    byId('as-of').textContent = 'As of: unavailable';
    byId('status').textContent = 'Data unavailable — check quantorb.pro';
    byId('status').hidden = false;
  }
}

load();
