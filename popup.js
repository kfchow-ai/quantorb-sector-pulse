'use strict';

const DATA_URL = 'https://www.quantorb.pro/data/daily.json';
const SITE = 'https://www.quantorb.pro';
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
const slugify = value => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const entityUrl = ticker => `${SITE}/entity/${ticker.toLowerCase()}/`;
const industryUrl = (ticker, name) => `${SITE}/industries/${ticker.toLowerCase()}-${slugify(name)}/`;
// Every outbound link opens in a new tab so the popup never navigates away from the extension.
function anchor(href, text, className, title) {
  const link = document.createElement('a');
  link.href = href;
  link.textContent = text;
  link.className = className;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.title = title;
  return link;
}
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

function freshness(date, fetchedAt) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(Date.now());
  const { year, month, day } = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const today = Date.UTC(Number(year), Number(month) - 1, Number(day));
  const source = Date.parse(`${date}T00:00:00Z`);
  const dayMs = 24 * 60 * 60 * 1000;
  const age = (today - source) / dayMs;
  const publicationDate = Date.parse(`${fetchedAt.slice(0, 10)}T00:00:00Z`);
  const offset = fetchedAt.slice(-6);
  const offsetHour = Number(offset.slice(1, 3));
  const offsetMinute = Number(offset.slice(4, 6));
  const validOffset = fetchedAt.endsWith('Z') ||
    (offsetHour <= 14 && offsetMinute < 60 && (offsetHour !== 14 || offsetMinute === 0));
  // ponytail: weekday-only heuristic; model exchange holidays if approved.
  const weekday = new Date(today).getUTCDay();
  const latest = today - (weekday === 0 ? 2 : weekday === 6 ? 1 : 0) * dayMs;
  // Publisher convention (verified 2026-11-12): as_of_date is stamped with the HKT
  // publication date, one day ahead of the completed US session during HK morning.
  // Accept exactly that case (age === -1 with as_of == fetched_at's own date) as the
  // just-completed session; every other future-dated payload still throws.
  const publisherDated = publicationDate === source;
  if (!validOffset || Date.parse(fetchedAt) > Date.now() || source > publicationDate ||
      publicationDate - source > dayMs ||
      (age < 0 && !(age === -1 && publisherDated)) || age > 7) throw new Error('Invalid source date');
  const fresh = source === latest || (publisherDated && age === -1);
  const label = fresh
    ? `As of: ${date}` : `Data as of ${date} (${age} ${age === 1 ? 'day' : 'days'} old)`;
  return `${label} (publication date; market freshness unverified)`;
}

function snapshotFrom(data) {
  if (!data || data.schema_version !== 1 || data.is_fixture !== false || data.mfi_period !== 14) throw new Error('Invalid source');
  const { as_of_date, fetched_at } = data;
  if (!validDate(as_of_date) || typeof fetched_at !== 'string' ||
      !validDate(fetched_at.slice(0, 10)) ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(fetched_at) ||
      Number.isNaN(Date.parse(fetched_at)) || !Array.isArray(data.sectors)) throw new Error('Invalid source');
  freshness(as_of_date, fetched_at);
  const sectors = data.sectors.filter(row => row && row.is_index !== true && SECTOR_NAMES.has(row.ticker)).map(row => ({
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

function fillRotation(el, tickers) {
  el.replaceChildren();
  if (!tickers.length) { el.textContent = '—'; return; }
  for (const [index, ticker] of tickers.entries()) {
    if (index > 0) el.appendChild(document.createTextNode(' · '));
    el.appendChild(anchor(industryUrl(ticker, SECTOR_NAMES.get(ticker)), ticker, 'rotation-link',
      `${SECTOR_NAMES.get(ticker)} sector page`));
  }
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
    const name = cell('', 'ticker');
    name.appendChild(anchor(entityUrl(sector.ticker), sector.ticker, 'ticker-link', `${sector.ticker} on QuantOrb`));
    name.appendChild(anchor(industryUrl(sector.ticker, sector.name), sector.name, 'sector-name', `${sector.name} sector page`));
    cell(sector.mfi.toFixed(2));
    cell(sector.classification, `flow-${sector.classification}`);
    const delta = sector.previous_rank === null ? null : sector.previous_rank - sector.rank;
    const move = cell(delta === null ? 'N/A' : delta > 0 ? `up ${delta}` : delta < 0 ? `down ${Math.abs(delta)}` : '—', 'move');
    if (delta === null) move.setAttribute('aria-label', 'No previous rank');
    if (delta === 0) move.setAttribute('aria-label', 'Rank unchanged');
    // Clicking anywhere on the row opens that sector's page; the anchors above stay the
    // keyboard-accessible targets, so a click on one of them is never intercepted.
    const rowUrl = industryUrl(sector.ticker, sector.name);
    tr.className = 'sector-row';
    tr.addEventListener('click', event => {
      if (event.target.closest('a')) return;
      window.open(rowUrl, '_blank', 'noopener');
    });
    rows.appendChild(tr);
  }
  byId('sector-rows').replaceChildren(rows);
  fillRotation(byId('leaders'), snapshot.rotation.leaders);
  fillRotation(byId('laggards'), snapshot.rotation.laggards);
  byId('as-of').textContent = freshness(snapshot.as_of_date, snapshot.fetched_at);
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
