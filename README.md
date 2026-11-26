# QuantOrb Sector Pulse

A Chrome extension that shows the daily S&amp;P 500 sector money-flow snapshot from
[quantorb.pro](https://www.quantorb.pro/) in one popup.

**Install:** [Chrome Web Store](https://chromewebstore.google.com/detail/quantorb-sector-pulse/hakgmolebedinoibeaoegeobichikpmb)

## What it shows

- The 11 S&amp;P 500 sector ETFs (XLK, XLE, XLF, XLI, XLV, XLY, XLP, XLB, XLU, XLRE, XLC),
  ranked by composite signal strength
- 14-day Money Flow Index (MFI) per sector, its rank and previous rank, and an
  accumulation / distribution read
- Rotation leaders and laggards, precomputed from the same daily feed
- The as-of date and fetch time on every view, so staleness is always visible

## How it works

There is no build step. The extension is plain HTML/CSS/JS (`manifest_version: 3`).

- It makes exactly one network request: a `GET` to
  `https://www.quantorb.pro/data/daily.json`.
- The response is validated before rendering (`schema_version`, `is_fixture === false`,
  `mfi_period === 14`, 11 unique sectors, sane ranks/MFI bounds). A payload that fails
  validation renders "Data unavailable" rather than partial data.
- The validated snapshot is cached in `chrome.storage.local` for 30 minutes.

## Permissions

| Permission | Why |
|---|---|
| `storage` | Cache the daily snapshot locally for 30 minutes |
| `https://www.quantorb.pro/data/*` | Fetch the public daily JSON — the only network request |

No analytics, no telemetry, no remote code, no account. See the
[privacy policy](https://www.quantorb.pro/privacy/) (section 11 covers this extension).

## Development

1. Clone this repo.
2. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, select the
   repo directory.
3. Run the tests: `node --test test/` (or open `test/` for the harness that generated them).

## Data and honesty

Market data comes from the publisher's feed on its own schedule; the popup always shows the
as-of date and fetch time. Rank and rotation are ordered by composite signal strength, not by
MFI alone.

This extension displays market data only. It is not investment advice and provides no
investment recommendations.
