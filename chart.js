/* Slipscan — price chart (plain canvas, no library, no CDN).
 *
 * Data: GeckoTerminal OHLCV, same free keyless API as the rest of the app:
 *   GET /networks/solana/pools/{address}/ohlcv/minute?aggregate=N&limit=M
 *   GET /networks/solana/pools/{address}/ohlcv/hour?aggregate=1&limit=24
 * Candles are [timestamp, open, high, low, close, volume].
 * Own 1 req/s throttle + 60 s cache. On error/429 the chart shows
 * "Chart unavailable" — candles are never invented.
 */

(function () {
  "use strict";

  var API_BASE = "https://api.geckoterminal.com/api/v2";
  var MIN_INTERVAL_MS = 1000;
  var CACHE_TTL_MS = 60000;

  var cache = new Map();
  var lastCallAt = 0;
  var queue = Promise.resolve();
  var currentAddress = null;
  var currentTf = "1h";
  var candles = null; // last drawn candles, for resize redraws
  var lastError = null;

  var TF = {
    "1h":  { path: "minute", aggregate: 1, limit: 60, label: "1H · 1-min candles" },
    "4h":  { path: "minute", aggregate: 5, limit: 48, label: "4H · 5-min candles" },
    "24h": { path: "hour",   aggregate: 1, limit: 24, label: "24H · 1-h candles" }
  };

  function $(id) { return document.getElementById(id); }

  // The leading .catch() keeps one failed fetch from poisoning the
  // queue: without it a rejected queue makes every later fetch reject
  // without ever running.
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

  function fetchOhlcv(address, tf) {
    var cfg = TF[tf] || TF["1h"];
    var url = API_BASE + "/networks/solana/pools/" + encodeURIComponent(address) +
      "/ohlcv/" + cfg.path + "?aggregate=" + cfg.aggregate + "&limit=" + cfg.limit;
    var hit = cache.get(url);
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return Promise.resolve(hit.data);
    return throttledFetch(url).then(function (res) {
      if (!res.ok) throw new Error("GeckoTerminal returned HTTP " + res.status);
      return res.json();
    }).then(function (json) {
      var list = (json.data && json.data.attributes && json.data.attributes.ohlcv_list) || [];
      // GeckoTerminal returns newest-first; chart left-to-right oldest→newest.
      list = list.slice().reverse();
      cache.set(url, { ts: Date.now(), data: list });
      return list;
    });
  }

  function fmtPrice(n) {
    if (n == null || !Number.isFinite(n)) return "—";
    var abs = Math.abs(n);
    if (abs >= 1000) return "$" + n.toLocaleString("en-US", { maximumFractionDigits: 2 });
    if (abs >= 1) return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (abs >= 0.01) return "$" + n.toFixed(4);
    return "$" + n.toPrecision(4);
  }

  function draw(list) {
    var canvas = $("price-chart");
    if (!canvas) return;
    var ctx = canvas.getContext("2d");
    var dpr = window.devicePixelRatio || 1;
    var w = canvas.clientWidth || canvas.width;
    var h = 260;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.height = h + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    var padL = 8, padR = 64, padT = 10, padB = 20;
    var cw = w - padL - padR, ch = h - padT - padB;
    if (!list || !list.length) {
      ctx.fillStyle = "#7b82a6";
      ctx.font = "14px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Chart unavailable", w / 2, h / 2);
      return;
    }
    var lo = Infinity, hi = -Infinity;
    list.forEach(function (c) { if (c[3] < lo) lo = c[3]; if (c[2] > hi) hi = c[2]; });
    if (!(hi > lo)) { hi = lo * 1.001 + 1e-12; }
    var pad = (hi - lo) * 0.06; lo -= pad; hi += pad;
    function y(p) { return padT + (hi - p) / (hi - lo) * ch; }
    function x(i) { return padL + (i + 0.5) / list.length * cw; }

    // Gridlines + price labels (4 ticks).
    ctx.strokeStyle = "rgba(255,255,255,0.07)";
    ctx.fillStyle = "#7b82a6";
    ctx.font = "11px ui-monospace, monospace";
    ctx.textAlign = "left";
    for (var g = 0; g <= 4; g++) {
      var p = lo + (hi - lo) * g / 4;
      var gy = y(p);
      ctx.beginPath(); ctx.moveTo(padL, gy); ctx.lineTo(padL + cw, gy); ctx.stroke();
      ctx.fillText(fmtPrice(p), padL + cw + 6, gy + 4);
    }
    // Time labels: first / middle / last.
    ctx.textAlign = "center";
    [0, Math.floor(list.length / 2), list.length - 1].forEach(function (i) {
      var d = new Date(list[i][0] * 1000);
      ctx.fillText(d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }), x(i), h - 5);
    });

    // Candles.
    var bw = Math.max(1, Math.min(10, cw / list.length * 0.7));
    list.forEach(function (c, i) {
      var up = c[4] >= c[1];
      ctx.strokeStyle = up ? "#14f195" : "#ff5c6c";
      ctx.fillStyle = up ? "#14f195" : "#ff5c6c";
      var cx = x(i);
      ctx.beginPath(); ctx.moveTo(cx, y(c[2])); ctx.lineTo(cx, y(c[3])); ctx.stroke();
      var top = y(Math.max(c[1], c[4])), bot = y(Math.min(c[1], c[4]));
      ctx.fillRect(cx - bw / 2, top, bw, Math.max(1, bot - top));
    });

    // Current-price line (last close).
    var last = list[list.length - 1][4];
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = "rgba(20,241,149,0.7)";
    ctx.beginPath(); ctx.moveTo(padL, y(last)); ctx.lineTo(padL + cw, y(last)); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = "#14f195";
    ctx.textAlign = "left";
    ctx.fillText(fmtPrice(last), padL + cw + 6, y(last) + 4);
  }

  function setStatus(msg, isError) {
    var el = $("chart-status");
    if (el) { el.textContent = msg || ""; el.classList.toggle("error", !!isError); }
  }

  function load(address, tf) {
    if (address) currentAddress = address;
    if (tf) currentTf = tf;
    if (!currentAddress) { setStatus("Select a pool to chart it."); draw(null); return; }
    var cfg = TF[currentTf] || TF["1h"];
    setStatus("Loading chart…");
    fetchOhlcv(currentAddress, currentTf).then(function (list) {
      // Pool changed or timeframe changed while fetching: ignore stale data.
      if (list && list.length) {
        candles = list;
        lastError = null;
        draw(list);
        setStatus("");
        var meta = $("chart-meta");
        if (meta) meta.textContent = cfg.label + " · GeckoTerminal · last: " + fmtPrice(list[list.length - 1][4]);
      } else {
        candles = null;
        draw(null);
        setStatus("Chart unavailable — no candles returned.", true);
      }
    }).catch(function (err) {
      candles = null;
      lastError = err;
      draw(null);
      setStatus("Chart unavailable — " + err.message + ". No candles shown.", true);
    });
  }

  function setTimeframe(tf) {
    if (!TF[tf]) return;
    currentTf = tf;
    document.querySelectorAll("[data-tf]").forEach(function (b) {
      var on = b.getAttribute("data-tf") === tf;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    load(null, tf);
  }

  // Redraw on resize (debounced) from the last candles.
  var resizeTimer = null;
  window.addEventListener("resize", function () {
    if (!candles) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () { draw(candles); }, 150);
  });

  document.addEventListener("DOMContentLoaded", function () {
    document.querySelectorAll("[data-tf]").forEach(function (b) {
      b.addEventListener("click", function () { setTimeframe(b.getAttribute("data-tf")); });
    });
  });

  window.renderPoolChart = function (address, tf) { load(address, tf); };
  window.setChartTimeframe = setTimeframe;
})();
