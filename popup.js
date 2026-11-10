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

function snapshotFrom(data) {
  if (!data || data.schema_version !== 1 || data.is_fixture !== false) throw new Error('Invalid source');
  const { as_of_date, fetched_at } = data;
  if (!validDate(as_of_date) || typeof fetched_at !== 'string' ||
      !validDate(fetched_at.slice(0, 10)) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(fetched_at) ||
      Number.isNaN(Date.parse(fetched_at)) || !Array.isArray(data.sectors)) throw new Error('Invalid source');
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
  return { as_of_date, fetched_at, sectors, rotation };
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
    cell(delta === null ? '—' : delta > 0 ? `up ${delta}` : delta < 0 ? `down ${Math.abs(delta)}` : '—', 'move');
    rows.appendChild(tr);
  }
  byId('sector-rows').replaceChildren(rows);
  byId('leaders').textContent = snapshot.rotation.leaders.join(' · ') || '—';
  byId('laggards').textContent = snapshot.rotation.laggards.join(' · ') || '—';
  byId('as-of').textContent = `As of: ${snapshot.as_of_date}`;
  byId('fetched-at').textContent = `Fetched: ${snapshot.fetched_at}`;
  byId('status').hidden = true;
  byId('content').hidden = false;
}

async function load() {
  try {
    const cached = (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY];
    const age = Date.now() - cached?.cachedAt;
    if (Number.isFinite(age) && age >= 0 && age < CACHE_TTL) {
      try {
        render(snapshotFrom({ ...cached.snapshot, schema_version: 1, is_fixture: false }));
        return;
      } catch {
        // Invalid cached data is treated as a cache miss.
      }
    }
    const response = await fetch(DATA_URL, { cache: 'no-store', credentials: 'omit' });
    if (!response.ok) throw new Error('Request failed');
    const snapshot = snapshotFrom(await response.json());
    await chrome.storage.local.set({ [CACHE_KEY]: { cachedAt: Date.now(), snapshot } });
    render(snapshot);
  } catch {
    byId('content').hidden = true;
    byId('as-of').textContent = 'As of: unavailable';
    byId('status').textContent = 'Data unavailable — check quantorb.pro';
    byId('status').hidden = false;
  }
}

load();
