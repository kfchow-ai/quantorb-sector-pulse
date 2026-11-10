'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const manifestPath = path.join(root, 'manifest.json');
assert.ok(fs.existsSync(manifestPath), 'manifest.json must exist');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
assert.equal(manifest.manifest_version, 3);
assert.equal(manifest.name, 'QuantOrb Sector Pulse');
assert.deepEqual(manifest.permissions, ['storage']);
assert.deepEqual(manifest.host_permissions, ['https://www.quantorb.pro/data/*']);
for (const key of ['optional_permissions', 'optional_host_permissions', 'content_scripts', 'background', 'externally_connectable']) {
  assert.ok(!(key in manifest), `unexpected manifest key: ${key}`);
}
assert.equal(manifest.action.default_popup, 'popup.html');
console.log('PASS manifest: MV3, one host permission, storage only, no injected scripts');

const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = 'https://www.quantorb.pro/data/daily.json';
const tickers = ['XLK', 'XLE', 'XLF', 'XLI', 'XLV', 'XLY', 'XLP', 'XLB', 'XLU', 'XLRE', 'XLC'];
const names = ['Information Technology', 'Energy', 'Financials', 'Industrials', 'Health Care',
  'Consumer Discretionary', 'Consumer Staples', 'Materials', 'Utilities', 'Real Estate', 'Communication Services'];
const sample = {
  schema_version: 1,
  is_fixture: false,
  as_of_date: '2026-11-10',
  fetched_at: '2026-11-10T15:29:35+08:00',
  sectors: tickers.map((ticker, i) => ({
    ticker, name: names[i], rank: i + 1, previous_rank: i === 0 ? 4 : i === 1 ? 1 : i === 2 ? null : i + 1,
    mfi: 40.25 + i, classification: i === 0 ? 'accumulation' : i === 1 ? 'distribution' : 'neutral',
    unapprovedField: 'DO_NOT_RENDER_PRIVATE_MARKER'
  })),
  rotation: { leaders: ['XLK', 'SPY', 'XLE'], laggards: ['XLC', 'XLRE', 'XLY'] },
  indices: [{ ticker: 'SPY', name: 'Index' }],
  unapprovedField: 'DO_NOT_RENDER_PRIVATE_MARKER'
};
sample.sectors.unshift({ ticker: 'SPY', name: 'Index' });

async function isolated(label) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `qop-${label}-`));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1,
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`]
  });
  try {
    const admin = await context.newPage();
    await admin.goto('chrome://extensions/');
    const item = admin.locator('extensions-item').filter({ hasText: manifest.name });
    await item.waitFor({ timeout: 15000 });
    const id = await item.evaluate(element => element.id);
    assert.match(id, /^[a-p]{32}$/);
    for (const key of ['installWarnings', 'runtimeErrors', 'manifestErrors']) {
      assert.deepEqual(await item.evaluate((element, key) => element.data[key] || [], key), [], `Chromium ${key}`);
    }
    console.log('PASS Chromium manifest: no install, manifest or runtime errors');
    await admin.close();
    console.log(`isolated ${label} profile: ${profile}; browser ${context.browser().version()}; extension ${id}`);
    return { context, profile, popup: `chrome-extension://${id}/popup.html` };
  } catch (error) {
    await context.close();
    fs.rmSync(profile, { recursive: true, force: true });
    throw error;
  }
}

async function dispose(session) {
  await session.context.close();
  fs.rmSync(session.profile, { recursive: true, force: true });
}

async function visible(page) {
  await page.waitForSelector('#content:not([hidden])', { timeout: 60000 });
  assert.equal(await page.locator('#sector-rows tr').count(), 11);
  assert.equal(await page.locator('footer').innerText().then(s => s.includes('Data: quantorb.pro · Not investment advice')), true);
}

async function unavailable(page) {
  await page.waitForFunction(() => document.querySelector('#status')?.textContent === 'Data unavailable — check quantorb.pro', null, { timeout: 15000 });
  assert.equal(await page.locator('#content').isVisible(), false);
  assert.match(await page.locator('#as-of').innerText(), /unavailable/i);
  assert.match(await page.locator('footer').innerText(), /Data: quantorb\.pro · Not investment advice/);
}

async function mockTests() {
  const session = await isolated('mock');
  const { context } = session;
  try {
    let mode = 'valid';
    const requests = [];
    await context.route(url, async route => {
      requests.push(route.request().url());
      if (mode === 'network') return route.abort('failed');
      if (mode === 'http') return route.fulfill({ status: 503, body: 'Unavailable' });
      const payload = structuredClone(sample);
      if (mode === 'fixture') payload.is_fixture = true;
      if (mode === 'schema') payload.schema_version = 2;
      if (mode === 'missing-date') delete payload.as_of_date;
      if (mode === 'invalid-date') payload.as_of_date = '2026-02-30';
      if (mode === 'invalid-fetched') payload.fetched_at = '2026-02-30T15:29:35+08:00';
      if (mode === 'missing-sector') payload.sectors.pop();
      if (mode === 'markup') payload.sectors[1].name = '<img src=x onerror="globalThis.injected=1">';
      if (mode === 'banned-copy') payload.sectors[1].name = '\u0041I';
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
    });
    const page = await context.newPage();
    await page.setViewportSize({ width: 520, height: 600 });
    await page.goto(session.popup);
    await page.waitForSelector('#content:not([hidden])', { timeout: 60000 });
    assert.deepEqual(await page.evaluate(() => chrome.permissions.getAll()), {
      origins: ['https://www.quantorb.pro/*'], permissions: ['storage']
    });
    console.log('PASS effective permissions: storage + https://www.quantorb.pro/* (host-wide)');
    assert.equal((await page.locator('#sector-rows tr').count()), 11);
    const layout = await page.evaluate(() => {
      const bounds = document.querySelector('footer').getBoundingClientRect();
      const main = document.querySelector('main');
      return { width: document.body.scrollWidth, innerWidth, height: document.documentElement.scrollHeight,
        footerBottom: bounds.bottom, tableBottom: document.querySelector('#sector-rows tr:last-child').getBoundingClientRect().bottom,
        mainBottom: main.getBoundingClientRect().bottom };
    });
    assert.ok(layout.width <= 520 && layout.innerWidth === 520, JSON.stringify(layout));
    assert.ok(layout.height <= 600 && layout.footerBottom <= 600, `native popup disclosure must remain visible: ${JSON.stringify(layout)}`);
    assert.ok(layout.tableBottom <= layout.mainBottom, `all 11 rows must fit: ${JSON.stringify(layout)}`);
    assert.equal(await page.locator('footer').innerText().then(s => s.includes('Data: quantorb.pro · Not investment advice')), true);
    console.log('PASS native popup: all 11 rows and disclosure fit within 520x600');
    assert.equal(requests.length, 1);
    assert.match(await page.locator('#as-of').innerText(), /2026-11-10/);
    assert.match(await page.locator('#fetched-at').innerText(), /2026-11-10T15:29:35\+08:00/);
    const rows = await page.locator('#sector-rows tr').allInnerTexts();
    assert.match(rows[0], /XLK/);
    assert.match(rows[0], /40\.25/);
    assert.match(rows[0], /accumulation/i);
    assert.match(rows[0], /up 3/i);
    assert.match(rows[1], /down 1/i);
    assert.match(rows[2], /—/);
    const initialText = await page.locator('body').innerText();
    assert.doesNotMatch(initialText, /\bSPY\b|DO_NOT_RENDER_PRIVATE_MARKER/);
    assert.match(await page.locator('#leaders').innerText(), /XLK/);
    assert.doesNotMatch(await page.locator('#leaders').innerText(), /\bSPY\b/);
    const stored = await page.evaluate(() => chrome.storage.local.get('sectorPulse'));
    assert.ok(stored.sectorPulse);
    assert.deepEqual(Object.keys(stored.sectorPulse).sort(), ['cachedAt', 'snapshot']);
    assert.deepEqual(Object.keys(stored.sectorPulse.snapshot).sort(), ['as_of_date', 'fetched_at', 'rotation', 'sectors']);
    assert.deepEqual(Object.keys(stored.sectorPulse.snapshot.sectors[0]).sort(), ['classification', 'mfi', 'name', 'previous_rank', 'rank', 'ticker']);
    assert.doesNotMatch(JSON.stringify(stored), /DO_NOT_RENDER_PRIVATE_MARKER|\bSPY\b/);
    console.log('PASS controlled render: 11 sectors, index filtered, classifications, rank movement, labels and allowlist-only cache');

    await page.reload();
    await visible(page);
    assert.equal(requests.length, 1, 'fresh cache must avoid a fetch');
    console.log('PASS 30-minute fresh cache: reopening makes zero additional requests');

    async function expire(timestamp = Date.now() - 1801000) {
      await page.evaluate(({ snapshot, timestamp }) => chrome.storage.local.set({ sectorPulse: { cachedAt: timestamp, snapshot } }),
        { snapshot: stored.sectorPulse.snapshot, timestamp });
    }
    for (const bad of ['network', 'http', 'fixture', 'schema', 'missing-date', 'invalid-date', 'invalid-fetched', 'missing-sector', 'markup', 'banned-copy']) {
      await expire();
      mode = bad;
      const before = requests.length;
      await page.reload();
      await unavailable(page);
      assert.equal(requests.length, before + 1, `${bad}: exactly one fetch after expiry`);
      assert.equal(await page.evaluate(() => globalThis.injected), undefined);
      assert.doesNotMatch(await page.locator('body').innerText(), /DO_NOT_RENDER_PRIVATE_MARKER|\bSPY\b/);
      console.log(`PASS unavailable state: ${bad}; expired cache not rendered; exactly one fetch`);
    }
    await expire(Date.now() + 60000);
    mode = 'valid';
    const beforeFuture = requests.length;
    await page.reload();
    await visible(page);
    assert.equal(requests.length, beforeFuture + 1);
    console.log('PASS future cache timestamp: rejected and refreshed');
  } finally { await dispose(session); }
}

async function liveTest() {
  const session = await isolated('live');
  try {
    const page = await session.context.newPage();
    const requests = [];
    page.on('request', request => {
      if (request.url().startsWith('https://')) requests.push(request.url());
    });
    const responsePromise = page.waitForResponse(response => response.url() === url, { timeout: 60000 });
    await page.goto(session.popup);
    const response = await responsePromise;
    assert.equal(response.status(), 200);
    const data = await response.json();
    assert.equal(data.schema_version, 1);
    assert.equal(data.is_fixture, false);
    await visible(page);
    assert.deepEqual(requests, [url]);
    const expected = data.sectors.filter(row => tickers.includes(row.ticker)).sort((a, b) => a.rank - b.rank);
    assert.equal(expected.length, 11);
    const rendered = await page.locator('#sector-rows tr').allInnerTexts();
    for (let i = 0; i < 11; i++) {
      assert.ok(rendered[i].includes(expected[i].ticker));
      assert.ok(rendered[i].includes(expected[i].name));
      assert.ok(rendered[i].includes(expected[i].mfi.toFixed(2)));
      assert.ok(rendered[i].toLowerCase().includes(expected[i].classification.toLowerCase()));
    }
    assert.ok((await page.locator('#as-of').innerText()).includes(data.as_of_date));
    assert.ok((await page.locator('#fetched-at').innerText()).includes(data.fetched_at));
    const text = await page.locator('body').innerText();
    assert.doesNotMatch(text, /\bA\u0049\b|\u0061dvisor|\u0062roker|\u0072ecommend|\bBUY\b|\bSELL\b/i);
    assert.doesNotMatch(text, /\bSPY\b|DO_NOT_RENDER_PRIVATE_MARKER/);
    if (process.env.QOP_SCREENSHOT) {
      await page.screenshot({ path: process.env.QOP_SCREENSHOT });
      const png = fs.readFileSync(process.env.QOP_SCREENSHOT);
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1280, 800]);
      console.log(`PASS live screenshot: ${process.env.QOP_SCREENSHOT} (1280x800)`);
    }
    console.log(`PASS live fetch: HTTP ${response.status()}, 11 approved rows, ${data.as_of_date}, fetched ${data.fetched_at}`);
    console.log(`PASS network scope: ${JSON.stringify(requests)}`);
    console.log('PASS live copy and as-of checks');
  } finally { await dispose(session); }
}

(async () => {
  await mockTests();
  if (!process.argv.includes('--mock-only')) await liveTest();
  console.log('ALL CHECKS PASSED');
})().catch(error => { console.error(error); process.exitCode = 1; });
