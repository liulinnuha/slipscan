# Slipscan

**Pre-trade true-cost calculator for Solana DEX swaps.**

> Your quote says $100 in, $102 out. The real cost is $94 — and 1 in 4 swaps fail anyway.

Slipscan shows, before you swap, what a quote leaves out: slippage, venue
fees, priority fees, and the risks that only apply to that exact pool
(creation-block fees, fee-vault migration, sandwich risk, failure context).
After the trade, paste the transaction signature for a post-trade receipt:
what you actually paid versus the spot price at the time.

Four views, hash-routed — Calculator (`#/calculator`), Venues
(`#/venues`), Receipt (`#/receipt`), Fees (`#/fees`). The Calculator is a
terminal layout: pool search left, price chart centre, trade panel right,
true-cost breakdown and risk flags below. Deep links and back/forward work.

Built for the **Long Tail hackathon (CoinGecko × Superteam), Trading &
Financial Markets track**.

## Run it (from scratch, no setup)

No build step, no dependencies, no API key, no account, no wallet.

```sh
# 1. Clone (or download) this repo
git clone https://github.com/liulinnuha/slipscan.git
cd slipscan

# 2. Serve the folder — any static server works, e.g.:
python3 -m http.server 8000
# or: npx serve .

# 3. Open http://localhost:8000 in a browser
```

That is all. `index.html` + `styles.css` + `app.js` + `chart.js` +
`router.js` + `fees.js` + `slippage.js` + `receipt.js` are loaded as plain
files; there is nothing to install and nothing to configure. The page works
offline except for the live data, which is fetched from the GeckoTerminal
and CoinGecko APIs (see below).

## How CoinGecko API is used

Two CoinGecko products, both free and keyless, fetched directly from the
browser with `fetch()` — no proxy, no server, no key:

**GeckoTerminal API v2** (`https://api.geckoterminal.com/api/v2`) — all
onchain pool data:

- `GET /search/pools?query=<token>&network=solana` — find pools by token
  name or symbol.
- `GET /networks/solana/pools/<pool-address>` — spot price
  (`base_token_price_usd`), depth (`reserve_in_usd`), 24h volume
  (`volume_usd.h24`) and 24h price change for the selected pool.
- `GET /networks/solana/tokens/<mint>/pools` — all venues for the same
  token pair, used for the venue comparison (same base + quote tokens,
  either order; search results are never ranked, so same-name impostor
  tokens can't win the comparison).
- `GET /networks/solana/pools/<pool-address>/ohlcv/minute` and
  `/ohlcv/hour` — the price chart (plain canvas, 1H/4H/24H) and the
  post-trade receipt's spot price at tx time.
- `GET /networks/solana/tokens/<mint>/info` + `/networks/solana/pools/<pool-address>/trades`
  — the post-trade receipt's adjacent-trade sandwich check.

**CoinGecko public API v3** — market data for the header strip:

- `GET /simple/price?ids=solana&vs_currencies=usd&include_24hr_change=true`
  — SOL price + 24h change, refreshed about once a minute. No clean
  GeckoTerminal endpoint exists for total Solana DEX 24h volume, so the
  strip omits it rather than showing a partial sum.
- **Proxy first on Vercel, keyless fallback elsewhere.** The client calls
  the same-origin proxy `GET /api/coingecko/<upstream-path>?<query>`; if
  it 404s or fails to connect (no proxy on this host), the client uses
  the public keyless endpoint above directly for the rest of the session.
  The proxy is a serverless function in `api/coingecko/[...slug].js` that forwards to
  `https://pro-api.coingecko.com/api/v3/<upstream-path>?<query>` with
  header `x-cg-pro-api-key` read from the `COINGECKO_API_KEY`
  environment variable. The key lives server-side only — the client
  never contains it, and the deployed site needs no other setup.

Requests are throttled to about one per second with a short (30 s)
in-memory cache (`app.js`: `throttledFetch` / `cachedFetch`). If the API is
unreachable, the page shows a "data unavailable" state — it never invents
numbers. No CoinGecko API key is required; see `.env.example`.

Data: [CoinGecko / GeckoTerminal](https://www.geckoterminal.com/).

## How Solana is used

- **Read-only.** Pool and token data is public Solana DEX data served by
  GeckoTerminal; the post-trade receipt reads a transaction by signature
  from the public Solana RPC (`https://api.mainnet-beta.solana.com`,
  `getTransaction` with `maxSupportedTransactionVersion: 1`) and compares
  the realised in/out against the 1-minute candle at tx time, the adjacent
  trades in the pool, and — if the user pastes it — the expected output
  from the quote. No on-chain quote exists, so "vs quoted" needs that
  pasted value; the receipt says so.
- **No wallet connection, no transactions.** This tool never asks for a
  wallet, never signs anything, and never submits a transaction. It is a
  calculator and a receipt checker, not a trading interface.

## Files

| File | What it is |
| --- | --- |
| `index.html` | Page structure: header + market strip, four hash-routed views (Calculator, Venues, Receipt, Fees). |
| `styles.css` | Slipscan product styling — dark Solana-ecosystem theme, gradient accents, terminal layout, hero true-cost number, stacked cost bar. System fonts + inline SVG only; no external fonts or CDNs. |
| `app.js` | UI logic, GeckoTerminal + CoinGecko v3 fetching (throttled + cached), breakdown rendering, warnings, receipt wiring, venue comparison, market strip. |
| `chart.js` | Plain-canvas price chart from GeckoTerminal OHLCV (1H/4H/24H, current-price line). No chart library. |
| `router.js` | Hash routing (`#/calculator`, `#/venues`, `#/receipt`, `#/fees`), nav state, back/forward. |
| `fees.js` | **Verified fee table — 25 rows, every value primary-sourced** (venue docs, fee pages, protocol docs) with `verified` / `unverified` status, source links, and resolvers: `resolveVenueFees`, `resolveNetworkRows`, `resolveJupiterRow`, `venueAppliedFeeRate`, `pumpSwapTierRate`, `orcaGuidanceRate`, `jupiterUltraRate`. Conditional fees (creation-block, app-only platform fee, referral, graduation, ATA rent deposit) are shown with their amount but **never added to the total**. Two values stay `null` / unverified by design — the Meteora DBC launch fee and the Orca Adaptive Fee cap — because no primary source confirms them; they are never guessed. |
| `slippage.js` | **Verified slippage model** (`estimateSlippage`, `deriveReserves`, `buyBase`, `sellBase`, `sandwichRisk`, `rankVenues`). Constant-product estimate from derived reserves (`reserve_in_usd` split 50/50 — the API exposes no on-chain reserves); CLMM pools may slip less, pump.fun curves are rough (±2× on impact plausible). Dead pools (h24 ≤ −99% or reserve < $1) are gated: no slippage number into a rugged pool. |
| `receipt.js` | **Verified post-trade receipt** (`fetchReceipt` / `buildReceipt`). Reads the transaction from public RPC, recovers actual in/out including the wSOL-wrap trap, fees paid (base + priority lamports), effective price vs the 1-minute candle at tx time, vs adjacent trades, and a heuristic sandwich check (public neighbour pattern only — Jito/private sandwiches are undetectable and the receipt says so). Falls back to a pasted transaction JSON for pruned txs. |
| `.env.example` | States that no API key is required. |
| `LICENSE` | Licence. |

## Verified on live data (2026-12-08)

- **Deep pool — Orca SOL/USDC** (`Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE`, reserve ~$14.2M): true cost $0.30 / $3.14 / $44.09 at $100 / $1,000 / $10,000.
- **Mid pool — Orca $WIF/SOL** (`D6NdKrKNQPmRZCCnG1GqXtF7MMoHB7qR6GU5TkG59Qz1`, reserve ~$87.8k): true cost $1.23 / $32.55 / $1,974.23.
- **Thin pool — pump.fun WIFSANTA/SOL** (`2mE5nZim4AgmD5TrJdgU8PRBSDm1y9HJNZdig1sKnBwz`, reserve $1,534): true cost $12.78 / $578.42 / $9,412.59. Block0 warning fires; conditional fees (Block0 $1.00, platform $0.45, graduation $0.90, ATA rent $0.09) shown, not totalled; sandwich risk 40/100 ELEVATED.
- **Venue comparison** (browser, live data): SOL/USDC — 4 same-pair venues, best Raydium CLMM $59.26. $WIF/SOL — 6 same-pair venues, best Raydium $0.1213. Same-name impostor tokens are filtered out (the token-pools endpoint, same pair only).
- **Post-trade receipt** — test tx `2gihuZSn3HS2qkBpspfddg6cTeDiXZdvnCv3fSyZKyH6XQ2nniSTHaRjWhjG5ccKJ51NJPsbDVoBNwzrA9dazLLQ`: in 0.9603 SOL, out 12,071,047.889459 Equititties, fees 0.000105 SOL (5,000 base + 100,000 priority lamports), effective price $0.0000047539, +10.34% vs the 1-minute candle open at tx time, sandwich not detected (adjacent trades within ±1.9%).
- **Clean checkout:** a fresh copy of this folder runs with the steps above only (verified 2026-12-08, zero page errors).

## Re-verified after the UI rework (2026-12-09)

Multi-view shell (Calculator / Venues / Receipt / Fees, hash-routed),
terminal layout, market strip, canvas chart, rich pool rows — numbers
unchanged. Old build vs new build, same live data, back-to-back:

- **WIFSANTA/SOL:** $100 → $12.72, $10,000 → $9,408.31 — headlines
  byte-identical old vs new (reserve $1,544.04 at check time).
- **SOL/USDC:** $100 → $0.30 both builds; effective price $60.31 (old) vs
  $60.55 (new) — live spot moved $60.13 → $60.37 between runs.
- **Receipt test tx:** 0.9603 SOL in, 12,071,047.889459 out, both builds.
- **Harness:** an earlier 38/38 round missed three layout bugs (chart
  0px wide on desktop, oversized breakdown and fees tables). After CSS
  fixes, a final independent re-check passed 22/22 (chart visible at
  1024/1280/1440, tables inside their cards, mobile 390px, zero page
  errors). One console 429 from the shared test-IP rate limit; the strip
  and chart degrade to "—" / "unavailable" instead of faking numbers.
- `fees.js`, `slippage.js`, `receipt.js`: zero diff. `demo-video.mp4`
  untouched (no re-record — the UI is not final).

Note: the fee table has 25 rows, not 26 — the "26 rows" in older docs
overcounts by one (Network 4 + Jupiter 2 + Pump.fun 4 + PumpSwap 3 +
Raydium 8 + Orca 2 + Meteora 2 = 25), verified by counting the entries
in `fees.js`. The table renders every entry in `fees.js`; the hero chip
and README now say 25.

Known gap: the Jupiter quote-vs-fill cross-check could not run from the
verification VM (quote-api.jup.ag unreachable there) — it is pending a
machine with normal internet access and is not claimed as done.

## Screenshots

![Calculator — terminal layout: pool feed, price chart, trade panel; WIFSANTA/SOL $100 buy, true cost $12.72](screenshots/01-full-page.png)

![Venues — SOL/USDC compared across 4 venues, best effective price highlighted](screenshots/02-venues.png)

![Fees — full 25-row fee reference, grouped by venue](screenshots/03-fees.png)

![Receipt — test tx: 0.9603 SOL in, 12,071,047.889459 tokens out](screenshots/04-receipt.png)

## Disclaimer

Estimates, not guarantees. All figures are estimates based on public pool
data at the time of the query and the fee config in `fees.js`. Actual
execution prices, fees and outcomes can differ. Do your own research; this
is not financial advice.
