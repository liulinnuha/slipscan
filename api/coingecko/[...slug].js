// Slipscan — CoinGecko pro API proxy (Vercel serverless function).
//
// The browser client calls GET /api/coingecko/<upstream-path>?<query>.
// This function forwards it to the CoinGecko pro API and returns the
// upstream response unchanged. The Analyst key lives only in the
// COINGECKO_API_KEY environment variable, server-side; it never appears
// in the client, the repo, or any response.
//
// If the key is not set (or the upstream call fails), the function
// answers 503/502 and the client falls back to the public keyless
// CoinGecko API v3 for the rest of the session. Nothing is faked.
//
// Deploy: push this repo to Vercel and set COINGECKO_API_KEY in the
// project dashboard (Settings > Environment Variables). No other setup.

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.status(405).json({ error: "method not allowed" });
    return;
  }

  var key = process.env.COINGECKO_API_KEY;
  if (!key) {
    res.status(503).json({ error: "coingecko proxy not configured" });
    return;
  }

  var slug = req.query.slug;
  var parts = Array.isArray(slug) ? slug : slug ? [slug] : [];
  if (!parts.length || parts.some(function (p) { return p === ".." || p === "." || p.indexOf("/") !== -1; })) {
    res.status(400).json({ error: "bad upstream path" });
    return;
  }

  var upstream = "https://pro-api.coingecko.com/api/v3/" + parts.join("/");
  var query = req.url.split("?")[1];
  if (query) upstream += "?" + query;

  try {
    var upstreamRes = await fetch(upstream, {
      headers: { "x-cg-pro-api-key": key, accept: "application/json" },
    });
    var body = await upstreamRes.text();
    res.status(upstreamRes.status);
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.send(body);
  } catch (err) {
    res.status(502).json({ error: "upstream unreachable" });
  }
}
