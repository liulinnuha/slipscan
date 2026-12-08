# Slipscan

**Pre-trade true-cost calculator for Solana DEX swaps.**

> Your quote says $100 in, $102 out. The real cost is $94 — and 1 in 4 swaps fail anyway.

Slipscan shows, before you swap, what a quote leaves out: slippage, venue
fees, priority fees, and the risks that only apply to that exact pool
(creation-block fees, fee-vault migration, sandwich risk, failure context).
After the trade, paste the transaction signature for a post-trade receipt:
what you actually paid versus the spot price at the time.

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

That is all. `index.html` + `styles.css` + `app.js` + `fees.js` +
`slippage.js` + `receipt.js` are loaded as plain files; there is nothing to
install and nothing to configure. The page works offline except for the live
pool data, which is fetched from the GeckoTerminal API (see below).

## How CoinGecko API is used

All pool data comes from the **free, keyless GeckoTerminal API v2**
(`https://api.geckoterminal.com/api/v2`), fetched directly from the browser
with `fetch()` — no proxy, no server, no key:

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
  `/networks/solana/tokens/<mint>/info` + `/networks/solana/pools/<pool-address>/trades`
  — the post-trade receipt's spot price at tx time and the adjacent-trade
  sandwich check.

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
| `index.html` | Page structure: header, calculator, breakdown, venue comparison, warnings, post-trade receipt, how-it-works, methodology footer. |
| `styles.css` | Slipscan product styling — dark Solana-ecosystem theme, gradient accents, hero true-cost number, stacked cost bar. System fonts + inline SVG only; no external fonts or CDNs. |
| `app.js` | UI logic, GeckoTerminal fetching (throttled + cached), breakdown rendering, warnings, receipt wiring, venue comparison. |
| `fees.js` | **Verified fee table — 26 rows, every value primary-sourced** (venue docs, fee pages, protocol docs) with `verified` / `unverified` status, source links, and resolvers: `resolveVenueFees`, `resolveNetworkRows`, `resolveJupiterRow`, `venueAppliedFeeRate`, `pumpSwapTierRate`, `orcaGuidanceRate`, `jupiterUltraRate`. Conditional fees (creation-block, app-only platform fee, referral, graduation, ATA rent deposit) are shown with their amount but **never added to the total**. Two values stay `null` / unverified by design — the Meteora DBC launch fee and the Orca Adaptive Fee cap — because no primary source confirms them; they are never guessed. |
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

Known gap: the Jupiter quote-vs-fill cross-check could not run from the
verification VM (quote-api.jup.ag unreachable there) — it is pending a
machine with normal internet access and is not claimed as done.

## Screenshots

![Full page — thin pump.fun pool, $100 buy, breakdown, warnings, receipt](screenshots/01-full-page.png)

![Calculator — WIFSANTA/SOL pool, $100 buy](screenshots/02-top-calculator.png)

![Breakdown — slippage, curve fee, conditional fees, total $12.78](screenshots/03-breakdown-venues-warnings.png)

![Post-trade receipt — 0.9603 SOL in, 12,071,047.889459 tokens out](screenshots/04-receipt-methodology.png)

## Disclaimer

Estimates, not guarantees. All figures are estimates based on public pool
data at the time of the query and the fee config in `fees.js`. Actual
execution prices, fees and outcomes can differ. Do your own research; this
is not financial advice.
