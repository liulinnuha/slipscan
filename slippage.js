/* TRUE COST — slippage / venue-comparison math module (VERIFIED).
 *
 * Pure functions only. NO fee numbers live here: every function that needs a
 * fee takes it as an explicit parameter (`feeRate`, fraction, e.g. 0.003 = 0.3%).
 * The fee config (fees.js) supplies those values at call time. NO network
 * calls in this module: callers fetch pool objects from the free
 * GeckoTerminal API and pass them in.
 *
 * Model: constant-product AMM, x * y = k, fee taken from the input before the
 * swap. Verified 2026-12-08 against live GeckoTerminal pools
 * (see slippage-model-test.md for the validation, assumptions and error bars).
 *
 * CAVEATS — shown in the UI wherever these numbers appear:
 *  1. Token reserves are DERIVED, not read: reserve_in_usd / 2 ÷ token price
 *     (50/50 split assumption, holds only if the pool price equals the
 *     external market price).
 *  2. Constant-product shape: true for Raydium CPMM and PumpSwap. For
 *     concentrated-liquidity pools (Orca Whirlpools, Raydium CLMM, Meteora
 *     DLMM) the CPMM model OVERSTATES slippage — the estimate is
 *     conservative (pessimistic); real slippage is typically lower.
 *  3. Pump.fun bonding curves use a different invariant (virtual reserves):
 *     treat thin pump.fun numbers as rough (±2× on impact is plausible).
 *  4. Prices and reserves are snapshots from one API response; on a
 *     fast-moving memecoin the quote can be stale within seconds.
 *
 * Browser contract:
 *   window.estimateSlippage({ pool, tradeSizeUsd, direction }) -> {
 *     status: "ok" | "pending" | "unavailable",
 *     slippageUsd, slippagePercent, effectivePriceUsd, method, source, sourceUrl,
 *     receivedBase, priceImpactPct, spotUsd, flags, depth, sandwich, caveats,
 *     note (when status !== "ok")
 *   }
 *   window.rankVenues(venues, tradeSizeUsd, direction) — see below.
 *   window.sandwichRisk(attrs), window.deriveReserves(attrs),
 *   window.depthLabel(reserveUsd), window.buyBase, window.sellBase.
 *
 * All money inputs are USD unless the name says otherwise. All prices are
 * "quote token per base token" unless the name says USD.
 */

/** Depth verdict when reserve data is unusable. Never invent a number. */
var DEPTH_UNKNOWN = 'UNKNOWN';

var CAVEATS_TEXT = "Reserves are derived from GeckoTerminal reserve_in_usd (50/50 split " +
  "assumption, not on-chain reserves). Constant-product estimate: concentrated-liquidity " +
  "pools (Orca Whirlpools, Raydium CLMM, Meteora DLMM) may slip less than shown. " +
  "Pump.fun bonding-curve numbers are rough (±2× on impact is plausible). " +
  "Prices are a snapshot — re-fetch before trading.";

/**
 * Derive token reserves from a GeckoTerminal pool object.
 * Returns null when reserve_in_usd is null, zero, or non-numeric, or when
 * either USD price is missing/non-positive (caller must treat as UNKNOWN).
 */
function deriveReserves(attrs) {
  var reserveUsd = parseFloat(attrs.reserve_in_usd);
  var pBase = parseFloat(attrs.base_token_price_usd);
  var pQuote = parseFloat(attrs.quote_token_price_usd);
  if (!Number.isFinite(reserveUsd) || reserveUsd <= 0) return null;
  if (!Number.isFinite(pBase) || pBase <= 0) return null;
  if (!Number.isFinite(pQuote) || pQuote <= 0) return null;
  var base = reserveUsd / 2 / pBase;
  var quote = reserveUsd / 2 / pQuote;
  return { base: base, quote: quote, spot: quote / base };
}

/**
 * Constant-product BUY: spend `dyQuote` quote tokens, receive base tokens.
 * Fee (fraction) is taken from the input before the swap.
 */
function buyBase(x, y, dyQuote, feeRate) {
  feeRate = feeRate || 0;
  var dyEff = dyQuote * (1 - feeRate);
  var received = (x * dyEff) / (y + dyEff);
  var spot = y / x;
  var effectivePrice = dyQuote / received;
  return { received: received, effectivePrice: effectivePrice, priceImpactPct: ((effectivePrice - spot) / spot) * 100 };
}

/**
 * Constant-product SELL: spend `dxBase` base tokens, receive quote tokens.
 * Fee (fraction) is taken from the input before the swap.
 */
function sellBase(x, y, dxBase, feeRate) {
  feeRate = feeRate || 0;
  var dxEff = dxBase * (1 - feeRate);
  var received = (y * dxEff) / (x + dxEff);
  var spot = y / x;
  var effectivePrice = received / dxBase;
  return { received: received, effectivePrice: effectivePrice, priceImpactPct: ((spot - effectivePrice) / spot) * 100 };
}

/**
 * How much quote token can be spent before price impact hits `maxImpactPct`?
 * Fee excluded (fee shifts effective cost, not the curve's impact).
 */
function maxSpendForImpact(y, maxImpactPct) {
  var f = maxImpactPct / 100;
  if (f <= 0) return 0;
  if (f >= 1) return Infinity;
  return (y * f) / (1 - f);
}

/** Depth label for display. Thresholds are UI labels, not safety claims. */
function depthLabel(reserveUsd) {
  if (reserveUsd == null || !Number.isFinite(reserveUsd) || reserveUsd <= 0) return DEPTH_UNKNOWN;
  if (reserveUsd < 2000) return 'THIN';
  if (reserveUsd < 50000) return 'LOW';
  if (reserveUsd < 500000) return 'MEDIUM';
  return 'DEEP';
}

/**
 * Rank venues for ONE trade.
 * Ranking rule (exact):
 *  1. ELIGIBILITY: pool is rankable only if deriveReserves() succeeds.
 *     Anything else goes to `unranked` with reason 'UNKNOWN_DEPTH' — never
 *     ranked on an invented reserve.
 *  2. For each rankable pool simulate the user's exact trade with the
 *     caller-supplied per-venue feeRate (from fee config; pass 0 to rank on
 *     pure depth/price-impact alone).
 *  3. PRIMARY SORT: buy -> lowest effective USD price per base token;
 *     sell -> highest first.
 *  4. TIE-BREAKS (in order): higher reserve_in_usd, then higher h24 volume.
 *  5. FLAGS (not exclusions): impactPct > 5 => 'HIGH_IMPACT'; > 25 =>
 *     'EXTREME_IMPACT'; tradeSizeUsd > 50% of the pool's quote-side USD
 *     value (reserveUsd/2) => 'EXCEEDS_DEPTH'.
 */
function rankVenues(venues, tradeSizeUsd, direction) {
  direction = direction || 'buy';
  var ranked = [];
  var unranked = [];
  for (var i = 0; i < venues.length; i++) {
    var v = venues[i];
    var a = v.attrs;
    var res = deriveReserves(a);
    if (!res) {
      unranked.push({ dex: v.dex, address: a.address, name: a.name, reason: 'UNKNOWN_DEPTH' });
      continue;
    }
    var feeRate = (v.feeRate == null ? 0 : v.feeRate);
    var reserveUsd = parseFloat(a.reserve_in_usd);
    var pQuote = parseFloat(a.quote_token_price_usd);
    var pBase = parseFloat(a.base_token_price_usd);
    var receivedBase, receivedQuoteUsd, priceImpactPct;
    if (direction === 'buy') {
      var dyQuote = tradeSizeUsd / pQuote;
      var r = buyBase(res.base, res.quote, dyQuote, feeRate);
      receivedBase = r.received;
      receivedQuoteUsd = tradeSizeUsd; // USD spent
      priceImpactPct = r.priceImpactPct;
    } else {
      var dxBase = tradeSizeUsd / pBase;
      var r2 = sellBase(res.base, res.quote, dxBase, feeRate);
      receivedBase = dxBase; // base tokens sold
      receivedQuoteUsd = r2.received * pQuote; // USD received
      priceImpactPct = r2.priceImpactPct;
    }
    var effectiveUsd = direction === 'buy'
      ? tradeSizeUsd / receivedBase
      : receivedQuoteUsd / receivedBase;
    var flags = [];
    if (priceImpactPct > 25) flags.push('EXTREME_IMPACT');
    else if (priceImpactPct > 5) flags.push('HIGH_IMPACT');
    if (tradeSizeUsd > reserveUsd / 2) flags.push('EXCEEDS_DEPTH');
    ranked.push({
      dex: v.dex,
      address: a.address,
      name: a.name,
      reserveUsd: reserveUsd,
      h24VolumeUsd: parseFloat((a.volume_usd && a.volume_usd.h24) || NaN),
      h24Tx: ((a.transactions && a.transactions.h24 && a.transactions.h24.buys) || 0) +
        ((a.transactions && a.transactions.h24 && a.transactions.h24.sells) || 0),
      spotUsd: pBase,
      effectiveUsd: effectiveUsd,
      receivedBase: receivedBase,
      receivedQuoteUsd: receivedQuoteUsd,
      priceImpactPct: priceImpactPct,
      flags: flags
    });
  }
  ranked.sort(function (r1, r2) {
    var byPrice = direction === 'buy'
      ? r1.effectiveUsd - r2.effectiveUsd
      : r2.effectiveUsd - r1.effectiveUsd;
    return byPrice ||
      (r2.reserveUsd - r1.reserveUsd) ||
      ((r2.h24VolumeUsd || 0) - (r1.h24VolumeUsd || 0));
  });
  return { ranked: ranked, unranked: unranked };
}

/**
 * Sandwich / MEV-risk indicator — HEURISTIC ESTIMATE, never a guarantee.
 * Bands: 0–19 LOW, 20–49 ELEVATED, 50–74 HIGH, 75–100 EXTREME.
 * The UI must label this "Sandwich-risk estimate (heuristic)" and state that
 * a LOW score does not mean a trade is safe. It CANNOT detect private
 * bundles / Jito mempool activity, JIT liquidity, or whether YOUR specific
 * trade will be sandwiched.
 */
function sandwichRisk(attrs) {
  var score = 0;
  var signals = [];
  var reserveUsd = parseFloat(attrs.reserve_in_usd);
  var tx = attrs.transactions || {};
  var h1 = tx.h1 || { buys: 0, sells: 0 };
  var h1Tx = (h1.buys || 0) + (h1.sells || 0);
  var chg = attrs.price_change_percentage || {};
  var m5 = parseFloat(chg.m5 || 0);
  var h1chg = parseFloat(chg.h1 || 0);
  var ageH = (Date.now() - new Date(attrs.pool_created_at).getTime()) / 3600000;

  if (Number.isFinite(reserveUsd)) {
    if (reserveUsd < 2000) { score += 40; signals.push('liquidity under $2k'); }
    else if (reserveUsd < 10000) { score += 25; signals.push('liquidity under $10k'); }
    else if (reserveUsd < 50000) { score += 10; signals.push('liquidity under $50k'); }
  } else {
    signals.push('liquidity unknown — risk cannot be scored on depth');
  }
  if (Number.isFinite(reserveUsd) && reserveUsd < 50000 && h1Tx > 200) {
    score += 25; signals.push(h1Tx + ' trades in the last hour on a thin pool');
  } else if (h1Tx > 1000) {
    score += 15; signals.push(h1Tx + ' trades in the last hour');
  }
  if (h1Tx > 20) {
    var buyShare = (h1.buys || 0) / h1Tx;
    if (buyShare > 0.75 || buyShare < 0.25) {
      score += 15; signals.push('one-sided flow: ' + Math.round(buyShare * 100) + '% buys in the last hour');
    }
  }
  if (Number.isFinite(m5) && m5 > 20) { score += 10; signals.push('+' + m5.toFixed(1) + '% in the last 5 minutes'); }
  if (Number.isFinite(h1chg) && h1chg > 50) { score += 10; signals.push('+' + h1chg.toFixed(1) + '% in the last hour'); }
  if (Number.isFinite(ageH) && ageH < 24 && h1Tx > 500) {
    score += 10; signals.push('pool under 24h old with heavy trading');
  }
  score = Math.min(100, score);
  var band = score >= 75 ? 'EXTREME' : score >= 50 ? 'HIGH' : score >= 20 ? 'ELEVATED' : 'LOW';
  return { score: score, band: band, signals: signals };
}

/* ---------- browser contract adapter ---------- */

function estimateSlippage(input) {
  input = input || {};
  var pool = input.pool;
  var tradeSizeUsd = input.tradeSizeUsd;
  var direction = input.direction || 'buy';
  var attrs = (pool && pool.attributes) || {};

  if (!(tradeSizeUsd > 0)) {
    return { status: 'unavailable', note: 'Trade size must be greater than 0 USD.' };
  }
  // Dead-pool gate (no slippage number into a rugged pool): a pool whose
  // price is down ~100% in 24h, or whose reserve is effectively zero, is
  // priced as dead, not as cheap. Volume alone is NOT a liveness signal —
  // dead pools can still show huge volume.
  var h24chg = attrs.price_change_percentage && attrs.price_change_percentage.h24 != null
    ? parseFloat(attrs.price_change_percentage.h24) : null;
  var reserveUsd = parseFloat(attrs.reserve_in_usd);
  if ((h24chg != null && h24chg <= -99) || (Number.isFinite(reserveUsd) && reserveUsd < 1)) {
    return {
      status: 'unavailable',
      note: 'Pool appears dead (24h price change ' + (h24chg != null ? h24chg.toFixed(1) + '%' : 'n/a') +
        ', reserve ' + (Number.isFinite(reserveUsd) ? '$' + reserveUsd.toFixed(2) : 'unknown') +
        '). A slippage number here would price a trade into a rugged pool, so none is shown.'
    };
  }

  var res = deriveReserves(attrs);
  if (!res) {
    return {
      status: 'unavailable',
      note: 'Depth unknown — GeckoTerminal returned no usable reserve_in_usd for this pool, so slippage cannot be estimated. Never guessed.'
    };
  }
  var pQuote = parseFloat(attrs.quote_token_price_usd);
  var pBase = parseFloat(attrs.base_token_price_usd);
  if (!Number.isFinite(pQuote) || pQuote <= 0 || !Number.isFinite(pBase) || pBase <= 0) {
    return { status: 'unavailable', note: 'Pool price data missing — slippage cannot be estimated.' };
  }

  // Pure price impact (feeRate 0): fees are a separate breakdown row, so
  // they must not be folded into the slippage number.
  var receivedBase, receivedQuoteUsd, priceImpactPct, effectivePriceUsd, slippageUsd;
  if (direction === 'buy') {
    var dyQuote = tradeSizeUsd / pQuote;
    var r = buyBase(res.base, res.quote, dyQuote, 0);
    receivedBase = r.received;
    receivedQuoteUsd = tradeSizeUsd;
    priceImpactPct = r.priceImpactPct;
    effectivePriceUsd = tradeSizeUsd / receivedBase;
    slippageUsd = tradeSizeUsd - receivedBase * pBase;
  } else {
    var dxBase = tradeSizeUsd / pBase;
    var r2 = sellBase(res.base, res.quote, dxBase, 0);
    receivedBase = dxBase;
    receivedQuoteUsd = r2.received * pQuote;
    priceImpactPct = r2.priceImpactPct;
    effectivePriceUsd = receivedQuoteUsd / dxBase;
    slippageUsd = tradeSizeUsd - receivedQuoteUsd;
  }
  var flags = [];
  if (priceImpactPct > 25) flags.push('EXTREME_IMPACT');
  else if (priceImpactPct > 5) flags.push('HIGH_IMPACT');
  if (tradeSizeUsd > reserveUsd / 2) flags.push('EXCEEDS_DEPTH');

  return {
    status: 'ok',
    slippageUsd: slippageUsd,
    slippagePercent: (slippageUsd / tradeSizeUsd) * 100,
    effectivePriceUsd: effectivePriceUsd,
    method: 'constant-product (x*y=k) from derived reserves',
    source: 'GeckoTerminal reserve_in_usd + token prices (derived reserves)',
    sourceUrl: 'https://www.geckoterminal.com/solana/pools/' + (attrs.address || ''),
    receivedBase: receivedBase,
    receivedQuoteUsd: receivedQuoteUsd,
    priceImpactPct: priceImpactPct,
    spotUsd: pBase,
    flags: flags,
    depth: depthLabel(reserveUsd),
    sandwich: sandwichRisk(attrs),
    caveats: CAVEATS_TEXT
  };
}

if (typeof window !== 'undefined') {
  window.estimateSlippage = estimateSlippage;
  window.rankVenues = rankVenues;
  window.deriveReserves = deriveReserves;
  window.sandwichRisk = sandwichRisk;
  window.depthLabel = depthLabel;
  window.buyBase = buyBase;
  window.sellBase = sellBase;
  window.maxSpendForImpact = maxSpendForImpact;
  window.DEPTH_UNKNOWN = DEPTH_UNKNOWN;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    deriveReserves: deriveReserves, buyBase: buyBase, sellBase: sellBase,
    maxSpendForImpact: maxSpendForImpact, depthLabel: depthLabel,
    rankVenues: rankVenues, sandwichRisk: sandwichRisk,
    estimateSlippage: estimateSlippage, DEPTH_UNKNOWN: DEPTH_UNKNOWN
  };
}
