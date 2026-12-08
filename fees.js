/* TRUE COST — fee configuration (VERIFIED, v1.0.0).
 *
 * Source of truth: fee-table.md (verified 2026-12-08 from the venues' own
 * docs / official announcements / official GitHub). Every row below keeps its
 * source link and a VERIFIED / VARIABLE / UNVERIFIED status. A null value
 * means "unverified": app.js renders that row as unverified and never treats
 * null as zero.
 *
 * Fee entry shape:
 *   { id, label, kind, value, unit, min, max, defaultValue, tiers,
 *     tierCurrency, formula, applies, status, source, url, note }
 *   - kind: "percent" (flat) | "tiered" | "range" | "variable" | "deposit"
 *           | "warning" (not a cost — an operational risk, never in a total)
 *   - value: number | null (flat percent, or SOL amount for deposit/flat-sol)
 *   - tiers: [{ max, rate }] — market-cap upper bound -> total fee %,
 *     last tier has max: Infinity. tierCurrency: "SOL" | "USDC".
 *   - range: min/max/defaultValue in percent; defaultValue is the verified
 *     "default / most-used" tier, used only as a labelled estimate.
 *   - status: "VERIFIED" | "VARIABLE" (mechanism verified, amount varies)
 *             | "UNVERIFIED" (do NOT use the number in the model)
 *
 * Conditional fees (Block0, Platform Fee, referral fees, graduation fee,
 * LaunchLab creator fee) are NEVER silently added to a total: the resolver
 * below returns them with inTotal: false and the condition in plain words.
 *
 * Venue keys match the `dex_id` values returned by GeckoTerminal
 * (pool.relationships.dex.data.id) and the <select id="venue"> values in index.html.
 */

var FEES = {
  version: "1.0.0",
  updatedAt: "2026-12-08",
  updatedBy: "fee-table.md v1 — verified 2026-12-08 from primary sources only",

  // Network-level costs that apply regardless of venue.
  network: {
    baseFee: {
      id: "base-fee",
      label: "Solana base network fee",
      kind: "flat-sol",
      value: 0.000005, // 5,000 lamports per signature
      unit: "sol",
      applies: "Every transaction, including every swap (and failed txs). Usually 1 signature per swap.",
      status: "VERIFIED",
      source: "Solana docs — Core fees",
      url: "https://solana.com/developers/docs/core/fees",
      note: "50% burned, 50% to validator. Multi-signature / multi-instruction txs multiply it."
    },
    priorityFee: {
      id: "priority-fee",
      label: "Priority fee (per transaction)",
      kind: "variable",
      value: null,
      unit: "sol",
      formula: "ceil(compute_unit_price × compute_unit_limit / 1,000,000) lamports",
      applies: "Optional, sender-set; effectively required during congestion / for block-0 sniping.",
      status: "VARIABLE",
      source: "Solana docs — Core fees",
      url: "https://solana.com/developers/docs/core/fees",
      note: "Market-driven: 0 when uncongested, can exceed the base fee many times over during launches. Never a fixed number. A failed swap still pays it."
    },
    jitoTip: {
      id: "jito-tip",
      label: "Jito tip (block-builder tip)",
      kind: "variable",
      value: null,
      unit: "sol",
      applies: "Optional; used by Jupiter Manual Mode / Jito broadcasting and by snipers for block inclusion.",
      status: "VARIABLE",
      source: "Jupiter docs — Spot fees (mentions Jito tip as a swap cost)",
      url: "https://docs.jup.ag/user-docs/trade/spot/fees",
      note: "Not a protocol fee and NOT included in Transaction.Fee — a plain SOL transfer inside the tx, so naive fee accounting misses it. No fixed typical value verified."
    },
    ataRent: {
      id: "ata-rent",
      label: "Token-account rent (ATA creation)",
      kind: "deposit",
      value: 0.00148844, // ~0.00149 SOL post-SIMD-0437 (was 0.00203928 SOL)
      unit: "sol",
      applies: "Only the FIRST time a wallet receives a given token (new ATA creation); $0 if the ATA already exists.",
      status: "VERIFIED",
      source: "Raydium docs — Rent and reclaimable rent (SIMD-0437)",
      url: "https://docs.raydium.io/solana-fundamentals/rent-and-reclaimable-rent",
      note: "Refundable DEPOSIT, not a fee — returned in full when the account is closed. Shown separately, never in the fee total. SIMD-0437 steps 3–5 were expected ~Nov 2026 and the schedule is subject to change — re-check before submission."
    }
  },

  // Jupiter is a router, not a pool venue: its commission sits on top of the
  // routed pool's fee (per leg). Shown as a conditional row in the breakdown.
  jupiter: {
    name: "Jupiter",
    fees: [
      {
        id: "ultra-commission",
        label: "Jupiter Ultra commission",
        kind: "tiered-pair",
        value: null, // set by pair type at resolve time; see resolveJupiterRow()
        unit: "percent",
        applies: "Every swap executed in Ultra Mode (the default) on jup.ag / Jupiter API. Route (pool) fees are charged IN ADDITION, per leg.",
        status: "VERIFIED",
        source: "Jupiter docs — Spot fees",
        url: "https://docs.jup.ag/user-docs/trade/spot/fees",
        note: "0% stable↔stable, LST↔LST, into JUP/JLP/jupSOL; 0.02% SOL→stablecoin; 0.05% LST→stablecoin; 0.1% most other pairs; 0.5% tokens under 24h old. A multi-hop route pays a pool fee on EACH leg."
      },
      {
        id: "manual-commission",
        label: "Jupiter Manual Mode commission",
        kind: "percent",
        value: 0,
        unit: "percent",
        applies: "Market swaps in Manual Mode.",
        status: "VERIFIED",
        source: "Jupiter docs — Spot fees",
        url: "https://docs.jup.ag/user-docs/trade/spot/fees",
        note: "No Jupiter commission on manual swaps. User still pays network fees, pool fees, and any optional Jito tip."
      }
    ]
  },

  venues: {
    "pump-fun": {
      name: "Pump.fun",
      dexId: "pump-fun",
      fees: [
        {
          id: "curve-fee",
          label: "Bonding-curve fee",
          kind: "percent",
          value: 1.25, // creator 0.30% + protocol 0.95% + LP 0%
          unit: "percent",
          applies: "Every buy/sell on a pump.fun bonding curve, SOL- or USDC-paired (incl. Custom Pair coins).",
          status: "VERIFIED",
          source: "pump.fun docs — Fees",
          url: "https://pump.fun/docs/fees",
          note: "Same 1.25% flat for Custom Pair coins on the curve."
        },
        {
          id: "block0-fee",
          label: "Creation-block (Block0) fee",
          kind: "percent",
          value: 1.0, // as at 7 Dec 2026 — rate is set in the program and may change without notice
          unit: "percent",
          applies: "CONDITIONAL: buys AND sells on the bonding curve executed in the SAME Solana block as the coin's creation, by any wallet EXCEPT the designated creator wallet. Does NOT apply to later blocks, to PumpSwap trades (except as a leg of a routed trade), or to coins created before the 27 Nov 2026 program upgrade.",
          status: "VERIFIED",
          source: "pump.fun docs — Fees",
          url: "https://pump.fun/docs/fees",
          note: "Added to the protocol fee, so a non-creator block-0 trade pays 2.25% total (1.25% + 1%). Live from 4 Dec 2026. Rate 'pump.fun expects to change frequently, upwards or downwards, without further notice' — treat as a live variable, not a constant. On-chain spot-check (6 Dec): non-creator block-0 trades paid 195 bps total, creator trades 95 bps."
        },
        {
          id: "platform-fee",
          label: "Platform Fee (pump.fun app)",
          kind: "percent",
          value: 0.45, // 0.40% if a referral code is applied
          unit: "percent",
          applies: "CONDITIONAL: every trade placed through the pump.fun WEB APP or MOBILE APP (incl. first buy at creation, limit/conditional orders). NOT charged on Terminal or any third-party interface (e.g. Jupiter).",
          status: "VERIFIED",
          source: "pump.fun docs — Fees",
          url: "https://pump.fun/docs/fees",
          note: "Stacks ON TOP of curve/Block0 fees. App user buying a fresh coin in block 0 pays 1.25% + 1% Block0 + 0.45% = 2.70%. A Jupiter/Terminal user pays no Platform Fee. 0.40% with a referral code."
        },
        {
          id: "graduation-fee",
          label: "Graduation fee",
          kind: "flat-sol",
          value: 0.015,
          unit: "sol",
          applies: "CONDITIONAL: once, when a coin graduates from the bonding curve to PumpSwap — only if the user's own trade triggers the migration.",
          status: "VERIFIED",
          source: "pump.fun docs — Fees",
          url: "https://pump.fun/docs/fees",
          note: "For SOL-paired coins deducted from the bonding curve; otherwise paid by the account performing the migration (normally pump.fun)."
        }
      ]
    },
    "pumpswap": {
      name: "PumpSwap",
      dexId: "pumpswap",
      fees: [
        {
          id: "swap-fee-sol",
          label: "Canonical pool fee (SOL-paired, tiered by market cap)",
          kind: "tiered",
          value: null,
          unit: "percent",
          tierCurrency: "SOL",
          // Full 26-tier table from pump.fun/docs/fees (last updated 7 Dec 2026).
          // Market cap = current price in SOL × 1B tokens. Upper bound -> total fee %.
          tiers: [
            { max: 420, rate: 1.25 }, { max: 1470, rate: 1.20 },
            { max: 2460, rate: 1.15 }, { max: 3440, rate: 1.10 },
            { max: 4420, rate: 1.05 }, { max: 9820, rate: 1.00 },
            { max: 14740, rate: 0.95 }, { max: 19650, rate: 0.90 },
            { max: 24560, rate: 0.85 }, { max: 29470, rate: 0.80 },
            { max: 34380, rate: 0.75 }, { max: 39300, rate: 0.70 },
            { max: 44210, rate: 0.65 }, { max: 49120, rate: 0.60 },
            { max: 54030, rate: 0.55 }, { max: 58940, rate: 0.525 },
            { max: 63860, rate: 0.50 }, { max: 68770, rate: 0.475 },
            { max: 73681, rate: 0.45 }, { max: 78590, rate: 0.425 },
            { max: 83500, rate: 0.40 }, { max: 88400, rate: 0.375 },
            { max: 93330, rate: 0.35 }, { max: 98240, rate: 0.325 },
            { max: Infinity, rate: 0.30 }
          ],
          applies: "Every trade in a graduated coin's canonical PumpSwap pool (SOL-paired).",
          status: "VERIFIED",
          source: "pump.fun docs — Fees",
          url: "https://pump.fun/docs/fees",
          note: "NOT flat 1.25% — tiered 1.25% → 0.30% by market cap. A flat-1.25% model overstates cost by up to 4× on large coins."
        },
        {
          id: "swap-fee-usdc",
          label: "Canonical pool fee (USDC-paired, tiered by market cap)",
          kind: "tiered",
          value: null,
          unit: "percent",
          tierCurrency: "USDC",
          // Full 30-tier table from pump.fun/docs/fees (last updated 7 Dec 2026).
          tiers: [
            { max: 59000, rate: 1.25 }, { max: 100000, rate: 1.20 },
            { max: 200000, rate: 1.20 }, { max: 300000, rate: 1.20 },
            { max: 400000, rate: 1.15 }, { max: 500000, rate: 1.15 },
            { max: 600000, rate: 1.10 }, { max: 700000, rate: 1.10 },
            { max: 800000, rate: 1.05 }, { max: 900000, rate: 1.05 },
            { max: 1000000, rate: 1.00 }, { max: 2000000, rate: 1.00 },
            { max: 3000000, rate: 0.95 }, { max: 4000000, rate: 0.90 },
            { max: 5000000, rate: 0.85 }, { max: 6000000, rate: 0.80 },
            { max: 7000000, rate: 0.75 }, { max: 8000000, rate: 0.70 },
            { max: 9000000, rate: 0.65 }, { max: 10000000, rate: 0.60 },
            { max: 11000000, rate: 0.55 }, { max: 12000000, rate: 0.53 },
            { max: 13000000, rate: 0.50 }, { max: 14000000, rate: 0.48 },
            { max: 15000000, rate: 0.45 }, { max: 16000000, rate: 0.43 },
            { max: 17000000, rate: 0.40 }, { max: 18000000, rate: 0.38 },
            { max: 19000000, rate: 0.35 }, { max: 20000000, rate: 0.33 },
            { max: Infinity, rate: 0.30 }
          ],
          applies: "Every trade in a graduated coin's canonical PumpSwap pool (USDC-paired).",
          status: "VERIFIED",
          source: "pump.fun docs — Fees",
          url: "https://pump.fun/docs/fees",
          note: "Tiered 1.25% → 0.30% by market cap (USDC)."
        },
        {
          id: "swap-fee-noncanonical",
          label: "Non-canonical pool fee",
          kind: "percent",
          value: 0.30, // creator 0% + protocol 0.05% + LP 0.25%
          unit: "percent",
          applies: "Trades in any PumpSwap pool that is NOT a coin's canonical pool. Flat, no market-cap tiers.",
          status: "VERIFIED",
          source: "pump.fun docs — Fees",
          url: "https://pump.fun/docs/fees",
          note: "This calculator assumes the canonical pool (the pool found by token search). A non-canonical pool pays a flat 0.30% instead of the tiered rate."
        }
      ]
    },
    "raydium": {
      name: "Raydium",
      dexId: "raydium",
      fees: [
        {
          id: "launchlab-curve-fee",
          label: "LaunchLab bonding-curve fee",
          kind: "percent",
          value: 1.0,
          unit: "percent",
          applies: "Every buy/sell while a token is on the LaunchLab bonding curve, pre-graduation. (LaunchLab pools only.)",
          status: "VERIFIED",
          source: "Raydium docs — Fee comparison",
          url: "https://docs.raydium.io/reference/fee-comparison",
          note: "Split 50% to pool seed, 50% to LaunchLab treasury. The 1% is the program default, not a ceiling — a per-platform creator fee can be added on top (cap 100 bps, see below)."
        },
        {
          id: "launchlab-creator-fee",
          label: "LaunchLab creator fee (per-platform)",
          kind: "range",
          value: null,
          unit: "percent",
          min: 0, max: 1.0, defaultValue: null,
          applies: "CONDITIONAL: set per platform config; charged on bonding-curve trades in addition to the 1% curve fee where the platform enables it.",
          status: "VERIFIED",
          source: "Raydium changelog — 2026-12-07 LaunchLab fee-vault migration",
          url: "https://docs.raydium.io/reference/changelog/2026-12-07-launchlab-fee-vault-migration",
          note: "MAX_CREATOR_FEE_RATE rose from 50 bps to 100 bps (7 Dec 2026). Existing platforms keep their stored rate. The model must read the per-platform rate, not assume 0 or 1% — shown as a range, never in the total."
        },
        {
          id: "amm-v4-fee",
          label: "AMM v4 swap fee",
          kind: "percent",
          value: 0.25,
          unit: "percent",
          applies: "Every swap in a legacy AMM v4 pool.",
          status: "VERIFIED",
          source: "Raydium docs — Fee comparison",
          url: "https://docs.raydium.io/reference/fee-comparison",
          note: "Split 88% LP, 12% protocol (RAY buyback). Only tier."
        },
        {
          id: "cpmm-fee",
          label: "CPMM swap fee",
          kind: "range",
          value: null,
          unit: "percent",
          min: 0.005, max: 4, defaultValue: 0.25,
          applies: "Every swap in a CPMM pool; the pool's tier is set at creation.",
          status: "VERIFIED",
          source: "Raydium docs — Fee comparison",
          url: "https://docs.raydium.io/reference/fee-comparison",
          note: "21 tiers, 0.005%–4%; default / most-used 0.25%. Split 84% LP, 12% protocol, 4% fund. Post-graduation LaunchLab pools are CPMM at 0.25%. The model uses the 0.25% default as a labelled estimate — the pool's actual AmmConfig is not exposed by GeckoTerminal."
        },
        {
          id: "clmm-fee",
          label: "CLMM swap fee",
          kind: "range",
          value: null,
          unit: "percent",
          min: 0.01, max: 4, defaultValue: 0.25,
          applies: "Every swap in a CLMM pool; the pool's tier is set at creation.",
          status: "VERIFIED",
          source: "Raydium docs — Fee comparison",
          url: "https://docs.raydium.io/reference/fee-comparison",
          note: "21 tiers, 0.01%–4%; default / most-used 0.25%. Common tiers 0.01%, 0.05%, 0.25%, 1%. Same default-estimate caveat as CPMM."
        },
        {
          id: "referral-fee",
          label: "Swap referral fee",
          kind: "percent",
          value: 1.0,
          unit: "percent",
          applies: "CONDITIONAL: only when the swap is opened through someone's Raydium referral link / Blink; $0 when opening raydium.io/swap directly.",
          status: "VERIFIED",
          source: "Raydium docs — FAQ / Referrals and Blinks",
          url: "https://docs.raydium.io/getting-started/faq",
          note: "Paid by the swapper on top of the pool fee. A referral-link swap costs 5× the pool fee on a 0.25% pool (0.25% + 1% = 1.25%). LaunchLab share links are different: 0.1% referral (see below)."
        },
        {
          id: "launchlab-referral-fee",
          label: "LaunchLab referral fee",
          kind: "percent",
          value: 0.1,
          unit: "percent",
          applies: "CONDITIONAL: trades that arrive via a LaunchLab share/referral link.",
          status: "VERIFIED",
          source: "Raydium docs — Earn referral fees (LaunchLab)",
          url: "https://docs.raydium.io/user-flows/earn-referral-fees-launchlab",
          note: "\"Earn 0.1% of every trade that comes through it.\""
        },
        {
          id: "fee-vault-migration",
          label: "LaunchLab fee-vault migration (legacy vaults retired)",
          kind: "warning",
          value: "2026-12-21T13:00:00Z",
          unit: "date",
          applies: "All LaunchLab trades and fee claims. NOT a fee — an address/SDK change.",
          status: "VERIFIED",
          source: "Raydium changelog — 2026-12-07 LaunchLab fee-vault migration",
          url: "https://docs.raydium.io/reference/changelog/2026-12-07-launchlab-fee-vault-migration",
          note: "Creator/platform fee vaults move to prefixed PDA seeds. Step 1: 2026-12-07 13:00 UTC (both old + new addresses accepted). Step 2: 2026-12-21 13:00 UTC — legacy addresses REJECTED; admin migrates remaining balances via temporary MigrateFeeVault. SDK users need @raydium-io/raydium-sdk-v2@0.2.88-alpha or later before 21 Dec; older versions FAIL for trades and claims from that date. Fee rates and splits did NOT change."
        }
      ]
    },
    "orca": {
      name: "Orca",
      dexId: "orca",
      fees: [
        {
          id: "whirlpool-fee",
          label: "Whirlpools swap fee",
          kind: "range",
          value: null,
          unit: "percent",
          min: 0.01, max: 2.0, defaultValue: 0.30,
          applies: "Every swap in a Whirlpool; tier is set when the pool is created.",
          status: "VERIFIED",
          source: "Orca docs — Whirlpool parameters",
          url: "https://docs.orca.so/developers/architecture/whirlpool-parameters",
          note: "9 tiers: 0.01%, 0.02%, 0.04%, 0.05%, 0.16%, 0.30%, 0.65%, 1.00%, 2.00% (+ Splash Pools 1.00%). Split 87% LP / 12% DAO treasury / 1% Climate Fund. Orca guidance: 0.01% stable pairs, 0.05% stable/high-volume, 0.30% standard volatile (e.g. SOL/USDC), 1% memecoins/new tokens. The pool's tier is NOT exposed by GeckoTerminal, so the exact fee is pool-dependent — the model uses Orca's own guidance tier as a labelled estimate (see resolver)."
        },
        {
          id: "adaptive-fee",
          label: "Adaptive Fee (Whirlpools)",
          kind: "variable",
          value: null,
          unit: "percent",
          applies: "Swaps in Adaptive Fee Whirlpools: the base tier rises automatically with volatility.",
          status: "UNVERIFIED",
          source: "Orca docs — llms.txt (confirms adaptive pools exist; no cap stated)",
          url: "https://docs.orca.so/llms.txt",
          note: "No maximum was found in the primary pages checked. Flag adaptive pools as 'fee can exceed base tier, cap unknown' rather than using the base tier alone. Cap value: UNVERIFIED — do not use a number."
        }
      ]
    },
    "meteora": {
      name: "Meteora",
      dexId: "meteora",
      fees: [
        {
          id: "dlmm-fee",
          label: "DLMM pool fee (base + dynamic)",
          kind: "range",
          value: null,
          unit: "percent",
          min: null, max: 10, defaultValue: null,
          applies: "Every swap in a Meteora DLMM pool. Base fee per-pool (commonly 0.01%–1%+); dynamic component rises with price volatility and decays when it stops.",
          status: "VERIFIED",
          source: "Meteora docs — DLMM Pro fees",
          url: "https://docs.meteora.ag/core-products/dlmm-pro/fees",
          note: "Total capped at 10% (classic DLMM). No single fixed rate exists — fee is set per pool at creation. The model must read the pool's fee, never hardcode one; GeckoTerminal does not expose it, so the exact fee is pool-dependent and is NOT totalled. DLMM Pro (beta, Nov 2026): base 0.01%–99%, total cap 99%."
        },
        {
          id: "dbc-fee",
          label: "Dynamic Bonding Curve (DBC) launch fee",
          kind: "percent",
          value: null, // secondary aggregator claims minimum base fee 0.25% — NOT confirmed from Meteora docs
          unit: "percent",
          applies: "Buys/sells on a DBC launch curve.",
          status: "UNVERIFIED",
          source: "No primary source found in this pass",
          url: "",
          note: "Secondary aggregator (dexsheet.com/meteora) states 'DBC launch curves charge at least 0.25%'. Meteora's own docs confirm DBC exists but the 0.25% minimum was not confirmed from docs.meteora.ag. Do NOT put a DBC number in the model until verified from Meteora docs."
        }
      ]
    }
  }
};

/* ---------- display helpers ---------- */

// GeckoTerminal dex_id variants map to one canonical venue key, so a
// Raydium CLMM pool ("raydium-clmm") gets the Raydium fee config instead
// of "unknown venue" (no fee row at all).
var VENUE_ALIASES = {
  "raydium-clmm": "raydium",
  "raydium-cpmm": "raydium",
  "raydium-amm": "raydium",
  "raydium-amm-v4": "raydium",
  "meteora-dlmm": "meteora",
  "meteora-dbc": "meteora",
  "pump-fun": "pump-fun",
  "pumpswap": "pumpswap",
  "orca": "orca",
  "meteora": "meteora",
  "raydium": "raydium"
};

function normalizeVenueKey(dexId) {
  if (!dexId) return dexId;
  return VENUE_ALIASES[String(dexId).toLowerCase()] || String(dexId).toLowerCase();
}

// Human-readable value for a fee entry, e.g. "1.25%", "0.30%–1.25% tiered",
// "0.005%–4% (default 0.25%)", "variable", "0.00148844 SOL (refundable deposit)".
function feeDisplayText(fee) {
  if (!fee) return "—";
  if (fee.kind === "warning") return fee.value ? ("from " + String(fee.value)) : "—";
  if (fee.kind === "tiered") {
    var rates = (fee.tiers || []).map(function (t) { return t.rate; });
    var lo = Math.min.apply(null, rates), hi = Math.max.apply(null, rates);
    return lo.toFixed(2).replace(/\.?0+$/, "") + "%–" + hi.toFixed(2).replace(/\.?0+$/, "") +
      "% tiered by market cap (" + fee.tierCurrency + ")";
  }
  if (fee.kind === "range") {
    var s = "";
    if (fee.min != null && fee.max != null) s = fee.min + "%–" + fee.max + "%";
    else if (fee.max != null) s = "up to " + fee.max + "%";
    else s = "pool-dependent";
    if (fee.defaultValue != null) s += " (default / most-used " + fee.defaultValue + "%)";
    return s;
  }
  if (fee.kind === "variable") return "variable" + (fee.formula ? (" — " + fee.formula) : "");
  if (fee.kind === "deposit") return (fee.value != null ? fee.value + " " + fee.unit : "—") + " (refundable deposit, not a fee)";
  if (fee.kind === "percent" || fee.kind === "flat-sol") {
    return fee.value != null ? fee.value + (fee.unit === "percent" ? "%" : " " + fee.unit) : "unverified";
  }
  return fee.value != null ? String(fee.value) : "—";
}

function feeIsVerified(fee) { return fee && fee.status === "VERIFIED" && fee.value !== null && fee.value !== undefined; }

/* ---------- resolvers (fee config -> per-trade rows) ----------
 * ctx: {
 *   tradeSizeUsd: number,
 *   pool: GeckoTerminal pool object (or null),
 *   solPriceUsd: number|null,   // USD per SOL, derived from the pool when possible
 *   quoteSymbol: string|null,   // "SOL" | "USDC" | ... parsed from the pool name
 *   baseSymbol: string|null,
 *   poolAgeHours: number|null,
 *   mcapUsd: number|null,       // token market cap in USD (pool market_cap_usd / fdv_usd)
 *   mcapSol: number|null        // token market cap in SOL
 * }
 * Row: { id, label, kind, amountUsd: number|null, display, verified,
 *        conditional: bool, inTotal: bool, source, url, note }
 */

function _row(fee, amountUsd, display, conditional, inTotal) {
  return {
    id: fee.id, label: fee.label, kind: fee.kind,
    amountUsd: amountUsd, display: display,
    verified: fee.status === "VERIFIED",
    conditional: !!conditional, inTotal: !!inTotal,
    source: fee.source, url: fee.url, note: fee.note || ""
  };
}

function _pctAmount(ratePct, tradeSizeUsd) {
  return ratePct == null ? null : (ratePct / 100) * tradeSizeUsd;
}

// PumpSwap tier lookup: first tier whose max market cap covers the token.
function pumpSwapTierRate(currency, mcap) {
  var entry = currency === "SOL"
    ? FEES.venues["pumpswap"].fees[0]
    : FEES.venues["pumpswap"].fees[1];
  if (mcap == null || !Number.isFinite(mcap) || mcap < 0) return null;
  for (var i = 0; i < entry.tiers.length; i++) {
    if (mcap <= entry.tiers[i].max) return entry.tiers[i].rate;
  }
  return entry.tiers[entry.tiers.length - 1].rate;
}

// Orca guidance tier from the pair type (Orca docs). Labelled estimate —
// the pool's real tier is pool-specific and is not exposed by GeckoTerminal.
function orcaGuidanceRate(baseSymbol, quoteSymbol) {
  var stables = ["USDC", "USDT", "USDH", "UXD", "DAI", "PYUSD", "FDUSD"];
  var b = (baseSymbol || "").toUpperCase(), q = (quoteSymbol || "").toUpperCase();
  if (stables.indexOf(b) !== -1 && stables.indexOf(q) !== -1) return { rate: 0.01, basis: "stable↔stable guidance tier" };
  if ((b === "SOL" && stables.indexOf(q) !== -1) || (q === "SOL" && stables.indexOf(b) !== -1)) {
    return { rate: 0.30, basis: "standard volatile (SOL/stable) guidance tier" };
  }
  return { rate: 1.0, basis: "memecoin / new-token guidance tier" };
}

// Jupiter Ultra commission by pair type (Jupiter docs).
function jupiterUltraRate(baseSymbol, quoteSymbol, poolAgeHours) {
  var stables = ["USDC", "USDT", "USDH", "UXD", "DAI", "PYUSD", "FDUSD"];
  var lsts = ["JUPSOL", "MSOL", "BSOL", "JITOSOL", "STSOL"];
  var b = (baseSymbol || "").toUpperCase(), q = (quoteSymbol || "").toUpperCase();
  if (poolAgeHours != null && poolAgeHours < 24) return { rate: 0.5, basis: "token under 24h old" };
  if (stables.indexOf(b) !== -1 && stables.indexOf(q) !== -1) return { rate: 0, basis: "stable↔stable" };
  if (lsts.indexOf(b) !== -1 && lsts.indexOf(q) !== -1) return { rate: 0, basis: "LST↔LST" };
  if (["JUP", "JLP", "JUPSOL"].indexOf(b) !== -1 || ["JUP", "JLP", "JUPSOL"].indexOf(q) !== -1) {
    return { rate: 0, basis: "into JUP/JLP/jupSOL" };
  }
  if (b === "SOL" && stables.indexOf(q) !== -1) return { rate: 0.02, basis: "SOL→stablecoin" };
  if (lsts.indexOf(b) !== -1 && stables.indexOf(q) !== -1) return { rate: 0.05, basis: "LST→stablecoin" };
  return { rate: 0.1, basis: "most other pairs" };
}

// The single applied pool-fee rate for a venue (fraction, e.g. 0.0025), or
// null when no applied rate can be determined. Used by the venue ranking.
function venueAppliedFeeRate(venueKey, ctx) {
  ctx = ctx || {};
  venueKey = normalizeVenueKey(venueKey);
  if (venueKey === "pump-fun") return { rate: 0.0125, label: "1.25% curve fee", note: "Block0 +1% excluded — conditional, creation block only." };
  if (venueKey === "pumpswap") {
    var cur = ctx.quoteSymbol === "SOL" ? "SOL" : "USDC";
    var mcap = cur === "SOL" ? ctx.mcapSol : ctx.mcapUsd;
    var r = pumpSwapTierRate(cur, mcap);
    if (r == null) return { rate: null, label: "tiered 0.30%–1.25%", note: "Market cap unknown — tier cannot be determined." };
    return { rate: r / 100, label: r + "% tiered fee", note: "Canonical pool, mcap " + (cur === "SOL" ? mcap + " SOL" : "$" + mcap) + "." };
  }
  if (venueKey === "raydium") {
    var name = ((ctx.pool && ctx.pool.attributes && ctx.pool.attributes.name) || "").toLowerCase();
    if (name.indexOf("launchlab") !== -1) {
      return { rate: 0.01, label: "1% LaunchLab curve fee", note: "Per-platform creator fee (up to 1%) excluded — conditional." };
    }
    return { rate: 0.0025, label: "0.25% default", note: "AMM v4 / CPMM / CLMM default — pool tier may differ (0.005%–4%)." };
  }
  if (venueKey === "orca") {
    var g = orcaGuidanceRate(ctx.baseSymbol, ctx.quoteSymbol);
    return { rate: g.rate / 100, label: g.rate + "% (" + g.basis + ")", note: "Pool tier is pool-dependent (0.01%–2.00%) — estimate from Orca guidance." };
  }
  if (venueKey === "meteora") return { rate: null, label: "pool-dependent", note: "DLMM base + dynamic fee, cap 10% — per-pool, not exposed by GeckoTerminal." };
  return { rate: null, label: "unknown venue", note: "" };
}

// Venue fee rows for the breakdown. `inTotal` is true only for fees that
// definitely apply at a known rate; conditional rows are shown with their
// amount but excluded from the total, with the condition in plain words.
function resolveVenueFees(venueKey, ctx) {
  ctx = ctx || {};
  venueKey = normalizeVenueKey(venueKey);
  var size = ctx.tradeSizeUsd || 0;
  var rows = [];
  var v = FEES.venues[venueKey];
  if (!v) return rows;

  if (venueKey === "pump-fun") {
    var curve = v.fees[0], block0 = v.fees[1], platform = v.fees[2], grad = v.fees[3];
    rows.push(_row(curve, _pctAmount(curve.value, size), curve.value + "%", false, true));
    rows.push(_row(block0, _pctAmount(block0.value, size), block0.value + "%",
      true, false));
    rows[1].note = "Applies ONLY in the coin's creation block, to non-creator wallets, for coins created after the 27 Nov 2026 program upgrade. " +
      "Creation-block status cannot be determined from pool data — check the pool age before trading. NOT added to the total below.";
    rows.push(_row(platform, _pctAmount(platform.value, size), platform.value + "% (0.40% with referral code)",
      true, false));
    rows[2].note = "Applies ONLY if you trade through the pump.fun web/mobile app — $0 via Jupiter or Terminal. NOT added to the total below.";
    rows.push(_row(grad, ctx.solPriceUsd ? grad.value * ctx.solPriceUsd : null,
      grad.value + " SOL" + (ctx.solPriceUsd ? " (≈ $" + (grad.value * ctx.solPriceUsd).toFixed(4) + ")" : ""),
      true, false));
    rows[3].note = "One-off, ONLY if your own trade triggers graduation. NOT added to the total below.";
  } else if (venueKey === "pumpswap") {
    var cur = ctx.quoteSymbol === "SOL" ? "SOL" : "USDC";
    var mcap = cur === "SOL" ? ctx.mcapSol : ctx.mcapUsd;
    var rate = pumpSwapTierRate(cur, mcap);
    var feeEntry = cur === "SOL" ? v.fees[0] : v.fees[1];
    if (rate == null) {
      rows.push(_row(feeEntry, null, "0.30%–1.25% tiered by market cap (" + cur + ")",
        false, false));
      rows[0].note = "Market cap unknown from pool data, so the tier cannot be determined — the exact fee is not totalled. Full tier table: pump.fun/docs/fees.";
    } else {
      rows.push(_row(feeEntry, _pctAmount(rate, size),
        rate + "% (tiered, mcap " + (cur === "SOL" ? mcap.toLocaleString("en-US") + " SOL" : "$" + mcap.toLocaleString("en-US")) + ")",
        false, true));
    }
    rows.push(_row(v.fees[2], _pctAmount(v.fees[2].value, size), v.fees[2].value + "%", true, false));
    rows[rows.length - 1].note = "Flat 0.30% applies ONLY to non-canonical PumpSwap pools. This calculator assumes the canonical pool; if this pool is non-canonical, use 0.30% instead of the tiered rate. NOT added to the total.";
  } else if (venueKey === "raydium") {
    var name = ((ctx.pool && ctx.pool.attributes && ctx.pool.attributes.name) || "").toLowerCase();
    var isLaunchLab = name.indexOf("launchlab") !== -1;
    if (isLaunchLab) {
      rows.push(_row(v.fees[0], _pctAmount(v.fees[0].value, size), v.fees[0].value + "%", false, true));
      rows.push(_row(v.fees[1], null, "0%–1% (per-platform)", true, false));
      rows[1].note = "Per-platform creator fee, cap raised to 100 bps on 7 Dec 2026. Existing platforms keep their stored rate — the model must read it, not assume 0 or 1%. NOT added to the total.";
      rows.push(_row(v.fees[6], _pctAmount(v.fees[6].value, size), v.fees[6].value + "%", true, false));
      rows[2].note = "Applies ONLY to trades arriving via a LaunchLab share/referral link. NOT added to the total.";
    } else {
      // Non-LaunchLab Raydium pool: AMM v4 flat 0.25%; CPMM/CLMM pools use
      // the same verified default / most-used 0.25% as a labelled estimate.
      rows.push(_row(v.fees[2], _pctAmount(v.fees[2].value, size), v.fees[2].value + "%", false, true));
      rows[0].label = "Raydium swap fee (AMM v4 / CPMM / CLMM default)";
      rows[0].note = "AMM v4 flat 0.25%. CPMM/CLMM pools use the verified default / most-used 0.25% as a labelled estimate — the pool's actual tier (CPMM 0.005%–4%, CLMM 0.01%–4%) is set at creation and is not exposed by GeckoTerminal.";
    }
    rows.push(_row(v.fees[5], _pctAmount(v.fees[5].value, size), v.fees[5].value + "%", true, false));
    rows[rows.length - 1].note = "Applies ONLY when the swap is opened through a Raydium referral link / Blink; $0 opening raydium.io/swap directly. NOT added to the total.";
    rows.push(_row(v.fees[7], null, "migration 21 Dec 2026 13:00 UTC", false, false));
    rows[rows.length - 1].note = "WARNING, not a cost: legacy LaunchLab fee-vault addresses are REJECTED from 21 Dec 2026 13:00 UTC; SDK ≥ @raydium-io/raydium-sdk-v2@0.2.88-alpha required. Fee rates did NOT change.";
  } else if (venueKey === "orca") {
    var g = orcaGuidanceRate(ctx.baseSymbol, ctx.quoteSymbol);
    rows.push(_row(v.fees[0], _pctAmount(g.rate, size),
      g.rate + "% (est. — " + g.basis + "; range 0.01%–2.00%)", false, true));
    rows[0].note = "Exact fee is POOL-DEPENDENT: 9 tiers (0.01%, 0.02%, 0.04%, 0.05%, 0.16%, 0.30%, 0.65%, 1.00%, 2.00%). The tier is set at pool creation and is not exposed by GeckoTerminal, so the total uses Orca's own guidance tier as a labelled estimate. Adaptive Fee pools can exceed the base tier — cap UNVERIFIED.";
    rows.push(_row(v.fees[1], null, "unverified — cap unknown", true, false));
    rows[1].note = "Adaptive Fee pools rise automatically with volatility. No maximum was confirmed from a primary source — never use the base tier alone for an adaptive pool.";
  } else if (venueKey === "meteora") {
    rows.push(_row(v.fees[0], null, "pool-dependent, total capped at 10%", false, false));
    rows[0].note = "DLMM base fee + dynamic fee, set per pool at creation (commonly 0.01%–1%+ base). No fixed rate exists and GeckoTerminal does not expose the pool's fee, so the exact fee is NOT totalled.";
    rows.push(_row(v.fees[1], null, "unverified", true, false));
    rows[1].note = "A secondary aggregator claims DBC launch curves charge at least 0.25%, but no primary source confirms it. No DBC number is used in the model.";
  }
  return rows;
}

// Network rows for the breakdown (base fee is in the total when convertible
// to USD; priority fee / Jito tip / ATA rent never are).
function resolveNetworkRows(ctx) {
  ctx = ctx || {};
  var rows = [];
  var base = FEES.network.baseFee;
  var baseUsd = ctx.solPriceUsd != null ? base.value * ctx.solPriceUsd : null;
  rows.push(_row(base, baseUsd,
    base.value + " SOL" + (baseUsd != null ? " (≈ $" + baseUsd.toFixed(4) + ")" : ""),
    false, baseUsd != null));
  var prio = FEES.network.priorityFee;
  rows.push(_row(prio, null, "variable — " + prio.formula, false, false));
  rows[1].note = "Sender-set at swap time; 0 when uncongested, can exceed the base fee many times over during launches. A failed swap still pays it. NOT added to the total.";
  var jito = FEES.network.jitoTip;
  rows.push(_row(jito, null, "variable / optional", true, false));
  rows[2].note = "Optional SOL tip to a Jito block builder. NOT included in Transaction.Fee — naive fee accounting misses it. NOT added to the total.";
  var ata = FEES.network.ataRent;
  var ataUsd = ctx.solPriceUsd != null ? ata.value * ctx.solPriceUsd : null;
  rows.push(_row(ata, ataUsd,
    ata.value + " SOL" + (ataUsd != null ? " (≈ $" + ataUsd.toFixed(4) + ")" : "") + " — refundable deposit",
    true, false));
  rows[3].note = "Deposit, NOT a fee: returned in full when the account is closed. Only the FIRST time a wallet receives a given token; $0 if the ATA already exists. Shown separately, never in the fee total.";
  return rows;
}

// Jupiter Ultra commission row (conditional — only if routed via Jupiter).
function resolveJupiterRow(ctx) {
  ctx = ctx || {};
  var size = ctx.tradeSizeUsd || 0;
  var fee = FEES.jupiter.fees[0];
  var r = jupiterUltraRate(ctx.baseSymbol, ctx.quoteSymbol, ctx.poolAgeHours);
  return _row(fee, _pctAmount(r.rate, size),
    (r.rate === 0 ? "0%" : r.rate + "%") + " (" + r.basis + ")",
    true, false);
}

// Expose for app.js (plain <script> load, no modules / no build step).
if (typeof window !== "undefined") {
  window.FEES = FEES;
  window.normalizeVenueKey = normalizeVenueKey;
  window.feeDisplayText = feeDisplayText;
  window.feeIsVerified = feeIsVerified;
  window.pumpSwapTierRate = pumpSwapTierRate;
  window.orcaGuidanceRate = orcaGuidanceRate;
  window.jupiterUltraRate = jupiterUltraRate;
  window.venueAppliedFeeRate = venueAppliedFeeRate;
  window.resolveVenueFees = resolveVenueFees;
  window.resolveNetworkRows = resolveNetworkRows;
  window.resolveJupiterRow = resolveJupiterRow;
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    FEES: FEES, feeDisplayText: feeDisplayText, feeIsVerified: feeIsVerified,
    pumpSwapTierRate: pumpSwapTierRate, orcaGuidanceRate: orcaGuidanceRate,
    jupiterUltraRate: jupiterUltraRate, venueAppliedFeeRate: venueAppliedFeeRate,
    resolveVenueFees: resolveVenueFees, resolveNetworkRows: resolveNetworkRows,
    resolveJupiterRow: resolveJupiterRow, normalizeVenueKey: normalizeVenueKey
  };
}
