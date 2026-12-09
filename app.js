/* Slipscan — app logic (static site, no build step, no framework).
 *
 * Data: GeckoTerminal API v2, keyless, fetched directly from the browser:
 *   GET https://api.geckoterminal.com/api/v2/search/pools?query=...&network=solana
 *   GET https://api.geckoterminal.com/api/v2/networks/solana/pools/{address}
 * Market strip: CoinGecko public API v3, keyless:
 *   GET https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd&include_24hr_change=true
 * On Vercel the strip calls the same-origin proxy
 * `GET /api/coingecko/simple/price?...` first (a serverless function
 * holding the Analyst key server-side — the client never sees a key);
 * if the proxy is absent (404 / network failure) it falls back to the
 * public keyless endpoint above.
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
 *   - chart.js     -> window.renderPoolChart(address) (plain-canvas candles)
 *   - router.js    -> hash routes #/calculator #/venues #/receipt #/fees
 *
 * Views: calculator (pool search + chart + trade panel + breakdown +
 * warnings), venues (same-pair comparison), receipt, fees (reference
 * table). All calculator element IDs are preserved; only the layout
 * changed. Math and fee logic are untouched.
 */

(function () {
  "use strict";

  var API_BASE = "https://api.geckoterminal.com/api/v2";
  var CG_PROXY_BASE = "/api/coingecko"; // same-origin proxy (Vercel serverless fn, Analyst key server-side)
  var CG_PUBLIC_BASE = "https://api.coingecko.com/api/v3"; // public API, keyless fallback
  var cgProxyAbsent = false; // set once the proxy 404s / fails to connect, for the session
  var STRIP_REFRESH_MS = 60000; // market strip refreshes ~once a minute
  var MIN_INTERVAL_MS = 1000; // ~1 req/s throttle (free-tier guidance)
  var CACHE_TTL_MS = 30000;   // GeckoTerminal Cache-Control max-age is 30 s
  var GECKO_POOL_URL = "https://www.geckoterminal.com/solana/pools/";

  var cache = new Map();
  var lastCallAt = 0;
  var queue = Promise.resolve();
  var currentPool = null;      // GeckoTerminal pool object (attributes + relationships)
  var currentSearchPools = []; // pools from the last search, for the venue table
  var lastRenderedPools = [];  // pools backing the rows currently in #search-results
  var highlightedIndex = -1;   // index into lastRenderedPools of the highlighted dropdown row
  var searchWindow = "h24";    // m5 | h1 | h24 — time window for search rows
  var lastVenueData = null;    // { ranked, unranked, size, dir } for sorting
  var venueSort = { key: null, dir: 1 };
  var stripLoaded = false;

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
  // The leading .catch() keeps one failed fetch from poisoning the
  // queue: without it a rejected queue makes every later fetch reject
  // without ever running (the strip's fallback fetch can fail on a
  // host with no proxy and no internet, which used to kill search).
  function throttledFetch(url) {
    queue = queue.catch(function () {}).then(function () {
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
    if (typeof window.renderPoolChart === "function") window.renderPoolChart(poolAddress(pool));
    updateWarnings();
  }

  /* ---------- market strip ---------- */

  // CoinGecko v3 market data, proxy-first: try the same-origin
  // /api/coingecko/<path> proxy; a 404 or network failure means no proxy
  // on this host, so remember that for the session and use the public
  // keyless endpoint directly. Other proxy errors (e.g. upstream 429)
  // surface as unavailable — never fake numbers, never a key in the client.
  function fetchCgPublic(path) {
    return cachedFetch(CG_PUBLIC_BASE + path);
  }
  function fetchCg(path) {
    if (cgProxyAbsent) return fetchCgPublic(path);
    return throttledFetch(CG_PROXY_BASE + path).then(function (res) {
      if (res.status === 404) { cgProxyAbsent = true; return fetchCgPublic(path); }
      if (!res.ok) throw new Error("CoinGecko proxy returned HTTP " + res.status);
      return res.json();
    }).catch(function (err) {
      if (err && err.message && err.message.indexOf("CoinGecko proxy returned") === 0) throw err;
      cgProxyAbsent = true; // network failure reaching the proxy: no proxy here
      return fetchCgPublic(path);
    });
  }

  // SOL price + 24h change from the CoinGecko public API v3 (keyless,
  // GET /simple/price). Refreshes ~once a minute; the 30 s cache means
  // each tick fetches fresh. No clean GeckoTerminal endpoint exists for
  // total Solana DEX 24h volume, so that stat is omitted rather than
  // invented. On any failure the strip shows "—" — never a fake number.
  function loadMarketStrip() {
    if (stripLoaded) return;
    stripLoaded = true;
    refreshMarketStrip();
    setInterval(refreshMarketStrip, STRIP_REFRESH_MS);
  }

  function refreshMarketStrip() {
    var priceEl = $("strip-sol-price"), changeEl = $("strip-sol-change"), srcEl = $("strip-status");
    fetchCg("/simple/price?ids=solana&vs_currencies=usd&include_24hr_change=true").then(function (json) {
      var s = json && json.solana;
      if (s && s.usd != null) {
        priceEl.textContent = fmtPrice(parseFloat(s.usd));
        if (srcEl) srcEl.textContent = "CoinGecko · live";
      } else {
        priceEl.textContent = "—";
      }
      if (s && s.usd_24h_change != null) {
        var v = parseFloat(s.usd_24h_change);
        changeEl.textContent = (v > 0 ? "+" : "") + v.toFixed(2) + "%";
        changeEl.classList.toggle("up", v >= 0);
        changeEl.classList.toggle("down", v < 0);
      } else {
        changeEl.textContent = "—";
      }
    }).catch(function () {
      priceEl.textContent = "—";
      changeEl.textContent = "—";
      if (srcEl) srcEl.textContent = "CoinGecko · unavailable";
    });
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
      // Carry the fee label/note/rate onto the ranked rows for display.
      ranked.forEach(function (r) {
        for (var i = 0; i < venues.length; i++) {
          if (venues[i].attrs.address === r.address) { r.feeLabel = venues[i]._feeLabel; r.feeNote = venues[i]._feeNote; r.feeRate = venues[i].feeRate; break; }
        }
      });
    } else {
      unranked = pools.map(function (p) { return { dex: poolDexId(p) || "—", address: poolAddress(p), name: (p.attributes || {}).name, reason: "UNKNOWN_DEPTH" }; });
    }

    lastVenueData = { ranked: ranked, unranked: unranked, size: size, dir: dir, note: extraNote || "" };
    buildVenueRows();
    $("venue-note").textContent = "Ranked at " + fmtUsd(size) + " (" + dir + "). Best = lowest effective price after slippage + venue fee." +
      (extraNote ? " " + extraNote : "");
  }

  // Rebuilds venue rows from lastVenueData, applying the active sort.
  // Default order is the rankVenues order (best first); sorting by a
  // column re-orders the ranked rows, unranked rows always stay last.
  function buildVenueRows() {
    if (!lastVenueData) return;
    var tbody = $("venue-rows");
    tbody.innerHTML = "";
    var ranked = lastVenueData.ranked.slice();
    var bestAddr = ranked.length ? ranked[0].address : null;
    if (venueSort.key) {
      var k = venueSort.key, d = venueSort.dir;
      var val = function (r) {
        if (k === "price") return r.effectiveUsd;
        if (k === "depth") return r.reserveUsd;
        if (k === "volume") return r.h24VolumeUsd;
        if (k === "fee") return r.feeRate;
        return null;
      };
      ranked.sort(function (a, b) {
        var va = val(a), vb = val(b);
        if (va == null && vb == null) return 0;
        if (va == null) return 1;
        if (vb == null) return -1;
        return (va - vb) * d;
      });
    }
    ranked.forEach(function (r) {
      var tr = document.createElement("tr");
      var isBest = r.address === bestAddr;
      if (isBest) tr.classList.add("best-row");
      var tdVenue = document.createElement("td");
      tdVenue.innerHTML = esc(r.dex) + (isBest ? ' <span class="best-tag">BEST</span>' : "");
      var tdEff = document.createElement("td");
      tdEff.innerHTML = fmtPrice(r.effectiveUsd) + " USD" +
        (r.flags && r.flags.length ? '<br><span class="est">' + esc(r.flags.join(" · ")) + "</span>" : "");
      var tdDepth = document.createElement("td");
      tdDepth.textContent = r.reserveUsd != null ? fmtUsdShort(r.reserveUsd) + " USD" : "—";
      var tdVol = document.createElement("td");
      tdVol.textContent = (r.h24VolumeUsd != null && Number.isFinite(r.h24VolumeUsd)) ? fmtUsdShort(r.h24VolumeUsd) + " USD" : "—";
      var tdFee = document.createElement("td");
      tdFee.textContent = r.feeLabel || (r.feeRate != null ? (r.feeRate * 100).toFixed(2) + "%" : "—");
      var tdPool = document.createElement("td");
      tdPool.textContent = r.name || r.address;
      tr.appendChild(tdVenue); tr.appendChild(tdEff); tr.appendChild(tdDepth); tr.appendChild(tdVol); tr.appendChild(tdFee); tr.appendChild(tdPool);
      tbody.appendChild(tr);
    });
    lastVenueData.unranked.forEach(function (u) {
      var tr = document.createElement("tr");
      var tdVenue = document.createElement("td"); tdVenue.textContent = u.dex;
      var tdEff = document.createElement("td");
      tdEff.innerHTML = '<span class="badge-unverified">depth unknown</span>';
      var tdDepth = document.createElement("td"); tdDepth.textContent = "—";
      var tdVol = document.createElement("td"); tdVol.textContent = "—";
      var tdFee = document.createElement("td"); tdFee.textContent = "—";
      var tdPool = document.createElement("td");
      tdPool.textContent = (u.name || u.address) + " — trade at your own risk";
      tr.appendChild(tdVenue); tr.appendChild(tdEff); tr.appendChild(tdDepth); tr.appendChild(tdVol); tr.appendChild(tdFee); tr.appendChild(tdPool);
      tbody.appendChild(tr);
    });
    // Sort indicators on the headers.
    document.querySelectorAll("#venue-table th[data-sort]").forEach(function (th) {
      var on = th.getAttribute("data-sort") === venueSort.key;
      th.setAttribute("aria-sort", on ? (venueSort.dir === 1 ? "ascending" : "descending") : "none");
      th.classList.toggle("sorted", on);
    });
  }

  // Rich pool rows: pair + venue badge, price, % change, volume,
  // liquidity, market cap — one row per pool, one action (select).
  // Window tabs (5m/1h/24h) re-render the same pools from the data
  // already fetched; no extra request.
  function windowStats(a) {
    var chg = a.price_change_percentage || {};
    var vol = a.volume_usd || {};
    if (searchWindow === "m5") return { change: chg.m5, volume: vol.m5 };
    if (searchWindow === "h1") return { change: chg.h1, volume: vol.h1 };
    return { change: chg.h24, volume: vol.h24 };
  }

  /* ---------- search dropdown (Select2-style) ---------- */
  // #search-results is an absolutely-positioned panel under the search
  // row: open/close only toggles a class, so the page never reflows.
  // Loading, empty and error states render as <li> items inside the
  // same list. Rows are <li data-pool-index> with class "highlighted"
  // on the active row; selection drives the existing renderPool path.
  function openSearchDropdown() {
    $("search-results").classList.add("open");
    $("token-search").setAttribute("aria-expanded", "true");
  }
  function closeSearchDropdown() {
    var ul = $("search-results");
    ul.classList.remove("open");
    $("token-search").setAttribute("aria-expanded", "false");
    ul.querySelectorAll("li.highlighted").forEach(function (li) {
      li.classList.remove("highlighted");
      li.setAttribute("aria-selected", "false");
    });
    highlightedIndex = -1;
  }
  function isSearchDropdownOpen() {
    return $("search-results").classList.contains("open");
  }
  function searchRowItems() {
    return Array.prototype.slice.call(
      $("search-results").querySelectorAll("li[data-pool-index]"));
  }
  function setHighlight(i) {
    var items = searchRowItems();
    items.forEach(function (li, idx) {
      var on = idx === i;
      li.classList.toggle("highlighted", on);
      li.setAttribute("aria-selected", on ? "true" : "false");
    });
    highlightedIndex = i;
    var li = items[i];
    // Keeps the highlighted row visible inside the panel's own scroll.
    if (li && typeof li.scrollIntoView === "function") li.scrollIntoView({ block: "nearest" });
  }
  function moveHighlight(dir) {
    var items = searchRowItems();
    if (!items.length) return;
    var next;
    if (highlightedIndex < 0) next = dir > 0 ? 0 : items.length - 1;
    else next = highlightedIndex + dir;
    if (next < 0) next = items.length - 1;
    if (next >= items.length) next = 0;
    setHighlight(next);
  }
  // One-line state rows inside the dropdown (loading / empty / error).
  function renderSearchState(kind) {
    var ul = $("search-results");
    ul.innerHTML = "";
    highlightedIndex = -1;
    lastRenderedPools = [];
    var li = document.createElement("li");
    li.className = "search-state" + (kind === "error" ? " error" : "");
    li.textContent = kind === "loading" ? "Searching…"
      : kind === "error" ? "Search unavailable — retry."
      : "No Solana pools found.";
    ul.appendChild(li);
  }
  // Compact selected state: pair + venue + price, with a Change action
  // that reopens the dropdown with the last results.
  function renderSelectedPool(pool) {
    var a = pool.attributes || {};
    var el = $("selected-pool");
    el.innerHTML =
      '<span class="selected-pair">' + esc(a.name || poolAddress(pool)) + '</span>' +
      '<span class="result-venue">' + esc(poolDexId(pool) || "") + '</span>' +
      '<span class="selected-price">' +
        esc(a.base_token_price_usd != null ? fmtPrice(a.base_token_price_usd) : "—") + '</span>' +
      '<button type="button">Change</button>';
    el.hidden = false;
    el.querySelector("button").addEventListener("click", function () {
      var input = $("token-search");
      input.focus();
      if (currentSearchPools.length) {
        renderSearchResults(currentSearchPools);
        openSearchDropdown();
      }
    });
  }
  // Shared selection path for click and keyboard: pool -> renderPool +
  // chart + venues, exactly as the old row click did.
  function selectSearchPool(pool) {
    var a = pool.attributes || {};
    $("pool-address").value = poolAddress(pool);
    renderPool(pool);
    loadVenueTableForPool(pool, currentTradeSize(), $("direction").value);
    setStatus($("calc-status"), "Pool selected: " + (a.name || poolAddress(pool)) + ".");
    renderSelectedPool(pool);
    closeSearchDropdown();
  }

  function renderSearchResults(pools) {
    var ul = $("search-results");
    ul.innerHTML = "";
    highlightedIndex = -1;
    lastRenderedPools = pools || [];
    pools.forEach(function (pool, idx) {
      var a = pool.attributes || {};
      var w = windowStats(a);
      var li = document.createElement("li");
      li.setAttribute("data-pool-index", String(idx));
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", "false");
      var btn = document.createElement("button");
      btn.type = "button";
      var chgTxt = w.change != null ? ((parseFloat(w.change) > 0 ? "+" : "") + fmtPct(w.change)) : "—";
      var chgCls = w.change != null ? (parseFloat(w.change) >= 0 ? "chg-up" : "chg-down") : "";
      btn.innerHTML =
        '<span class="result-top"><span class="result-name">' + esc(a.name || poolAddress(pool)) + '</span>' +
        '<span class="result-venue">' + esc(poolDexId(pool) || "") + '</span></span>' +
        '<span class="result-grid">' +
        '<span class="result-cell"><span class="result-k">Price</span><span class="result-v">' + esc(a.base_token_price_usd != null ? fmtPrice(a.base_token_price_usd) : "—") + '</span></span>' +
        '<span class="result-cell"><span class="result-k">' + esc(searchWindow) + '</span><span class="result-v ' + chgCls + '">' + esc(chgTxt) + '</span></span>' +
        '<span class="result-cell"><span class="result-k">Volume</span><span class="result-v">' + esc(w.volume != null ? fmtUsdShort(w.volume) : "—") + '</span></span>' +
        '<span class="result-cell"><span class="result-k">Liquidity</span><span class="result-v">' + esc(a.reserve_in_usd != null ? fmtUsdShort(a.reserve_in_usd) : "—") + '</span></span>' +
        '<span class="result-cell"><span class="result-k">Mcap</span><span class="result-v">' + esc(a.market_cap_usd != null ? fmtUsdShort(a.market_cap_usd) : (a.fdv_usd != null ? fmtUsdShort(a.fdv_usd) : "—")) + '</span></span>' +
        '</span>';
      btn.addEventListener("click", function () { selectSearchPool(pool); });
      btn.addEventListener("mouseenter", function () { setHighlight(idx); });
      li.appendChild(btn);
      ul.appendChild(li);
    });
    if (!pools.length) renderSearchState("empty");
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
        "May apply — +1% in the creation block, non-creator wallets only. Not in the total.");
    } else {
      setWarning("warn-block0", "clear", "Does not apply — not a Pump.fun pool.");
    }

    // Raydium fee-vault migration: a warning, not a cost. Legacy addresses
    // rejected 21 Dec 2026 13:00 UTC; SDK >= 0.2.88-alpha required.
    if (dex === "raydium" && name.indexOf("launchlab") !== -1) {
      setWarning("warn-raydium", "applies",
        "Applies — legacy fee-vaults rejected from 21 Dec 2026 13:00 UTC. Fees unchanged.");
    } else if (dex === "raydium") {
      setWarning("warn-raydium", "clear", "Not a LaunchLab pool.");
    } else {
      setWarning("warn-raydium", "clear", "Does not apply — not a Raydium pool.");
    }

    // Sandwich: heuristic score from the slippage module (pool data only).
    if (typeof window.sandwichRisk === "function") {
      var s = window.sandwichRisk(a);
      var state = s.band === "LOW" ? "clear" : (s.band === "ELEVATED" ? "unknown" : "applies");
      setWarning("warn-sandwich", state,
        s.score + "/100 — " + s.band +
        (s.signals.length ? " (" + s.signals.join("; ") + ")." : ".") +
        " Low does NOT mean safe.");
    } else {
      setWarning("warn-sandwich", "unknown",
        "Not assessed." +
        (a.reserve_in_usd != null ? " Depth: " + fmtUsdShort(a.reserve_in_usd) + " USD." : ""));
    }

    // Failure-rate context: informational, no per-pool figure in this build.
    setWarning("warn-failure", "unknown",
      "Context only — failed swaps still cost the priority fee.");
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
    if (!currentPool) { setStatus($("calc-status"), "Select a pool first.", true); return; }
    if (!(size > 0)) { setStatus($("calc-status"), "Enter a size over $0.", true); return; }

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
        ? "Live GeckoTerminal data. Conditional fees shown, not in the total."
        : "Unknown rows — " + (slippage.note || "slippage could not be estimated") + ". No total shown.");
  }

  /* ---------- fee reference table (Fees view) ---------- */

  // Grouped table: venue | fee | value | applies | source | status.
  // Renders into <tbody id="methodology-fees"> — same ID as before,
  // same FEES data, table instead of a prose list.
  function renderMethodologyFees() {
    var tb = $("methodology-fees");
    tb.innerHTML = "";
    if (!window.FEES) { tb.innerHTML = "<tr><td colspan='6'>Fee config (fees.js) failed to load.</td></tr>"; return; }
    var net = window.FEES.network || {};
    addFeeGroup(tb, "Network", Object.keys(net).map(function (k) { return net[k]; }));
    if (window.FEES.jupiter) addFeeGroup(tb, "Jupiter", window.FEES.jupiter.fees || []);
    Object.keys(window.FEES.venues || {}).forEach(function (vk) {
      var v = window.FEES.venues[vk];
      addFeeGroup(tb, v.name, v.fees || []);
    });
    function addFeeGroup(tbEl, group, fees) {
      if (!fees.length) return;
      var gr = document.createElement("tr");
      gr.className = "fee-group";
      var gtd = document.createElement("td");
      gtd.colSpan = 6;
      gtd.textContent = group;
      gr.appendChild(gtd);
      tbEl.appendChild(gr);
      fees.forEach(function (fee) { addFeeRow(tbEl, group, fee); });
    }
    function addFeeRow(tbEl, group, fee) {
      var tr = document.createElement("tr");
      var display = (typeof window.feeDisplayText === "function") ? window.feeDisplayText(fee) : String(fee.value);
      var verified = fee.status === "VERIFIED";
      var tdGroup = document.createElement("td"); tdGroup.textContent = group;
      var tdLabel = document.createElement("td"); tdLabel.textContent = fee.label;
      var tdValue = document.createElement("td"); tdValue.textContent = display;
      var tdApplies = document.createElement("td"); tdApplies.textContent = fee.applies || "";
      var tdSource = document.createElement("td");
      tdSource.innerHTML = fee.url
        ? '<a href="' + esc(fee.url) + '" target="_blank" rel="noopener">' + esc(fee.source) + "</a>"
        : esc(fee.source);
      var tdStatus = document.createElement("td");
      tdStatus.innerHTML = verified ? "<span class='badge-ok'>verified</span>"
        : "<span class='badge-unverified'>" + esc((fee.status || "unverified").toLowerCase()) + "</span>";
      if (fee.note) tdApplies.textContent += " " + fee.note;
      tr.appendChild(tdGroup); tr.appendChild(tdLabel); tr.appendChild(tdValue);
      tr.appendChild(tdApplies); tr.appendChild(tdSource); tr.appendChild(tdStatus);
      tbEl.appendChild(tr);
    }
  }

  /* ---------- receipt ---------- */

  function onReceiptSubmit(e) {
    e.preventDefault();
    var sig = $("tx-signature").value.trim();
    if (!sig) { setStatus($("receipt-status"), "Paste a signature first.", true); return; }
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
          "Limits: no on-chain quote (paste expected out for vs-quoted). Sandwich check is heuristic — Jito/private flow is invisible. " +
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
    if (!q) { setStatus($("calc-status"), "Type a token to search.", true); return; }
    setStatus($("calc-status"), "Searching GeckoTerminal…");
    renderSearchState("loading");
    openSearchDropdown();
    searchPools(q).then(function (pools) {
      currentSearchPools = pools;
      renderSearchResults(pools);
      openSearchDropdown();
      // Venue comparison is per selected pool (same token pair), not per
      // search: a symbol search returns impostor tokens. It renders when
      // a pool is picked.
      setStatus($("calc-status"), pools.length ? pools.length + " pools — pick one." : "No pools found.", !pools.length);
    }).catch(function (err) {
      renderSearchState("error");
      openSearchDropdown();
      setStatus($("calc-status"), "Search unavailable: " + err.message + " — data unavailable, please retry.", true);
    });
  });

  // Keyboard nav: ArrowUp/Down move the highlight (opening the dropdown
  // with the last results if closed), Enter selects the highlighted row
  // or searches, Escape closes.
  $("token-search").addEventListener("keydown", function (e) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!isSearchDropdownOpen()) {
        if (!currentSearchPools.length) return;
        renderSearchResults(currentSearchPools);
        openSearchDropdown();
      }
      moveHighlight(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (isSearchDropdownOpen() && highlightedIndex >= 0 && lastRenderedPools[highlightedIndex]) {
        selectSearchPool(lastRenderedPools[highlightedIndex]);
      } else {
        $("search-btn").click();
      }
    } else if (e.key === "Escape") {
      if (isSearchDropdownOpen()) { e.preventDefault(); closeSearchDropdown(); }
    }
  });

  // Clicking / focusing the input reopens the dropdown with the last
  // results; typing a new query closes it (stale results, search again).
  // Click is needed as well as focus: an already-focused input fires no
  // focus event when clicked again (e.g. right after a selection).
  $("token-search").addEventListener("focus", function () {
    if (currentSearchPools.length) {
      renderSearchResults(currentSearchPools);
      openSearchDropdown();
    }
  });
  $("token-search").addEventListener("click", function () {
    if (currentSearchPools.length) {
      renderSearchResults(currentSearchPools);
      openSearchDropdown();
    }
  });
  $("token-search").addEventListener("input", function () {
    closeSearchDropdown();
  });

  // Outside click/tap and Escape close the dropdown.
  document.addEventListener("click", function (e) {
    if (!e.target || !e.target.closest) return;
    if (!e.target.closest(".search-wrap") && !e.target.closest("#selected-pool")) {
      closeSearchDropdown();
    }
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") closeSearchDropdown();
  });

  $("pool-address").addEventListener("change", function () {
    var addr = $("pool-address").value.trim();
    if (!addr) return;
    setStatus($("calc-status"), "Loading pool…");
    fetchPool(addr).then(function (pool) {
      if (!pool) { setStatus($("calc-status"), "Pool not found for that address.", true); return; }
      currentSearchPools = [pool];
      renderPool(pool);
      renderSelectedPool(pool);
      loadVenueTableForPool(pool, currentTradeSize(), $("direction").value);
      setStatus($("calc-status"), "Pool loaded: " + ((pool.attributes || {}).name || addr) + ".");
    }).catch(function (err) {
      setStatus($("calc-status"), "Pool data unavailable: " + err.message + " — please retry.", true);
    });
  });

  $("calc-form").addEventListener("submit", function (e) { e.preventDefault(); calculate(); });
  $("receipt-form").addEventListener("submit", onReceiptSubmit);

  // Size presets: one click fills the trade size.
  document.querySelectorAll(".size-presets [data-size]").forEach(function (b) {
    b.addEventListener("click", function () { $("trade-size").value = b.getAttribute("data-size"); });
  });

  // Search window tabs (5m/1h/24h): re-render the last search, no refetch.
  document.querySelectorAll("[data-window]").forEach(function (b) {
    b.addEventListener("click", function () {
      searchWindow = b.getAttribute("data-window");
      document.querySelectorAll("[data-window]").forEach(function (x) {
        var on = x === b;
        x.classList.toggle("active", on);
        x.setAttribute("aria-pressed", on ? "true" : "false");
      });
      renderSearchResults(currentSearchPools);
    });
  });

  // Venue table sorting: click a sortable header to sort, click again
  // to reverse, third click clears back to ranked order.
  document.querySelectorAll("#venue-table th[data-sort]").forEach(function (th) {
    var sort = function () {
      var key = th.getAttribute("data-sort");
      if (venueSort.key === key) {
        if (venueSort.dir === 1) venueSort.dir = -1;
        else { venueSort.key = null; venueSort.dir = 1; }
      } else { venueSort.key = key; venueSort.dir = 1; }
      buildVenueRows();
    };
    th.addEventListener("click", sort);
    th.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); sort(); } });
  });

  // Venues view: re-rank the selected pool at the view's size/direction.
  var venueCompareBtn = $("venue-compare");
  if (venueCompareBtn) {
    venueCompareBtn.addEventListener("click", function () {
      if (!currentPool) { $("venue-note").textContent = "No pool selected."; return; }
      var s = parseFloat($("venue-size").value);
      loadVenueTableForPool(currentPool, (s > 0) ? s : 100, $("venue-direction").value);
    });
  }

  // Router hook: the Venues view needs the selected pool.
  window.getCurrentPool = function () { return currentPool; };

  renderMethodologyFees();
  loadMarketStrip();
})();
