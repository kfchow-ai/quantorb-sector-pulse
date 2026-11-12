'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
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
const sampleNow = Date.parse('2026-11-10T12:00:00Z');
const tickers = ['XLK', 'XLE', 'XLF', 'XLI', 'XLV', 'XLY', 'XLP', 'XLB', 'XLU', 'XLRE', 'XLC'];
const names = ['Information Technology', 'Energy', 'Financials', 'Industrials', 'Health Care',
  'Consumer Discretionary', 'Consumer Staples', 'Materials', 'Utilities', 'Real Estate', 'Communication Services'];
const sample = {
  schema_version: 1,
  is_fixture: false,
  mfi_period: 14,
  as_of_date: '2026-11-10',
  fetched_at: '2026-11-10T15:29:35+08:00',
  sectors: tickers.map((ticker, i) => ({
    ticker, name: names[i], rank: i + 1, previous_rank: i === 0 ? 4 : i === 1 ? 1 : i === 2 ? null : i + 1,
    mfi: 40.25 + i, classification: i === 0 ? 'accumulation' : i === 1 ? 'distribution' : 'neutral',
    unapprovedField: 'DO_NOT_RENDER_PRIVATE_MARKER'
  })),
  rotation: { leaders: ['XLK', 'SPY', 'XLE'], laggards: ['XLC', 'XLRE', 'XLY'] },
  indices: [{ ticker: 'SPY', name: 'Index', is_index: true }],
  unapprovedField: 'DO_NOT_RENDER_PRIVATE_MARKER'
};
sample.sectors.unshift({ ticker: 'SPY', name: 'Index', is_index: true });
sample.sectors.push({ ...sample.sectors[1], is_index: true, mfi: 99.99 });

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

async function round2Tests() {
  const session = await isolated('round2');
  const { context } = session;
  context.setDefaultTimeout(5000);
  const received = [];
  const server = http.createServer((request, response) => {
    received.push(request.url);
    response.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    response.end(JSON.stringify(sample));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const target = `http://127.0.0.1:${server.address().port}/redirect-target.json`;
  let mode = 'valid';
  let poison = null;
  let requests = 0;
  let failures = 0;
  try {
    await context.route(url, route => {
      requests++;
      if (mode === 'redirect') return route.fulfill({ status: 302, headers: { Location: target } });
      if (mode === 'network') return route.abort('failed');
      const payload = structuredClone(sample);
      if (mode === 'poison' && poison) poison(payload);
      if (mode === 'replaced-sector') payload.sectors[1].is_index = true;
      if (mode === 'period-20') payload.mfi_period = 20;
      if (mode === 'period-missing') delete payload.mfi_period;
      if (mode === 'period-invalid') payload.mfi_period = '14';
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
    });
    const page = await context.newPage();
    await page.clock.install({ time: sampleNow });
    const settled = async active => active.waitForFunction(() =>
      !document.querySelector('#content').hidden || document.querySelector('#status').textContent === 'Data unavailable — check quantorb.pro',
    null, { timeout: 15000 });
    const check = async (name, run) => {
      try { await run(); console.log(`PASS regression: ${name}`); }
      catch (error) { failures++; console.error(`FAIL regression: ${name}: ${error.message}`); }
    };
    await page.goto(session.popup);
    await settled(page);
    await visible(page);

    await check('composite labels and independently ordered MFI', async () => {
      const rows = await page.locator('#sector-rows tr').allInnerTexts();
      assert.match(rows[0], /XLK.*40\.25/);
      assert.match(rows[10], /XLC.*50\.25/);
      assert.match(await page.locator('thead').innerText(), /composite\s+rank/i);
      assert.match(await page.locator('.rotation').innerText(), /composite/i);
      assert.equal(await page.locator('#leaders').innerText(), 'XLK · XLE');
      assert.equal(await page.locator('#laggards').innerText(), 'XLC · XLRE · XLY');
    });
    await check('missing and unchanged rank are distinct', async () => {
      const cells = page.locator('#sector-rows tr td:last-child');
      assert.equal(await cells.nth(2).innerText(), 'N/A');
      assert.equal(await cells.nth(3).innerText(), '—');
      assert.match(await page.locator('#rank-legend').innerText(), /N\/A.*no previous rank.*—.*unchanged/i);
      assert.match(await cells.nth(2).getAttribute('aria-label'), /no previous rank/i);
      assert.match(await cells.nth(3).getAttribute('aria-label'), /unchanged/i);
    });
    for (const bad of ['period-20', 'period-missing', 'period-invalid']) {
      await check(`network ${bad} is unavailable`, async () => {
        mode = bad;
        await page.evaluate(() => chrome.storage.local.clear());
        const before = requests;
        await page.reload();
        await settled(page);
        assert.equal(await page.locator('#content').isVisible(), false);
        assert.equal(await page.locator('#status').innerText(), 'Data unavailable — check quantorb.pro');
        assert.equal(requests, before + 1);
      });
    }
    // Table-driven poisoned payloads for the snapshotFrom validation branches
    // (R2 LOW finding #3): each mutation hits one branch; every case must land
    // in the unavailable state. Non-array rotation values exercise the
    // !Array.isArray branch; entries inside a rotation array that are not
    // approved tickers are silently dropped by design (indices like SPY), so
    // they are not unavailable cases.
    const poisonings = [
      ['duplicate tickers', payload => {
        const xlf = payload.sectors.find(row => row.ticker === 'XLF');
        const xli = payload.sectors.find(row => row.ticker === 'XLI');
        xlf.rank = xli.rank;
        xli.rank = 3;
        xli.ticker = 'XLE';
        xli.name = 'Energy';
      }],
      ['duplicate ranks', payload => { payload.sectors.find(row => row.ticker === 'XLF').rank = 1; }],
      ['mfi above range', payload => { payload.sectors.find(row => row.ticker === 'XLU').mfi = 100.5; }],
      ['mfi below range', payload => { payload.sectors.find(row => row.ticker === 'XLU').mfi = -0.5; }],
      ['invalid classification', payload => { payload.sectors.find(row => row.ticker === 'XLV').classification = 'staking'; }],
      ['classification case mismatch', payload => { payload.sectors.find(row => row.ticker === 'XLV').classification = 'Accumulation'; }],
      ['previous_rank above range', payload => { payload.sectors.find(row => row.ticker === 'XLP').previous_rank = 12; }],
      ['previous_rank below range', payload => { payload.sectors.find(row => row.ticker === 'XLP').previous_rank = 0; }],
      ['rotation leaders is a string', payload => { payload.rotation.leaders = 'XLK, XLE'; }],
      ['rotation leaders is a number', payload => { payload.rotation.leaders = 42; }],
      ['rotation label missing', payload => { delete payload.rotation.laggards; }],
      ['rotation is not an object', payload => { payload.rotation = 'garbage'; }]
    ];
    for (const [name, mutate] of poisonings) {
      await check(`network poisoned payload: ${name} is unavailable`, async () => {
        mode = 'poison';
        poison = mutate;
        await page.evaluate(() => chrome.storage.local.clear());
        const before = requests;
        await page.reload();
        await settled(page);
        assert.equal(requests, before + 1);
        assert.equal(await page.locator('#content').isVisible(), false);
        assert.equal(await page.locator('#status').innerText(), 'Data unavailable — check quantorb.pro');
      });
    }
    poison = null;
    mode = 'valid';
    for (const bad of ['mfi_period', 'is_fixture', 'schema_version', 'flagged-index', 'legacy']) {
      await check(`fresh cache ${bad} is rejected and refetched`, async () => {
        const snapshot = structuredClone(sample);
        if (bad === 'mfi_period') snapshot.mfi_period = 20;
        if (bad === 'is_fixture') snapshot.is_fixture = true;
        if (bad === 'schema_version') snapshot.schema_version = 2;
        if (bad === 'flagged-index') snapshot.sectors[1].is_index = true;
        if (bad === 'legacy') { delete snapshot.mfi_period; delete snapshot.is_fixture; delete snapshot.schema_version; }
        snapshot.sectors[1].mfi = 99.99;
        await page.evaluate(({ snapshot, timestamp }) => chrome.storage.local.set({ sectorPulse: { cachedAt: timestamp, snapshot } }), { snapshot, timestamp: sampleNow });
        mode = 'valid';
        const before = requests;
        await page.reload();
        await settled(page);
        assert.equal(requests, before + 1);
        assert.doesNotMatch(await page.locator('#sector-rows').innerText(), /99\.99/);
        await visible(page);
      });
    }
    await check('a flagged index in the fresh cache cannot replace a sector', async () => {
      const snapshot = structuredClone(sample);
      snapshot.sectors[1].is_index = true;
      snapshot.sectors[1].mfi = 99.99;
      await page.evaluate(({ snapshot, timestamp }) => chrome.storage.local.set({ sectorPulse: { cachedAt: timestamp, snapshot } }),
        { snapshot, timestamp: sampleNow });
      mode = 'replaced-sector';
      const before = requests;
      await page.reload();
      await settled(page);
      assert.equal(requests, before + 1);
      await unavailable(page);
      assert.equal(await page.locator('#sector-rows tr').count(), 0);
      assert.doesNotMatch(await page.locator('body').innerText(), /99\.99/);
      mode = 'valid';
    });
    for (const operation of ['get', 'set']) {
      await check(`cache ${operation} rejection still renders network data`, async () => {
        mode = 'valid';
        await page.evaluate(() => chrome.storage.local.clear());
        const errorPage = await context.newPage();
        try {
          await errorPage.addInitScript(operation => {
            chrome.storage.local[operation] = async () => { throw new Error('storage error'); };
          }, operation);
          const before = requests;
          await errorPage.goto(session.popup);
          await settled(errorPage);
          assert.equal(requests, before + 1);
          assert.equal(await errorPage.locator('#content').isVisible(), true, 'valid network data must remain visible');
          await visible(errorPage);
          assert.match(await errorPage.locator('#as-of').innerText(), /2026-11-10/);
        } finally { await errorPage.close(); }
      });
    }
    await check('redirect sends no request to a second URL', async () => {
      mode = 'redirect';
      await page.evaluate(() => chrome.storage.local.clear());
      const redirectPage = await context.newPage();
      const outbound = [];
      redirectPage.on('request', request => { if (/^https?:/.test(request.url())) outbound.push(request.url()); });
      try {
        const before = requests;
        await redirectPage.goto(session.popup);
        await settled(redirectPage);
        assert.equal(requests, before + 1);
        assert.deepEqual(outbound, [url]);
        assert.deepEqual(received, []);
        assert.equal(await redirectPage.locator('#content').isVisible(), false);
        assert.equal(await redirectPage.locator('#status').innerText(), 'Data unavailable — check quantorb.pro');
      } finally { await redirectPage.close(); }
    });
    await check('TTL boundary rejects cache at exactly 30 minutes', async () => {
      mode = 'valid';
      const frozen = sampleNow;
      const snapshot = structuredClone(sample);
      snapshot.sectors[1].mfi = 99.99;
      const clockPage = await context.newPage();
      try {
        await clockPage.clock.setFixedTime(frozen);
        await page.evaluate(({ snapshot, timestamp }) => chrome.storage.local.set({ sectorPulse: { cachedAt: timestamp, snapshot } }),
          { snapshot, timestamp: frozen - 1799999 });
        let before = requests;
        await clockPage.goto(session.popup);
        await settled(clockPage);
        assert.equal(requests, before);
        assert.match(await clockPage.locator('#sector-rows').innerText(), /99\.99/);
        await page.evaluate(({ snapshot, timestamp }) => chrome.storage.local.set({ sectorPulse: { cachedAt: timestamp, snapshot } }),
          { snapshot, timestamp: frozen - 1800000 });
        before = requests;
        await clockPage.reload();
        await settled(clockPage);
        assert.equal(requests, before + 1);
        assert.doesNotMatch(await clockPage.locator('#sector-rows').innerText(), /99\.99/);
      } finally { await clockPage.close(); }
    });
    assert.equal(failures, 0, `${failures} round-2 regressions failed`);
  } finally {
    await dispose(session);
    await new Promise(resolve => server.close(resolve));
  }
}

async function freshnessTests() {
  const session = await isolated('freshness');
  session.context.setDefaultTimeout(5000);
  let asOf = '2026-11-10';
  let fetchedAt = sample.fetched_at;
  let requests = 0;
  try {
    await session.context.route(url, route => {
      requests++;
      const payload = structuredClone(sample);
      payload.as_of_date = asOf;
      payload.fetched_at = fetchedAt;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
    });
    const page = await session.context.newPage();
    await page.clock.install({ time: sampleNow });
    await page.goto(session.popup);
    await visible(page);
    const cases = [
      ['weekday, later local refresh', '2026-11-10T12:00:00Z', '2026-11-10', sample.fetched_at, 'fresh'],
      ['valid UTC publication timestamp', '2026-11-10T12:00:00Z', '2026-11-10', '2026-11-10T07:29:35Z', 'fresh'],
      // 2026-11-12 owner ruling (H1): the publisher stamps as_of_date with the HKT
      // publication date, so during the HK morning the freshest valid payload is one
      // day ahead of the New York date (age === -1). A publisher-same-day stamp
      // (as_of_date === fetched_at's own date) is the just-completed US session and
      // renders FRESH; every other future-dated shape still throws.
      ['maximal real-world positive offset ahead of New York', '2026-11-09T20:30:00Z', '2026-11-10', '2026-11-10T10:00:00+14:00', 'fresh'],
      ['EST post-close next publisher date', '2026-11-09T21:31:00Z', '2026-11-10', '2026-11-10T05:30:00+08:00', 'fresh'],
      ['EST before New York midnight', '2026-11-10T04:59:00Z', '2026-11-10', '2026-11-10T05:30:00+08:00', 'fresh'],
      ['EST after New York midnight', '2026-11-10T05:01:00Z', '2026-11-10', '2026-11-10T05:30:00+08:00', 'fresh'],
      ['EDT post-close next publisher date', '2026-06-01T21:31:00Z', '2026-06-02', '2026-06-02T05:30:00+08:00', 'fresh'],
      ['EDT before New York midnight', '2026-06-02T03:59:00Z', '2026-06-02', '2026-06-02T05:30:00+08:00', 'fresh'],
      ['EDT after New York midnight', '2026-06-02T04:01:00Z', '2026-06-02', '2026-06-02T05:30:00+08:00', 'fresh'],
      ['Friday close, Saturday publisher date ahead of New York', '2026-11-13T21:31:00Z', '2026-11-14', '2026-11-14T05:30:00+08:00', 'fresh'],
      ['EDT Friday close, Saturday publisher date ahead of New York', '2026-06-05T21:31:00Z', '2026-06-06', '2026-06-06T05:30:00+08:00', 'fresh'],
      ['Saturday publication on Saturday is not Friday', '2026-11-14T17:00:00Z', '2026-11-14', '2026-11-14T05:30:00+08:00', 'Data as of 2026-11-14 (0 days old)'],
      ['Saturday publication on Sunday is not Friday', '2026-11-15T17:00:00Z', '2026-11-14', '2026-11-14T05:30:00+08:00', 'Data as of 2026-11-14 (1 day old)'],
      ['Sunday publication on Sunday is not Friday', '2026-11-15T17:00:00Z', '2026-11-15', '2026-11-15T05:30:00+08:00', 'Data as of 2026-11-15 (0 days old)'],
      ['Saturday publication on Monday', '2026-11-16T12:00:00Z', '2026-11-14', '2026-11-14T05:30:00+08:00', 'Data as of 2026-11-14 (2 days old)'],
      ['Saturday uses Friday', '2026-11-14T17:00:00Z', '2026-11-13', '2026-11-13T05:30:00+08:00', 'fresh'],
      ['Sunday uses Friday', '2026-11-15T17:00:00Z', '2026-11-13', '2026-11-13T05:30:00+08:00', 'fresh'],
      ['Friday publication on Monday', '2026-11-16T12:00:00Z', '2026-11-13', '2026-11-13T05:30:00+08:00', 'Data as of 2026-11-13 (3 days old)'],
      ['week-old weekday is labelled', '2026-11-17T12:00:00Z', '2026-11-10', sample.fetched_at, 'Data as of 2026-11-10 (7 days old)'],
      ['seven-day-old Saturday is labelled', '2026-11-21T17:00:00Z', '2026-11-14', '2026-11-14T05:30:00+08:00', 'Data as of 2026-11-14 (7 days old)'],
      ['eight-day-old Saturday is unavailable', '2026-11-22T17:00:00Z', '2026-11-14', '2026-11-14T05:30:00+08:00', 'unavailable'],
      ['stale one day', '2026-11-11T12:00:00Z', '2026-11-10', sample.fetched_at, 'Data as of 2026-11-10 (1 day old)'],
      ['older than seven days', '2026-11-18T12:00:00Z', '2026-11-10', sample.fetched_at, 'unavailable'],
      ['future source timestamp', '2026-11-10T12:00:00Z', '2026-11-11', '2026-11-11T05:30:00+08:00', 'unavailable'],
      ['source date later than publication date', '2026-11-10T12:00:00Z', '2026-11-11', sample.fetched_at, 'unavailable'],
      ['source date too far before publication', '2026-11-10T12:00:00Z', '2026-11-08', sample.fetched_at, 'unavailable'],
      ['future timestamp on same source date', '2026-11-10T12:00:00Z', '2026-11-10', '2026-11-10T20:00:01+08:00', 'unavailable'],
      ['invalid publication calendar date', '2026-11-10T12:00:00Z', '2026-11-10', '2026-11-31T05:30:00+08:00', 'unavailable'],
      ['invalid publication clock 24 hour', '2026-11-10T18:00:00Z', '2026-11-10', '2026-11-10T24:00:00+08:00', 'unavailable'],
      ['invalid publication offset', '2026-11-10T12:00:00Z', '2026-11-10', '2026-11-10T09:00:00+15:00', 'unavailable'],
      ['implausibly distant publication date', '2026-11-10T04:59:00Z', '2026-11-11', '2026-11-11T04:57:00+23:59', 'unavailable'],
      ['source date before publication after local midnight', '2026-11-09T16:02:00Z', '2026-11-09', '2026-11-10T00:01:00+08:00', 'fresh'],
      ['New York midnight before', '2026-11-11T04:59:00Z', '2026-11-10', sample.fetched_at, 'fresh'],
      ['New York midnight after', '2026-11-11T05:01:00Z', '2026-11-10', sample.fetched_at, 'Data as of 2026-11-10 (1 day old)'],
      ['spring clock change', '2026-03-09T03:30:00Z', '2026-03-06', '2026-03-06T05:30:00+08:00', 'fresh'],
      ['autumn clock change', '2026-11-02T05:30:00Z', '2026-10-30', '2026-10-30T05:30:00+08:00', 'Data as of 2026-10-30 (3 days old)'],
      ['holiday remains a weekday', '2026-12-25T17:00:00Z', '2026-12-24', '2026-12-24T05:30:00+08:00', 'Data as of 2026-12-24 (1 day old)'],
      // 2026-11-12 ruling boundary cases: the clamp accepts ONLY age === -1 with a
      // publisher-same-day stamp; weekend and seven-day boundaries are unchanged.
      ['publisher-same-day stamp renders fresh at 06:00 HKT (live payload shape)', '2026-11-11T22:00:00Z', '2026-11-12', '2026-11-12T05:30:30+08:00', 'fresh'],
      ['publisher-same-day stamp renders fresh at 12:00 HKT', '2026-11-12T04:00:00Z', '2026-11-12', '2026-11-12T05:30:30+08:00', 'fresh'],
      ['as_of one day ahead of the fetched date still throws', '2026-11-09T22:00:00Z', '2026-11-10', '2026-11-09T05:30:00+08:00', 'unavailable'],
      ['two days ahead of New York still throws', '2026-11-09T22:00:00Z', '2026-11-11', '2026-11-11T05:30:00+08:00', 'unavailable'],
      ['Monday after a Friday as_of keeps the stale badge', '2026-11-16T12:00:00Z', '2026-11-13', '2026-11-13T05:30:00+08:00', 'Data as of 2026-11-13 (3 days old)'],
      ['eight days old stays unavailable across the weekend', '2026-11-22T17:00:00Z', '2026-11-14', '2026-11-14T05:30:00+08:00', 'unavailable']
    ];
    let failures = 0;
    for (const [label, instant, date, fetched, expected] of cases) {
      try {
        await page.clock.setFixedTime(new Date(instant));
        await page.evaluate(() => chrome.storage.local.clear());
        asOf = date;
        fetchedAt = fetched;
        const before = requests;
        await page.reload();
        await page.waitForFunction(() => !document.querySelector('#content').hidden ||
          document.querySelector('#status').textContent === 'Data unavailable — check quantorb.pro', null, { timeout: 15000 });
        assert.equal(requests, before + 1);
        if (expected === 'unavailable') {
          assert.equal(await page.locator('#content').isVisible(), false, `${label}: invalid publication must fail`);
          await unavailable(page);
        } else {
          assert.equal(await page.locator('#content').isVisible(), true, `${label}: valid publication should render`);
          await visible(page);
          const labelText = await page.locator('#as-of').innerText();
          const prefix = expected === 'fresh' ? `As of: ${date}` : expected;
          assert.equal(labelText, `${prefix} (publication date; market freshness unverified)`);
          assert.equal(await page.locator('#fetched-at').innerText(), `Fetched: ${fetched}`);
        }
        console.log(`PASS freshness: ${label}`);
      } catch (error) {
        failures++;
        console.error(`FAIL freshness: ${label}: ${error.message}`);
      }
    }
    try {
      await page.setViewportSize({ width: 520, height: 600 });
      await page.clock.setFixedTime(new Date('2026-11-24T12:00:00Z'));
      asOf = '2026-11-17';
      fetchedAt = '2026-11-17T05:30:00+08:00';
      await page.evaluate(() => chrome.storage.local.clear());
      await page.reload();
      await page.waitForFunction(() => !document.querySelector('#content').hidden ||
        document.querySelector('#status').textContent === 'Data unavailable — check quantorb.pro', null, { timeout: 15000 });
      await visible(page);
      const layout = await page.evaluate(() => {
        const footer = document.querySelector('footer').getBoundingClientRect();
        const disclosure = document.querySelector('#as-of').getBoundingClientRect();
        const main = document.querySelector('main').getBoundingClientRect();
        const fetched = document.querySelector('#fetched-at').getBoundingClientRect();
        return { footerBottom: footer.bottom, disclosureRight: disclosure.right, mainBottom: main.bottom, fetchedBottom: fetched.bottom };
      });
      assert.ok(layout.footerBottom <= 600 && layout.disclosureRight <= 520 && layout.fetchedBottom <= layout.mainBottom, JSON.stringify(layout));
      assert.equal(await page.locator('#as-of').innerText(), 'Data as of 2026-11-17 (7 days old) (publication date; market freshness unverified)');
      console.log('PASS layout: full seven-day disclosure, timestamp and disclaimer visible at 520x600');
    } catch (error) {
      failures++;
      console.error(`FAIL layout: publication disclosure: ${error.message}`);
    }
    try {
      // 2026-11-12 ruling: a publisher-same-day stamp (as_of === fetched_at's own
      // date) is now FRESH, so the cache-revalidation invariant is pinned on the
      // still-invalid shape — as_of one day ahead of the fetched date (age === -1
      // without same-day publication), which must still throw.
      const snapshot = structuredClone(sample);
      snapshot.as_of_date = '2026-11-11';
      snapshot.fetched_at = '2026-11-10T05:30:00+08:00';
      const now = Date.parse('2026-11-09T21:31:00Z');
      await page.clock.setFixedTime(now);
      await page.evaluate(({ snapshot, timestamp }) => chrome.storage.local.set({ sectorPulse: { cachedAt: timestamp, snapshot } }),
        { snapshot, timestamp: now });
      asOf = '2026-11-11';
      fetchedAt = '2026-11-10T05:30:00+08:00';
      const before = requests;
      await page.reload();
      await page.waitForFunction(() => !document.querySelector('#content').hidden ||
        document.querySelector('#status').textContent === 'Data unavailable — check quantorb.pro', null, { timeout: 15000 });
      assert.equal(requests, before + 1, 'invalid next-date cache must be revalidated by one request');
      await unavailable(page);
      assert.equal(await page.locator('#sector-rows tr').count(), 0);
      console.log('PASS freshness: publisher-ahead cache without same-day stamp is revalidated and not rendered');
    } catch (error) {
      failures++;
      console.error(`FAIL freshness: publisher-ahead cache: ${error.message}`);
    }
    try {
      const stale = structuredClone(sample);
      stale.as_of_date = '2026-11-10';
      stale.sectors[1].mfi = 99.99;
      asOf = '2026-11-18';
      fetchedAt = '2026-11-18T05:30:00+08:00';
      const now = Date.parse('2026-11-18T12:00:00Z');
      await page.clock.setFixedTime(now);
      await page.evaluate(({ snapshot, timestamp }) => chrome.storage.local.set({ sectorPulse: { cachedAt: timestamp, snapshot } }),
        { snapshot: stale, timestamp: now });
      const before = requests;
      await page.reload();
      await page.waitForFunction(() => !document.querySelector('#content').hidden ||
        document.querySelector('#status').textContent === 'Data unavailable — check quantorb.pro', null, { timeout: 15000 });
      assert.equal(await page.locator('#content').isVisible(), true, 'valid new snapshot must render');
      await visible(page);
      assert.equal(requests, before + 1);
      assert.doesNotMatch(await page.locator('#sector-rows').innerText(), /99\.99/);
      assert.match(await page.locator('#as-of').innerText(), /2026-11-18/);
      console.log('PASS freshness: current cache age cannot hide an expired source');
    } catch (error) {
      failures++;
      console.error(`FAIL freshness: expired source in cache: ${error.message}`);
    }
    assert.equal(failures, 0, `${failures} freshness regressions failed`);
  } finally { await dispose(session); }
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
      if (mode === 'missing-sector') payload.sectors.splice(2, 1);
      if (mode === 'index-replaces-sector') payload.sectors[1].is_index = true;
      if (mode === 'markup') payload.sectors[1].name = '<img src=x onerror="globalThis.injected=1">';
      if (mode === 'banned-copy') payload.sectors[1].name = '\u0041I';
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
    });
    const page = await context.newPage();
    await page.clock.install({ time: sampleNow });
    await page.setViewportSize({ width: 520, height: 600 });
    await page.goto(session.popup);
    await page.waitForSelector('#content:not([hidden])', { timeout: 60000 });
    assert.deepEqual(await page.evaluate(() => chrome.permissions.getAll()), {
      origins: ['https://www.quantorb.pro/*'], permissions: ['storage']
    });
    console.log('PASS effective permissions: storage + https://www.quantorb.pro/* (host-wide)');
    assert.equal((await page.locator('#sector-rows tr').count()), 11);
    assert.doesNotMatch(await page.locator('#sector-rows').innerText(), /99\.99/, 'flagged duplicate index must be discarded');
    const layout = await page.evaluate(() => {
      const bounds = document.querySelector('footer').getBoundingClientRect();
      const main = document.querySelector('main');
      return { width: document.body.scrollWidth, innerWidth, height: document.documentElement.scrollHeight,
        footerBottom: bounds.bottom, tableBottom: document.querySelector('#sector-rows tr:last-child').getBoundingClientRect().bottom,
        fetchedBottom: document.querySelector('#fetched-at').getBoundingClientRect().bottom,
        mainBottom: main.getBoundingClientRect().bottom };
    });
    assert.ok(layout.width <= 520 && layout.innerWidth === 520, JSON.stringify(layout));
    assert.ok(layout.height <= 600 && layout.footerBottom <= 600, `native popup disclosure must remain visible: ${JSON.stringify(layout)}`);
    assert.ok(layout.tableBottom <= layout.mainBottom, `all 11 rows must fit: ${JSON.stringify(layout)}`);
    assert.ok(layout.fetchedBottom <= layout.mainBottom, `fetched timestamp must fit: ${JSON.stringify(layout)}`);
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
    assert.match(rows[2], /N\/A/);
    assert.match(rows[3], /—/);
    const initialText = await page.locator('body').innerText();
    assert.doesNotMatch(initialText, /\bSPY\b|DO_NOT_RENDER_PRIVATE_MARKER/);
    assert.match(await page.locator('#leaders').innerText(), /XLK/);
    assert.doesNotMatch(await page.locator('#leaders').innerText(), /\bSPY\b/);
    const stored = await page.evaluate(() => chrome.storage.local.get('sectorPulse'));
    assert.ok(stored.sectorPulse);
    assert.deepEqual(Object.keys(stored.sectorPulse).sort(), ['cachedAt', 'snapshot']);
    assert.deepEqual(Object.keys(stored.sectorPulse.snapshot).sort(), ['as_of_date', 'fetched_at', 'is_fixture', 'mfi_period', 'rotation', 'schema_version', 'sectors']);
    assert.equal(stored.sectorPulse.snapshot.schema_version, 1);
    assert.equal(stored.sectorPulse.snapshot.is_fixture, false);
    assert.equal(stored.sectorPulse.snapshot.mfi_period, 14);
    assert.deepEqual(Object.keys(stored.sectorPulse.snapshot.sectors[0]).sort(), ['classification', 'mfi', 'name', 'previous_rank', 'rank', 'ticker']);
    assert.doesNotMatch(JSON.stringify(stored), /DO_NOT_RENDER_PRIVATE_MARKER|\bSPY\b/);
    console.log('PASS controlled render: 11 sectors, index filtered, classifications, rank movement, labels and allowlist-only cache');

    await page.reload();
    await visible(page);
    assert.equal(requests.length, 1, 'fresh cache must avoid a fetch');
    console.log('PASS 30-minute fresh cache: reopening makes zero additional requests');

    async function expire(timestamp = sampleNow - 1801000) {
      await page.evaluate(({ snapshot, timestamp }) => chrome.storage.local.set({ sectorPulse: { cachedAt: timestamp, snapshot } }),
        { snapshot: stored.sectorPulse.snapshot, timestamp });
    }
    for (const bad of ['network', 'http', 'fixture', 'schema', 'missing-date', 'invalid-date', 'invalid-fetched', 'missing-sector', 'index-replaces-sector', 'markup', 'banned-copy']) {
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
    await expire(sampleNow + 60000);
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
    assert.equal(data.mfi_period, 14);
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
  if (process.argv.includes('--freshness-only')) {
    await freshnessTests();
  } else {
    await round2Tests();
    if (!process.argv.includes('--round2-only')) {
      await freshnessTests();
      await mockTests();
      if (!process.argv.includes('--mock-only')) await liveTest();
    }
  }
  console.log('ALL CHECKS PASSED');
})().catch(error => { console.error(error); process.exitCode = 1; });
