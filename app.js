/* Slipscan — app logic (static site, no build step, no framework).
 *
 * Data: GeckoTerminal API v2, keyless, fetched directly from the browser:
 *   GET https://api.geckoterminal.com/api/v2/search/pools?query=...&network=solana
 *   GET https://api.geckoterminal.com/api/v2/networks/solana/pools/{address}
 * Throttled to ~1 request/second with a small in-memory cache (30 s TTL).
 * API errors show a "data unavailable" state; nothing is ever invented.
 *
 * Integrated modules (all verified 2026-12-08):
 *   - fees.js      -> window.FEES, window.resolveVenueFees / resolveNetworkRows /
 *                     window.resolveJupiterRow / window.venueAppliedFeeRate
 *                     (fee config; null value = unverified; conditional fees
 *                     are shown, never silently added to a total)
 *   - slippage.js  -> window.estimateSlippage({ pool, tradeSizeUsd, direction }),
 *                     window.rankVenues, window.sandwichRisk
 *   - receipt.js   -> window.fetchReceipt(signature, opts)  (async)
 */

(function () {
  "use strict";

  var API_BASE = "https://api.geckoterminal.com/api/v2";
  var MIN_INTERVAL_MS = 1000; // ~1 req/s throttle (free-tier guidance)
  var CACHE_TTL_MS = 30000;   // GeckoTerminal Cache-Control max-age is 30 s
  var GECKO_POOL_URL = "https://www.geckoterminal.com/solana/pools/";

  var cache = new Map();
  var lastCallAt = 0;
  var queue = Promise.resolve();
  var currentPool = null;      // GeckoTerminal pool object (attributes + relationships)
  var currentSearchPools = []; // pools from the last search, for the venue table

  /* ---------- helpers ---------- */

  function $(id) { return document.getElementById(id); }

  function fmtUsd(n) {
    if (n === null || n === undefined || Number.isNaN(n)) return "—";
    return "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function fmtUsdShort(n) {
    if (n === null || n === undefined || Number.isNaN(n)) return "—";
    return "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
  }
  function fmtPct(n) {
    if (n === null || n === undefined || Number.isNaN(n)) return "—";
    return Number(n).toFixed(2) + "%";
  }
  // Adaptive precision for prices: $59.20 for SOL, $0.1229 for WIF,
  // $0.000004754 for a memecoin (fmtUsd would round those to $0.00).
  function fmtPrice(n) {
    if (n === null || n === undefined || Number.isNaN(n)) return "—";
    var abs = Math.abs(Number(n));
    if (abs >= 1000) return "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
    if (abs >= 1) return "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (abs >= 0.01) return "$" + Number(n).toFixed(4);
    return "$" + Number(n).toPrecision(4);
  }
  // Money amounts: $100.00 for normal sizes, $0.0003 (not $0.00) for tiny
  // ones like the 5,000-lamport base fee.
  function fmtMoney(n) {
    if (n === null || n === undefined || Number.isNaN(n)) return "—";
    var abs = Math.abs(Number(n));
    if (abs >= 0.01) return fmtUsd(n);
    if (abs === 0) return "$0.00";
    return "$" + Number(n).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  }
  // Amount formatting that keeps full precision (toLocaleString() defaults
  // to 3 fraction digits — 0.9603 SOL would print as "0.96").
  function fmtAmount(n) {
    if (n === null || n === undefined || Number.isNaN(n)) return "—";
    return Number(n).toLocaleString("en-US", { maximumFractionDigits: 9 });
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function setStatus(el, msg, isError) {
    el.textContent = msg || "";
    el.classList.toggle("error", !!isError);
  }
  function poolDexId(pool) {
    try { return pool.relationships.dex.data.id; } catch (e) { return ""; }
  }
  function poolAddress(pool) {
    return (pool.attributes && pool.attributes.address) || "";
  }

  /* ---------- fee context (pool -> resolver inputs) ---------- */

  // Symbols from the pool name ("BONK / SOL" -> base BONK, quote SOL).
  function poolSymbols(pool) {
    var name = ((pool.attributes || {}).name || "");
    var parts = name.split("/");
    if (parts.length === 2) {
      return { base: parts[0].trim().toUpperCase(), quote: parts[1].trim().toUpperCase() };
    }
    return { base: null, quote: null };
  }

  function buildCtx(pool, tradeSizeUsd) {
    var a = (pool && pool.attributes) || {};
    var sym = poolSymbols(pool);
    var solPriceUsd = null;
    if (sym.base === "SOL" && a.base_token_price_usd != null) solPriceUsd = parseFloat(a.base_token_price_usd);
    else if (sym.quote === "SOL" && a.quote_token_price_usd != null) solPriceUsd = parseFloat(a.quote_token_price_usd);
    if (solPriceUsd != null && !Number.isFinite(solPriceUsd)) solPriceUsd = null;

    var mcapUsd = null;
    if (a.market_cap_usd != null) mcapUsd = parseFloat(a.market_cap_usd);
    else if (a.fdv_usd != null) mcapUsd = parseFloat(a.fdv_usd);
    if (mcapUsd != null && !Number.isFinite(mcapUsd)) mcapUsd = null;
    // Pump.fun tokens have a 1B supply by definition (mcap = price x 1B);
    // derive the market cap from the price when the API does not report one.
    if (mcapUsd == null && (poolDexId(pool) === "pump-fun" || poolDexId(pool) === "pumpswap") &&
        a.base_token_price_usd != null) {
      mcapUsd = parseFloat(a.base_token_price_usd) * 1e9;
    }
    var mcapSol = (mcapUsd != null && solPriceUsd != null && solPriceUsd > 0)
      ? mcapUsd / solPriceUsd : null;

    var ageH = null;
    if (a.pool_created_at) {
      var t = Date.parse(a.pool_created_at);
      if (Number.isFinite(t)) ageH = (Date.now() - t) / 3600000;
    }
    return {
      tradeSizeUsd: tradeSizeUsd,
      pool: pool,
      solPriceUsd: solPriceUsd,
      quoteSymbol: sym.quote,
      baseSymbol: sym.base,
      poolAgeHours: ageH,
      mcapUsd: mcapUsd,
      mcapSol: mcapSol
    };
  }

  /* ---------- throttled, cached fetch ---------- */

  // Serialises requests and enforces MIN_INTERVAL_MS between starts.
  function throttledFetch(url) {
    queue = queue.then(function () {
      var now = Date.now();
      var wait = MIN_INTERVAL_MS - (now - lastCallAt);
      return new Promise(function (resolve) { setTimeout(resolve, wait > 0 ? wait : 0); });
    }).then(function () {
      lastCallAt = Date.now();
      return fetch(url, { headers: { Accept: "application/json" } });
    });
    return queue;
  }

  function cachedFetch(url) {
    var hit = cache.get(url);
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return Promise.resolve(hit.data);
    return throttledFetch(url).then(function (res) {
      if (!res.ok) throw new Error("GeckoTerminal returned HTTP " + res.status);
      return res.json();
    }).then(function (json) {
      cache.set(url, { ts: Date.now(), data: json });
      return json;
    });
  }

  /* ---------- GeckoTerminal ---------- */

  function searchPools(query) {
    var url = API_BASE + "/search/pools?query=" + encodeURIComponent(query) + "&network=solana";
    return cachedFetch(url).then(function (json) {
      return Array.isArray(json.data) ? json.data : [];
    });
  }

  function fetchPool(address) {
    var url = API_BASE + "/networks/solana/pools/" + encodeURIComponent(address);
    return cachedFetch(url).then(function (json) { return json.data || null; });
  }

  // Pools for one token: GET /networks/solana/tokens/{mint}/pools.
  // Used for venue discovery (same token, all venues). Note: this endpoint
  // 404s for a few tokens (verified 2026-12-08: the WIF mint) — callers fall
  // back to same-pair filtering of the search results.
  function fetchTokenPools(mint) {
    var url = API_BASE + "/networks/solana/tokens/" + encodeURIComponent(mint) + "/pools";
    return cachedFetch(url).then(function (json) {
      return Array.isArray(json.data) ? json.data : [];
    });
  }

  function tokenId(pool, which) {
    try { return pool.relationships[which].data.id || ""; } catch (e) { return ""; }
  }
  function mintOf(relId) {
    return String(relId || "").replace(/^solana_/, "");
  }

  // Venue comparison for the SELECTED pool: same token pair, all venues.
  // Search results are NOT ranked: a symbol search returns same-name
  // impostor tokens (e.g. "WIF" returns WIFR / wifbag / WIFSANTA), and
  // ranking those as "best" would compare different tokens.
  function loadVenueTableForPool(pool, sizeUsd, direction) {
    if (!pool) return;
    var baseId = tokenId(pool, "base_token");
    var quoteId = tokenId(pool, "quote_token");
    var done = function (pools, note) {
      renderVenueTable(pools, sizeUsd, direction, note);
    };
    if (!baseId) { done([pool], "Token id unknown — only the selected pool is shown."); return; }
    fetchTokenPools(mintOf(baseId)).then(function (pools) {
      var same = pools.filter(function (p) {
        var b = tokenId(p, "base_token"), q = tokenId(p, "quote_token");
        return (b === baseId && q === quoteId) || (b === quoteId && q === baseId);
      });
      if (same.length) { done(same, ""); return; }
      // Endpoint worked but listed no same-pair pool (or only others):
      // fall back to the search results, same-pair only.
      var fromSearch = (currentSearchPools || []).filter(function (p) {
        var b = tokenId(p, "base_token"), q = tokenId(p, "quote_token");
        return (b === baseId && q === quoteId) || (b === quoteId && q === baseId);
      });
      if (fromSearch.length) { done(fromSearch, "GeckoTerminal listed no same-pair pools for this token, so venues come from the last search."); return; }
      done([pool], "GeckoTerminal returned no pool list for this token, so only the selected pool is shown.");
    }).catch(function () {
      var fromSearch = (currentSearchPools || []).filter(function (p) {
        var b = tokenId(p, "base_token"), q = tokenId(p, "quote_token");
        return (b === baseId && q === quoteId) || (b === quoteId && q === baseId);
      });
      if (fromSearch.length) { done(fromSearch, "Venue list unavailable from the token endpoint — venues come from the last search."); return; }
      done([pool], "Venue list unavailable for this token (GeckoTerminal returned no pool list) — only the selected pool is shown.");
    });
  }

  /* ---------- pool selection / rendering ---------- */

  function renderPool(pool) {
    currentPool = pool;
    var a = pool.attributes || {};
    $("pool-name").textContent = a.name || poolAddress(pool) || "Unknown pool";
    $("pool-dex").textContent = poolDexId(pool) || "unknown venue";
    $("pool-price").textContent = a.base_token_price_usd != null
      ? fmtPrice(a.base_token_price_usd) + " USD" : "—";
    $("pool-reserve").textContent = a.reserve_in_usd != null
      ? fmtUsdShort(a.reserve_in_usd) + " USD" : "—";
    $("pool-volume").textContent = a.volume_usd && a.volume_usd.h24 != null
      ? fmtUsdShort(a.volume_usd.h24) + " USD" : "—";
    $("pool-change").textContent = a.price_change_percentage && a.price_change_percentage.h24 != null
      ? fmtPct(a.price_change_percentage.h24) : "—";
    $("pool-source-link").href = GECKO_POOL_URL + poolAddress(pool);
    $("pool-summary").hidden = false;
    updateWarnings();
  }

  // Venue comparison: rank by effective USD price after slippage + the
  // venue's applied fee (best = lowest for a buy, highest for a sell).
  // Venues with unknown depth are shown, never ranked best.
  function renderVenueTable(pools, sizeUsd, direction, extraNote) {
    var tbody = $("venue-rows");
    tbody.innerHTML = "";
    if (!pools.length) {
      $("venue-table").hidden = true;
      $("venues-empty").hidden = false;
      return;
    }
    $("venues-empty").hidden = true;
    $("venue-table").hidden = false;

    var size = (sizeUsd && sizeUsd > 0) ? sizeUsd : 100;
    var dir = direction || "buy";
    var ranked = [], unranked = [];
    if (typeof window.rankVenues === "function") {
      var venues = pools.map(function (pool) {
        var ctx = buildCtx(pool, size);
        var fr = (typeof window.venueAppliedFeeRate === "function")
          ? window.venueAppliedFeeRate(poolDexId(pool), ctx) : { rate: 0 };
        return { attrs: pool.attributes || {}, dex: poolDexId(pool) || "—", feeRate: fr.rate, _feeNote: fr.note, _feeLabel: fr.label };
      });
      var res = window.rankVenues(venues, size, dir);
      ranked = res.ranked;
      unranked = res.unranked;
      // Carry the fee label/note onto the ranked rows for display.
      ranked.forEach(function (r) {
        for (var i = 0; i < venues.length; i++) {
          if (venues[i].attrs.address === r.address) { r.feeLabel = venues[i]._feeLabel; r.feeNote = venues[i]._feeNote; break; }
        }
      });
    } else {
      unranked = pools.map(function (p) { return { dex: poolDexId(p) || "—", address: poolAddress(p), name: (p.attributes || {}).name, reason: "UNKNOWN_DEPTH" }; });
    }

    ranked.forEach(function (r, i) {
      var tr = document.createElement("tr");
      if (i === 0) {
        tr.classList.add("best-row");
      }
      var tdVenue = document.createElement("td");
      tdVenue.innerHTML = esc(r.dex) + (i === 0 ? ' <span class="best-tag">BEST</span>' : "");
      var tdEff = document.createElement("td");
      tdEff.innerHTML = fmtPrice(r.effectiveUsd) + " USD" +
        (r.flags && r.flags.length ? '<br><span class="est">' + esc(r.flags.join(" · ")) + "</span>" : "") +
        (r.feeLabel ? '<br><span class="est">fee: ' + esc(r.feeLabel) + "</span>" : "");
      var tdDepth = document.createElement("td");
      tdDepth.textContent = r.reserveUsd != null ? fmtUsdShort(r.reserveUsd) + " USD" : "—";
      var tdVol = document.createElement("td");
      tdVol.textContent = (r.h24VolumeUsd != null && Number.isFinite(r.h24VolumeUsd)) ? fmtUsdShort(r.h24VolumeUsd) + " USD" : "—";
      var tdPool = document.createElement("td");
      tdPool.textContent = r.name || r.address;
      tr.appendChild(tdVenue); tr.appendChild(tdEff); tr.appendChild(tdDepth); tr.appendChild(tdVol); tr.appendChild(tdPool);
      tbody.appendChild(tr);
    });
    unranked.forEach(function (u) {
      var tr = document.createElement("tr");
      var tdVenue = document.createElement("td"); tdVenue.textContent = u.dex;
      var tdEff = document.createElement("td");
      tdEff.innerHTML = '<span class="badge-unverified">depth unknown</span>';
      var tdDepth = document.createElement("td"); tdDepth.textContent = "—";
      var tdVol = document.createElement("td"); tdVol.textContent = "—";
      var tdPool = document.createElement("td");
      tdPool.textContent = (u.name || u.address) + " — trade at your own risk";
      tr.appendChild(tdVenue); tr.appendChild(tdEff); tr.appendChild(tdDepth); tr.appendChild(tdVol); tr.appendChild(tdPool);
      tbody.appendChild(tr);
    });
    $("venue-note").textContent = "Ranked at " + fmtUsd(size) + " (" + dir + "), best = lowest effective price after slippage + venue fee. " +
      "Venues with unknown depth are listed, never ranked. " +
      "Meteora rows exclude the pool fee (pool-dependent)." +
      (extraNote ? " " + extraNote : "");
  }

  function renderSearchResults(pools) {
    var ul = $("search-results");
    ul.innerHTML = "";
    pools.forEach(function (pool) {
      var a = pool.attributes || {};
      var li = document.createElement("li");
      var btn = document.createElement("button");
      btn.type = "button";
      btn.innerHTML = esc(a.name || poolAddress(pool)) +
        '<span class="result-meta">' + esc(poolDexId(pool) || "") +
        (a.base_token_price_usd != null ? " · " + esc(fmtUsd(a.base_token_price_usd)) + " USD" : "") +
        (a.reserve_in_usd != null ? " · depth " + esc(fmtUsdShort(a.reserve_in_usd)) + " USD" : "") + "</span>";
      btn.addEventListener("click", function () {
        $("pool-address").value = poolAddress(pool);
        renderPool(pool);
        loadVenueTableForPool(pool, currentTradeSize(), $("direction").value);
        setStatus($("calc-status"), "Pool selected: " + (a.name || poolAddress(pool)) + ". Enter a trade size and calculate.");
      });
      li.appendChild(btn);
      ul.appendChild(li);
    });
    if (!pools.length) {
      var li = document.createElement("li");
      li.textContent = "No Solana pools found for that search.";
      ul.appendChild(li);
    }
  }

  function currentTradeSize() {
    var s = parseFloat($("trade-size").value);
    return (s > 0) ? s : 100; // $100 default for ranking before a size is entered
  }

  /* ---------- warnings ---------- */

  function setWarning(id, state, stateText) {
    var el = $(id);
    el.setAttribute("data-state", state);
    el.querySelector(".warn-state").textContent = stateText;
  }

  function updateWarnings() {
    if (!currentPool) return;
    var dex = poolDexId(currentPool);
    var name = ((currentPool.attributes || {}).name || "").toLowerCase();
    var a = currentPool.attributes || {};

    // Block0: verified 1% (as at 7 Dec 2026) — creation block, non-creator
    // wallets only, coins created after the 27 Nov 2026 program upgrade.
    // Creation-block status cannot be determined from pool data, so a
    // Pump.fun pool shows the condition, never a silent charge.
    if (dex === "pump-fun") {
      setWarning("warn-block0", "applies",
        "May apply to this pool (Pump.fun): +1% in the coin's creation block, non-creator wallets only; coins created before the 27 Nov 2026 upgrade are exempt. Check the pool age — the fee is NOT added to the total unless the trade is in the creation block.");
    } else {
      setWarning("warn-block0", "clear", "Does not apply — this is not a Pump.fun pool.");
    }

    // Raydium fee-vault migration: a warning, not a cost. Legacy addresses
    // rejected 21 Dec 2026 13:00 UTC; SDK >= 0.2.88-alpha required.
    if (dex === "raydium" && name.indexOf("launchlab") !== -1) {
      setWarning("warn-raydium", "applies",
        "Applies to this pool (Raydium LaunchLab): legacy fee-vault addresses are REJECTED from 21 Dec 2026 13:00 UTC; SDK >= 0.2.88-alpha required. Fee rates did NOT change — this is a breakage risk, not a cost.");
    } else if (dex === "raydium") {
      setWarning("warn-raydium", "clear", "Does not appear to be a LaunchLab pool.");
    } else {
      setWarning("warn-raydium", "clear", "Does not apply — this is not a Raydium pool.");
    }

    // Sandwich: heuristic score from the slippage module (pool data only).
    if (typeof window.sandwichRisk === "function") {
      var s = window.sandwichRisk(a);
      var state = s.band === "LOW" ? "clear" : (s.band === "ELEVATED" ? "unknown" : "applies");
      setWarning("warn-sandwich", state,
        "Sandwich-risk estimate (heuristic): " + s.score + "/100 — " + s.band +
        (s.signals.length ? " (" + s.signals.join("; ") + ")." : ".") +
        " A LOW score does NOT mean safe: private bundles / Jito activity are invisible to this API.");
    } else {
      setWarning("warn-sandwich", "unknown",
        "Not assessed — sandwich indicator is pending the verified slippage module." +
        (a.reserve_in_usd != null ? " Pool depth: " + fmtUsdShort(a.reserve_in_usd) + " USD (GeckoTerminal)." : ""));
    }

    // Failure-rate context: informational, no per-pool figure in this build.
    setWarning("warn-failure", "unknown",
      "Context only — a material share of Solana transactions fail, most often from slippage. A failed swap still costs its priority fee.");
  }

  /* ---------- breakdown / calculation ---------- */

  function feeSourceCell(row) {
    if (row.url) return '<a href="' + esc(row.url) + '" target="_blank" rel="noopener">' + esc(row.source) + "</a>";
    return esc(row.source);
  }

  function renderBreakdown(opts) {
    var tbody = $("breakdown-rows");
    tbody.innerHTML = "";
    var rows = [];

    rows.push({
      label: "Spot value <span class='est'>est.</span>",
      amount: fmtUsd(opts.tradeSizeUsd) + " USD",
      source: '<a href="https://www.geckoterminal.com/" target="_blank" rel="noopener">GeckoTerminal spot price</a>'
    });

    if (opts.slippage.status === "ok") {
      rows.push({
        label: "Slippage estimate <span class='est'>est.</span>" +
          (opts.slippage.flags && opts.slippage.flags.length ? " <span class='badge-unverified'>" + esc(opts.slippage.flags.join(" · ")) + "</span>" : ""),
        amount: fmtUsd(opts.slippage.slippageUsd) + " USD (" + fmtPct(opts.slippage.slippagePercent) + ")",
        source: opts.slippage.sourceUrl
          ? '<a href="' + esc(opts.slippage.sourceUrl) + '" target="_blank" rel="noopener">' + esc(opts.slippage.source) + "</a>"
          : esc(opts.slippage.source || "")
      });
    } else {
      rows.push({
        label: "Slippage estimate <span class='est'>est.</span> <span class='badge-unverified'>unverified</span>",
        amount: "—",
        source: esc(opts.slippage.note || "Slippage could not be estimated for this pool.")
      });
    }

    // Fee rows from the resolver: applied fees (inTotal) + conditional rows
    // (shown with their amount, excluded from the total) + network rows.
    (opts.feeRows || []).forEach(function (fee) {
      var badge = fee.verified ? "<span class='badge-ok'>verified</span>" : "<span class='badge-unverified'>unverified</span>";
      var cond = fee.conditional ? " <span class='badge-conditional'>conditional — not in total</span>" : "";
      rows.push({
        label: esc(fee.label) + " <span class='est'>est.</span> " + badge + cond,
        amount: fee.amountUsd === null ? "—" : fmtMoney(fee.amountUsd) + " USD",
        source: feeSourceCell(fee) + (fee.note ? "<br>" + esc(fee.note) : "")
      });
    });

    rows.forEach(function (r) {
      var tr = document.createElement("tr");
      var tdLabel = document.createElement("td"); tdLabel.innerHTML = r.label;
      var tdAmount = document.createElement("td"); tdAmount.textContent = r.amount;
      var tdSource = document.createElement("td"); tdSource.className = "fee-source"; tdSource.innerHTML = r.source;
      tr.appendChild(tdLabel); tr.appendChild(tdAmount); tr.appendChild(tdSource);
      tbody.appendChild(tr);
    });

    // Totals: computable when slippage is known AND every in-total fee row
    // has a USD amount. Conditional rows are excluded by design — the
    // headline names them so nothing is hidden.
    var inTotal = (opts.feeRows || []).filter(function (f) { return f.inTotal; });
    var computable = opts.slippage.status === "ok" &&
      inTotal.every(function (f) { return f.amountUsd !== null && f.amountUsd !== undefined; });
    var headline, totalCost, effPrice, youReceive;

    if (computable) {
      var feeTotal = inTotal.reduce(function (s, f) { return s + f.amountUsd; }, 0);
      totalCost = opts.slippage.slippageUsd + feeTotal;
      var pct = opts.tradeSizeUsd > 0 ? (totalCost / opts.tradeSizeUsd) * 100 : null;
      youReceive = opts.tradeSizeUsd - totalCost;
      // Effective price after slippage AND the applied fees (tokens received
      // with the fee taken from the input before the swap).
      effPrice = feeAdjustedEffectivePrice(opts);
      headline = "You pay " + fmtUsd(opts.tradeSizeUsd) + " (est.) to receive " +
        fmtUsd(youReceive) + " (est.) — true cost " + fmtUsd(totalCost) +
        " (est.)" + (pct !== null ? " (" + fmtPct(pct) + ")" : "") + ".";
      var cond = (opts.feeRows || []).filter(function (f) { return f.conditional && f.amountUsd !== null; });
      if (cond.length) {
        headline += " Not in this total (conditional): " +
          cond.map(function (f) { return f.label + " " + fmtUsd(f.amountUsd); }).join("; ") + ".";
      }
    } else {
      totalCost = null; youReceive = null;
      effPrice = opts.slippage.status === "ok" && opts.slippage.effectivePriceUsd != null
        ? fmtUsd(opts.slippage.effectivePriceUsd) + " USD (after slippage, before fees)" : "—";
      var missing = [];
      if (opts.slippage.status !== "ok") missing.push("slippage estimate");
      inTotal.forEach(function (f) { if (f.amountUsd === null) missing.push(f.label); });
      headline = "You pay " + fmtUsd(opts.tradeSizeUsd) + " (est.) to receive — ; " +
        "true cost cannot be totalled yet — " + (missing.length ? missing.join("; ") + " still unknown." : "see the rows above.");
    }

    $("headline").textContent = headline;
    $("total-cost").textContent = totalCost === null ? "— (cannot total — see rows)" : fmtUsd(totalCost) + " USD (est.)";
    $("effective-price").textContent = effPrice === "—" ? "—" : effPrice + " (est.)";
    $("you-receive").textContent = youReceive === null ? "—" : fmtUsd(youReceive) + " USD (est.)";
    // Stacked cost bar: slippage vs in-total fees as shares of the total
    // true cost. Widths only — amounts and the total are computed above,
    // unchanged. Hidden whenever no total can be computed.
    var costBar = $("cost-bar");
    if (computable && totalCost > 0) {
      var slipUsd = opts.slippage.slippageUsd || 0;
      var feeUsd = feeTotal;
      $("cost-bar-slippage").style.width = Math.max(0, Math.min(100, slipUsd / totalCost * 100)) + "%";
      $("cost-bar-fees").style.width = Math.max(0, Math.min(100, feeUsd / totalCost * 100)) + "%";
      $("cost-legend-slip").textContent = fmtUsd(slipUsd) + " (" + fmtPct(slipUsd / totalCost * 100) + ")";
      $("cost-legend-fee").textContent = fmtUsd(feeUsd) + " (" + fmtPct(feeUsd / totalCost * 100) + ")";
      costBar.hidden = false;
    } else {
      costBar.hidden = true;
    }
    if (opts.slippage.caveats) {
      $("slippage-caveats").textContent = "Slippage method: " + opts.slippage.method + ". " + opts.slippage.caveats;
      $("slippage-caveats").hidden = false;
    } else if (opts.slippage.status === "ok") {
      $("slippage-caveats").hidden = true;
    }
    $("breakdown-empty").hidden = true;
    $("breakdown-content").hidden = false;
  }

  // Effective USD price per base token after slippage AND the applied venue
  // fee (fee taken from the input before the swap, constant-product math).
  function feeAdjustedEffectivePrice(opts) {
    if (!opts.pool || opts.appliedFeeRate == null) {
      return opts.slippage.effectivePriceUsd != null ? fmtPrice(opts.slippage.effectivePriceUsd) + " USD" : "—";
    }
    var res = (typeof window.deriveReserves === "function") ? window.deriveReserves(opts.pool.attributes || {}) : null;
    if (!res) return fmtPrice(opts.slippage.effectivePriceUsd) + " USD";
    var a = opts.pool.attributes || {};
    var pQuote = parseFloat(a.quote_token_price_usd);
    var pBase = parseFloat(a.base_token_price_usd);
    if (!Number.isFinite(pQuote) || !Number.isFinite(pBase) || pQuote <= 0 || pBase <= 0) {
      return fmtPrice(opts.slippage.effectivePriceUsd) + " USD";
    }
    if (opts.direction === "sell") {
      var dxBase = opts.tradeSizeUsd / pBase;
      var r = window.sellBase(res.base, res.quote, dxBase, opts.appliedFeeRate);
      var receivedUsd = r.received * pQuote;
      return fmtPrice(receivedUsd / dxBase) + " USD";
    }
    var dyQuote = opts.tradeSizeUsd / pQuote;
    var r2 = window.buyBase(res.base, res.quote, dyQuote, opts.appliedFeeRate);
    return fmtPrice(opts.tradeSizeUsd / r2.received) + " USD";
  }

  function calculate() {
    var size = parseFloat($("trade-size").value);
    if (!currentPool) { setStatus($("calc-status"), "Select a pool first (search, or paste a pool address).", true); return; }
    if (!(size > 0)) { setStatus($("calc-status"), "Enter a trade size greater than 0 USD.", true); return; }

    var venue = $("venue").value;
    var dex = poolDexId(currentPool);
    var venueKey = venue === "auto" ? dex : venue;
    var direction = $("direction").value;
    var ctx = buildCtx(currentPool, size);

    var slippage = { status: "pending", note: "Slippage module not loaded." };
    try {
      if (typeof window.estimateSlippage === "function") {
        slippage = window.estimateSlippage({ pool: currentPool, tradeSizeUsd: size, direction: direction }) || slippage;
      }
    } catch (e) {
      slippage = { status: "unavailable", note: "Slippage module error: " + e.message };
    }

    var feeRows = [];
    var appliedFeeRate = null;
    try {
      if (typeof window.resolveVenueFees === "function") feeRows = feeRows.concat(window.resolveVenueFees(venueKey, ctx));
      if (typeof window.resolveNetworkRows === "function") feeRows = feeRows.concat(window.resolveNetworkRows(ctx));
      if (typeof window.resolveJupiterRow === "function") feeRows.push(window.resolveJupiterRow(ctx));
      if (typeof window.venueAppliedFeeRate === "function") {
        var fr = window.venueAppliedFeeRate(venueKey, ctx);
        appliedFeeRate = fr.rate;
      }
    } catch (e) {
      setStatus($("calc-status"), "Fee config error: " + e.message, true);
      return;
    }

    renderBreakdown({ tradeSizeUsd: size, slippage: slippage, feeRows: feeRows, appliedFeeRate: appliedFeeRate, pool: currentPool, direction: direction });
    loadVenueTableForPool(currentPool, size, direction);
    updateWarnings();
    setStatus($("calc-status"),
      slippage.status === "ok"
        ? "Calculated from live GeckoTerminal pool data. Conditional fees (creation-block, app-only, referral) are shown but not in the total."
        : "Calculated with unknown rows — " + (slippage.note || "slippage could not be estimated") + " No total is shown.");
  }

  /* ---------- methodology fee list ---------- */

  function renderMethodologyFees() {
    var ul = $("methodology-fees");
    ul.innerHTML = "";
    if (!window.FEES) { ul.innerHTML = "<li>Fee config (fees.js) failed to load.</li>"; return; }
    var net = window.FEES.network || {};
    Object.keys(net).forEach(function (k) { addFeeLi(ul, "Network", net[k]); });
    if (window.FEES.jupiter) {
      (window.FEES.jupiter.fees || []).forEach(function (f) { addFeeLi(ul, "Jupiter", f); });
    }
    Object.keys(window.FEES.venues || {}).forEach(function (vk) {
      var v = window.FEES.venues[vk];
      (v.fees || []).forEach(function (f) { addFeeLi(ul, v.name, f); });
    });
    function addFeeLi(ulEl, group, fee) {
      var li = document.createElement("li");
      var display = (typeof window.feeDisplayText === "function") ? window.feeDisplayText(fee) : String(fee.value);
      var verified = fee.status === "VERIFIED";
      li.innerHTML = "<strong>" + esc(group) + " — " + esc(fee.label) + ":</strong> " +
        esc(display) + " " +
        (verified ? "<span class='badge-ok'>verified</span> " : "<span class='badge-unverified'>" + esc((fee.status || "unverified").toLowerCase()) + "</span> ") +
        "Source: " + (fee.url
          ? '<a href="' + esc(fee.url) + '" target="_blank" rel="noopener">' + esc(fee.source) + "</a>"
          : esc(fee.source)) + ". " + esc(fee.applies || "") +
        (fee.note ? " " + esc(fee.note) : "");
      ulEl.appendChild(li);
    }
  }

  /* ---------- receipt ---------- */

  function onReceiptSubmit(e) {
    e.preventDefault();
    var sig = $("tx-signature").value.trim();
    if (!sig) { setStatus($("receipt-status"), "Paste a Solana transaction signature first.", true); return; }
    setStatus($("receipt-status"), "Fetching receipt…");
    var opts = {};
    var rpcUrl = $("receipt-rpc-url") ? $("receipt-rpc-url").value.trim() : "";
    if (rpcUrl) opts.rpcUrl = rpcUrl;
    var expectedOut = $("receipt-expected-out") ? parseFloat($("receipt-expected-out").value) : NaN;
    if (Number.isFinite(expectedOut) && expectedOut > 0) opts.expectedOut = expectedOut;
    var p;
    try {
      p = (typeof window.fetchReceipt === "function")
        ? Promise.resolve(window.fetchReceipt(sig, opts))
        : Promise.resolve({ status: "pending", note: "Receipt module not loaded." });
    } catch (err) {
      p = Promise.resolve({ status: "error", note: "Receipt module error: " + err.message });
    }
    p.then(function (r) {
      r = r || { status: "error", note: "Receipt module returned nothing." };
      if (r.status === "ok") {
        var d = r.detail || {};
        if (r.failed) {
          $("receipt-in").textContent = "— (failed tx)";
          $("receipt-out").textContent = "— (failed tx)";
          $("receipt-fees").textContent = r.feesPaid ? r.feesPaid.amount + " " + r.feesPaid.unit : "—";
          $("receipt-vs-spot").textContent = "—";
          $("receipt-sandwich").textContent = "Not applicable";
          $("receipt-vs-adjacent").textContent = "—";
          $("receipt-vs-quoted").textContent = "—";
          $("receipt-other-out").textContent = "—";
          $("receipt-limitations").textContent = r.note || "Transaction failed on-chain: no swap executed. The fee was still paid.";
          $("receipt-result").hidden = false;
          setStatus($("receipt-status"), r.note || "Transaction failed — fee paid, no swap.", true);
          return;
        }
        $("receipt-in").textContent = r.actualIn ? fmtAmount(r.actualIn.amount) + " " + r.actualIn.unit : "—";
        $("receipt-out").textContent = r.actualOut ? fmtAmount(r.actualOut.amount) + " " + r.actualOut.unit : "—";
        var feeText = r.feesPaid ? r.feesPaid.amount + " " + r.feesPaid.unit : "—";
        if (d.feeUsd != null) feeText += " (≈ " + fmtUsd(d.feeUsd) + ")";
        if (d.fee) feeText += " — base " + d.fee.baseLamports + " lamports, priority " + d.fee.priorityLamports + " lamports";
        $("receipt-fees").textContent = feeText;
        var vsSpot = "—";
        if (r.effectivePriceUsd != null && r.spotAtTxTimeUsd != null) {
          vsSpot = fmtPrice(r.effectivePriceUsd) + " vs " + fmtPrice(r.spotAtTxTimeUsd) + " USD (1-min candle open at tx time)";
          if (d.vsCandleOpenPct != null) vsSpot += " — " + d.vsCandleOpenPct.toFixed(2) + "% vs open";
          if (d.vsCandleClosePct != null) vsSpot += ", " + d.vsCandleClosePct.toFixed(2) + "% vs close";
          if (d.candleMovePct != null) vsSpot += " (candle moved " + d.candleMovePct.toFixed(2) + "% inside the minute — mostly market move, not execution)";
        }
        $("receipt-vs-spot").textContent = vsSpot;
        $("receipt-sandwich").textContent = r.sandwichVerdict || "—";
        var adj = "—";
        if (d.vsPrevTradePct != null || d.vsNextTradePct != null) {
          var parts = [];
          if (d.vsPrevTradePct != null) parts.push(d.vsPrevTradePct.toFixed(2) + "% vs previous same-direction trade");
          if (d.vsNextTradePct != null) parts.push(d.vsNextTradePct.toFixed(2) + "% vs next same-direction trade");
          adj = parts.join("; ") + " (tightest execution reference — same pool, seconds apart).";
        }
        $("receipt-vs-adjacent").textContent = adj;
        $("receipt-vs-quoted").textContent = d.vsQuotedPct != null
          ? d.vsQuotedPct.toFixed(2) + "% vs the expected output you pasted"
          : (d.vsQuotedNote || "No quote pasted: \"vs quoted\" needs the expected output amount. Comparisons above are vs pool spot / adjacent trades instead.");
        var other = "—";
        if (d.otherSolOut != null && d.otherSolOut > 0) {
          other = d.otherSolOut.toFixed(6) + " SOL left the wallet inside the router call — shown as an unlabelled router transfer, not as a fee (its purpose is not labelled on-chain).";
        } else if (d.otherSolOut != null) {
          other = "0 SOL — all SOL out is accounted for (swap input + network fee).";
        }
        $("receipt-other-out").textContent = other;
        $("receipt-limitations").textContent =
          "Honest limits: no original quote exists on-chain (paste your expected output for a true vs-quoted check). " +
          "Sandwich check is a heuristic — private-order-flow / Jito-bundle sandwiches leave no public neighbour pattern and are NOT detectable. " +
          "Multi-hop routes: net in/out is exact; per-leg prices are reconstructed and may be ambiguous. " +
          "Old transactions may be pruned from public RPCs — paste the transaction JSON instead (see README). " +
          (r.sandwichEvidence ? "Sandwich evidence: " + r.sandwichEvidence : "");
        $("receipt-result").hidden = false;
        setStatus($("receipt-status"), r.source ? "Source: " + r.source + ". " + (d.output && d.output.pool ? "Output-token pool used: " + d.output.pool + "." : "") : "Receipt ready.");
      } else {
        // Pending / unavailable / not-found / error: show the message, never fake figures.
        $("receipt-result").hidden = true;
        setStatus($("receipt-status"), r.note || "Receipt unavailable — no figures shown.", r.status === "error");
      }
    }).catch(function (err) {
      setStatus($("receipt-status"), "Receipt failed: " + err.message + " (data unavailable — no figures shown).", true);
    });
  }

  /* ---------- wiring ---------- */

  $("search-btn").addEventListener("click", function () {
    var q = $("token-search").value.trim();
    if (!q) { setStatus($("calc-status"), "Type a token name or symbol to search.", true); return; }
    setStatus($("calc-status"), "Searching GeckoTerminal…");
    searchPools(q).then(function (pools) {
      currentSearchPools = pools;
      renderSearchResults(pools);
      // Venue comparison is per selected pool (same token pair), not per
      // search: a symbol search returns impostor tokens. It renders when
      // a pool is picked.
      setStatus($("calc-status"), pools.length ? pools.length + " pool(s) found. Pick one to calculate." : "No Solana pools found for that search.", !pools.length);
    }).catch(function (err) {
      setStatus($("calc-status"), "Search unavailable: " + err.message + " — data unavailable, please retry.", true);
    });
  });

  $("token-search").addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); $("search-btn").click(); }
  });

  $("pool-address").addEventListener("change", function () {
    var addr = $("pool-address").value.trim();
    if (!addr) return;
    setStatus($("calc-status"), "Loading pool…");
    fetchPool(addr).then(function (pool) {
      if (!pool) { setStatus($("calc-status"), "Pool not found for that address.", true); return; }
      currentSearchPools = [pool];
      renderPool(pool);
      loadVenueTableForPool(pool, currentTradeSize(), $("direction").value);
      setStatus($("calc-status"), "Pool loaded: " + ((pool.attributes || {}).name || addr) + ".");
    }).catch(function (err) {
      setStatus($("calc-status"), "Pool data unavailable: " + err.message + " — please retry.", true);
    });
  });

  $("calc-form").addEventListener("submit", function (e) { e.preventDefault(); calculate(); });
  $("receipt-form").addEventListener("submit", onReceiptSubmit);

  renderMethodologyFees();
})();
