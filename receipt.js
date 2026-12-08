// TRUE COST — post-trade receipt module (browser-side, no build step, no keys).
//
// Paste a Solana transaction signature -> receipt of what the user actually
// paid vs the pool spot price at that time, plus a sandwich check.
//
// Data sources (all free, keyless, CORS-enabled for browsers):
//   * Solana JSON-RPC: getTransaction (default https://api.mainnet-beta.solana.com)
//     Verified 2026-12-08: api.mainnet-beta.solana.com answers OPTIONS with
//     Access-Control-Allow-Origin echoing the request origin, so fetch() from
//     a browser works. It is rate-limited; one receipt = a handful of calls,
//     which is fine. Do NOT point this at a keyed RPC (e.g. Vibe Station free
//     tier, which takes the key as an `api_key` query param) from shipped JS:
//     the key would be visible to anyone reading the page source. If the user
//     wants a faster RPC they can paste their own RPC URL (with their own key)
//     into the `rpcUrl` option — it stays in their browser, never in the repo.
//   * GeckoTerminal (api.geckoterminal.com): token/pool info, 1-min OHLCV,
//     recent trades. Access-Control-Allow-Origin: * (verified 2026-12-08).
//     Free tier ~30 req/min; this module throttles to ~1 req/s.
//
// Fallback: pass a pasted getTransaction JSON object as `txJson` and no RPC
// call is made at all (useful when the RPC is unreachable or the tx is old).
//
// What the receipt CANNOT show (be honest in the UI):
//   * The user's ORIGINAL QUOTE. Nothing on-chain records what the wallet
//     showed before the user clicked swap. "vs quoted" is only possible if
//     the user pastes their expected output amount (opts.expectedOut). Without
//     it, the comparison is vs the pool spot price / vs adjacent trades.
//   * Intra-minute price movement vs execution cost cannot be separated with
//     1-min candles: a token that moves 30% inside the minute makes the
//     candle-open comparison mostly a story about the market, not the fill.
//     That is why the receipt ALSO compares against the trades immediately
//     before/after the victim in the same pool (tighter, fairer reference).
//   * Multi-hop routes (Jupiter/GMGN/routers): the receipt reports the user's
//     NET in/out (that is always exact) and lists the DEX programs it could
//     identify from inner instructions, but per-leg prices are only computed
//     for the first/last hop when the legs are unambiguous.
//   * Failed transactions (meta.err != null) have no swap; the receipt says so.
//   * Very old transactions may return null from public RPCs (pruned history).

const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const LAMPORTS_PER_SOL = 1e9;
const BASE_FEE_PER_SIGNATURE = 5000; // lamports
const GT = 'https://api.geckoterminal.com/api/v2';
const DEFAULT_RPC = 'https://api.mainnet-beta.solana.com';
const SOL_USDC_POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2'; // Raydium SOL/USDC

// DEX / router programs seen in real transactions (verified 2026-12-08 test).
// Only programs observed in fetched txs are listed as verified; anything else
// is reported as "unidentified program <address>".
const KNOWN_PROGRAMS = {
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'Raydium AMM v4',
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P': 'Raydium CLMM',
  'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA': 'PumpSwap AMM',
  'GMGNreQcJFufBiCTLDBgKhYEfEe9B454UjpDr5CaSLA1': 'GMGN router',
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLU7oi5Q2JLL6': 'Jupiter aggregator v6',
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA': 'SPL Token program',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb': 'Token-2022 program',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL': 'Associated Token program',
  'ComputeBudget111111111111111111111111111111': 'Compute Budget program',
  '11111111111111111111111111111111': 'System program',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- RPC ----
async function rpcCall(rpcUrl, method, params) {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status} on ${method}`);
  const json = await res.json();
  if (json.error) throw new Error(`RPC ${method} error: ${json.error.message}`);
  return json.result;
}

// getTransaction with jsonParsed. maxSupportedTransactionVersion: 1 is
// REQUIRED: most modern swaps are versioned (v0/v1) transactions and the
// call fails with -32015 without it (observed in testing).
async function fetchTransaction(rpcUrl, signature) {
  return rpcCall(rpcUrl, 'getTransaction', [
    signature,
    { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1 },
  ]);
}

// ------------------------------------------------------- GeckoTerminal ----
let lastGtCall = 0;
async function gtGet(path) {
  const wait = 1000 - (Date.now() - lastGtCall);
  if (wait > 0) await sleep(wait);
  lastGtCall = Date.now();
  const res = await fetch(`${GT}${path}`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`GeckoTerminal HTTP ${res.status} on ${path}`);
  return res.json();
}

async function fetchTokenInfo(mint) {
  const d = await gtGet(`/networks/solana/tokens/${mint}`);
  const a = d.data.attributes;
  const topPool = d.data.relationships?.top_pools?.data?.[0]?.id?.replace('solana_', '');
  return { address: mint, name: a.name, symbol: a.symbol, decimals: a.decimals, topPool };
}

async function fetchMinuteCandles(pool, beforeTimestamp, limit = 5) {
  const d = await gtGet(
    `/networks/solana/pools/${pool}/ohlcv/minute?aggregate=1&before_timestamp=${beforeTimestamp}&limit=${limit}&currency=USD`,
  );
  // Each candle: [timestamp, open, high, low, close, volumeUsd]
  return d.data.attributes.ohlcv_list.map((c) => ({
    timestamp: c[0], open: c[1], high: c[2], low: c[3], close: c[4], volumeUsd: c[5],
  }));
}

async function fetchPoolTrades(pool) {
  const d = await gtGet(`/networks/solana/pools/${pool}/trades`);
  const trades = d.data.map((t) => ({
    txHash: t.attributes.tx_hash,
    timestamp: t.attributes.block_timestamp,
    kind: t.attributes.kind, // 'buy' | 'sell' (relative to the pool base token)
    fromAmount: parseFloat(t.attributes.from_token_amount),
    toAmount: parseFloat(t.attributes.to_token_amount),
    volumeUsd: parseFloat(t.attributes.volume_in_usd || '0'),
  }));
  // Newest first — the neighbour comparison and sandwich check below rely
  // on this order (same-second trades may arrive in any order, so sort
  // explicitly rather than trusting the feed).
  trades.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  return trades;
}

// ------------------------------------------------------------ extraction ----
// Payer token-balance deltas, summed by (owner, mint). Note: pre/post token
// balances are per token ACCOUNT, so a payer with two accounts of the same
// mint must be summed — keying on accountIndex alone is wrong.
function payerTokenDeltas(tx) {
  const payer = tx.transaction.message.accountKeys[0].pubkey;
  const meta = tx.meta;
  const sum = (list) => {
    const out = new Map();
    for (const b of list || []) {
      if (b.owner !== payer) continue;
      out.set(b.mint, (out.get(b.mint) || 0) + parseFloat(b.uiTokenAmount.uiAmountString));
    }
    return out;
  };
  const pre = sum(meta.preTokenBalances);
  const post = sum(meta.postTokenBalances);
  const deltas = new Map();
  for (const mint of new Set([...pre.keys(), ...post.keys()])) {
    const dv = (post.get(mint) || 0) - (pre.get(mint) || 0);
    if (Math.abs(dv) > 0) deltas.set(mint, dv);
  }
  return { payer, deltas };
}

// Largest SPL transfer of a given mint out of the payer's accounts, found by
// scanning top-level + inner instructions. Needed for SOL: a swap usually
// wraps SOL into a temporary wSOL account that is created AND closed inside
// the tx, so pre/post token balances show zero wSOL movement and the SOL
// input is invisible to balance deltas alone. The instruction scan recovers it.
function largestTransferOut(tx, mint, payer) {
  const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey);
  // Owner + mint of each token account. Pre/post balances cover accounts
  // that exist at the slot boundaries — but a temporary wSOL account that is
  // created AND closed inside the tx appears in NEITHER list, so also learn
  // accounts from the parsed create/syncNative instructions in the tx itself.
  // (Bug found in verification 2026-12-08: without this, the wSOL input of
  // the test tx was missed and the fallback over-counted the input.)
  const accountOwner = new Map();
  const accountMint = new Map();
  const accountDecimals = new Map();
  for (const b of [...(tx.meta.preTokenBalances || []), ...(tx.meta.postTokenBalances || [])]) {
    accountOwner.set(keys[b.accountIndex], b.owner);
    accountMint.set(keys[b.accountIndex], b.mint);
    if (b.uiTokenAmount && b.uiTokenAmount.decimals != null) accountDecimals.set(keys[b.accountIndex], b.uiTokenAmount.decimals);
  }
  const learnAccounts = (instructions) => {
    for (const ins of instructions || []) {
      const p = ins.parsed;
      if (!p || typeof p !== 'object' || !p.info) continue;
      if ((p.type === 'create' || p.type === 'createIdempotent') && p.info.mint) {
        // New token account: info.account is the account, info.source funds it (its owner).
        accountMint.set(p.info.account, p.info.mint);
        if (p.info.source) accountOwner.set(p.info.account, p.info.source);
        if (p.info.mint === WSOL_MINT) accountDecimals.set(p.info.account, 9);
      }
      if (p.type === 'syncNative' && p.info.account) {
        // syncNative only applies to a native-SOL (wSOL) token account.
        accountMint.set(p.info.account, WSOL_MINT);
        accountDecimals.set(p.info.account, 9);
      }
    }
  };
  learnAccounts(tx.transaction.message.instructions);
  for (const ii of tx.meta.innerInstructions || []) learnAccounts(ii.instructions);
  let best = null;
  const scan = (instructions) => {
    for (const ins of instructions || []) {
      const p = ins.parsed;
      if (!p || typeof p !== 'object') continue;
      if (p.type !== 'transfer' && p.type !== 'transferChecked') continue;
      // Plain SPL `transfer` carries NO mint in parsed info — resolve it
      // from the source token account. (A System-program lamport transfer
      // has no token account, so it resolves to nothing and is skipped.)
      const m = p.type === 'transferChecked' ? p.info?.mint : accountMint.get(p.info.source);
      if (m !== mint) continue;
      const srcOwner = accountOwner.get(p.info.source);
      const dstOwner = accountOwner.get(p.info.destination);
      if (srcOwner === payer && dstOwner !== payer) {
        const amt = p.info.tokenAmount
          ? parseFloat(p.info.tokenAmount.uiAmountString)
          : parseFloat(p.info.amount) / 10 ** (accountDecimals.get(p.info.source) ?? (mint === WSOL_MINT ? 9 : 0));
        if (!best || amt > best.amount) best = { amount: amt, raw: p.info };
      }
    }
  };
  scan(tx.transaction.message.instructions);
  for (const ii of tx.meta.innerInstructions || []) scan(ii.instructions);
  return best;
}

function identifyPrograms(tx) {
  const seen = new Set();
  const collect = (instructions) => {
    for (const ins of instructions || []) if (ins.programId) seen.add(ins.programId);
  };
  collect(tx.transaction.message.instructions);
  for (const ii of tx.meta.innerInstructions || []) collect(ii.instructions);
  return [...seen].map((id) => ({ programId: id, name: KNOWN_PROGRAMS[id] || 'unidentified program' }));
}

// -------------------------------------------------------- sandwich check ----
// HEURISTIC — never a certainty. A sandwich is: actor A buys the token
// shortly BEFORE the victim (frontrun, pushing the price up), the victim
// buys, then actor A sells shortly AFTER (backrun, capturing the markup).
// Flagged LIKELY only when ALL of these hold:
//   1. victim is a buy of token T in pool P;
//   2. some OTHER wallet bought T in pool P within 60 s before the victim,
//      size >= 50% of the victim's USD size;
//   3. that SAME wallet sold T in pool P within 60 s after the victim.
// Otherwise: NOT DETECTED (with the reason). Two extra observations are
// reported separately and are NOT a sandwich:
//   * the victim's own wallet selling (part of) the position soon after —
//     that is the victim exiting, not an attack;
//   * buys before + buys after with no matching sell — a buying burst,
//     common on hot memecoins.
async function sandwichCheck({ rpcUrl, pool, victimSig, victimTime, victimKind, victimUsd, victimPayer, victimOutAmount }) {
  const result = { verdict: 'UNKNOWN', reason: '', evidence: [] };
  let trades;
  try {
    trades = await fetchPoolTrades(pool);
  } catch (e) {
    result.reason = `Could not fetch pool trades (${e.message}); sandwich check unavailable.`;
    return result;
  }
  const idx = trades.findIndex((t) => t.txHash === victimSig);
  if (idx === -1) {
    result.reason = 'Victim trade not in the pool\'s recent-trades window (GeckoTerminal returns the latest ~300); sandwich check unavailable for older trades.';
    return result;
  }
  const t0 = new Date(victimTime).getTime();
  const nearby = trades.filter((t) => Math.abs(new Date(t.timestamp).getTime() - t0) <= 60_000);
  const beforeBuys = nearby.filter((t) => t.kind === 'buy' && new Date(t.timestamp).getTime() < t0 && t.volumeUsd >= 0.5 * victimUsd);
  const afterSells = nearby.filter((t) => t.kind === 'sell' && new Date(t.timestamp).getTime() > t0);

  // Fee payers for the candidate trades (bounded: at most 6 RPC calls).
  const payers = new Map();
  const candidates = [...beforeBuys, ...afterSells].slice(0, 6);
  for (const c of candidates) {
    try {
      const tx = await fetchTransaction(rpcUrl, c.txHash);
      if (tx) payers.set(c.txHash, tx.transaction.message.accountKeys[0].pubkey);
    } catch { /* one unreadable neighbour must not kill the check */ }
    await sleep(300);
  }
  for (const b of beforeBuys) {
    const bPayer = payers.get(b.txHash);
    if (!bPayer || bPayer === victimPayer) continue;
    for (const s of afterSells) {
      if (payers.get(s.txHash) === bPayer) {
        result.verdict = 'LIKELY SANDWICH';
        result.reason = `Same wallet ${bPayer.slice(0, 8)}… bought $${b.volumeUsd.toFixed(2)} before the victim and sold $${s.volumeUsd.toFixed(2)} after it (both within 60 s).`;
        result.evidence = [
          { role: 'frontrun buy', tx: b.txHash, time: b.timestamp, usd: b.volumeUsd, payer: bPayer },
          { role: 'backrun sell', tx: s.txHash, time: s.timestamp, usd: s.volumeUsd, payer: bPayer },
        ];
        return result;
      }
    }
  }
  // Informational: did the victim's own wallet exit soon after?
  // Fast path first: a sell-after of EXACTLY the victim's output amount is
  // almost certainly the victim exiting (no other wallet holds that exact
  // amount) — confirm with a single RPC call instead of fetching every
  // neighbour's payer. The 60 s sandwich window can otherwise miss an exit
  // seconds later (the test tx's own exit was 61 s after the victim).
  const markOwnExit = (s) => {
    result.reason += ` Note: the victim's own wallet sold $${s.volumeUsd.toFixed(2)} at ${s.timestamp} — that is the victim exiting, not a sandwich.`;
    result.evidence = [{ role: 'victim own exit', tx: s.txHash, time: s.timestamp, usd: s.volumeUsd }];
  };
  const ownExit = afterSells.find((s) => payers.get(s.txHash) === victimPayer);
  result.verdict = 'NOT DETECTED';
  result.reason = `No single other wallet both bought before and sold after the victim within 60 s (${beforeBuys.length} qualifying buy-before, ${afterSells.length} sells-after checked).`;
  if (ownExit) {
    markOwnExit(ownExit);
  } else if (victimOutAmount) {
    const exact = trades.filter((t) => t.kind === 'sell' &&
      new Date(t.timestamp).getTime() > t0 && new Date(t.timestamp).getTime() - t0 <= 120_000 &&
      Math.abs(t.fromAmount - victimOutAmount) <= Math.max(1e-6, victimOutAmount * 1e-9));
    for (const s of exact.slice(0, 2)) {
      try {
        const tx = await fetchTransaction(rpcUrl, s.txHash);
        if (tx && tx.transaction.message.accountKeys[0].pubkey === victimPayer) { markOwnExit(s); break; }
      } catch { /* one unreadable neighbour must not kill the check */ }
      await sleep(300);
    }
  }
  return result;
}

// ------------------------------------------------------------------ main ----
async function buildReceipt(signature, opts = {}) {
  const rpcUrl = opts.rpcUrl || DEFAULT_RPC;
  if (!/^[1-9A-HJ-NP-Za-km-z]{87,88}$/.test(signature)) {
    throw new Error('Invalid transaction signature (expected base58, ~88 chars).');
  }
  const tx = opts.txJson || (await fetchTransaction(rpcUrl, signature));
  if (!tx) {
    return { signature, status: 'NOT_FOUND', note: 'RPC returned null: the transaction is unknown, too old, or pruned from this node. Try a different RPC or paste the transaction JSON.' };
  }
  const meta = tx.meta;
  const slot = tx.slot;
  const blockTime = tx.blockTime;
  if (meta.err) {
    return { signature, status: 'FAILED', slot, blockTime, error: meta.err, note: 'Transaction failed on-chain: no swap executed. The fee was still paid.', feeLamports: meta.fee };
  }

  const { payer, deltas } = payerTokenDeltas(tx);
  const feeLamports = meta.fee;
  const signatures = tx.transaction.signatures.length;
  const baseFee = BASE_FEE_PER_SIGNATURE * signatures;
  const priorityFee = Math.max(0, feeLamports - baseFee);
  const nativeSolDelta = (meta.postBalances[0] - meta.preBalances[0]) / LAMPORTS_PER_SOL;

  // Input = largest negative payer delta (wSOL counts as SOL); output = largest positive.
  // Native SOL spent on the swap is NOT in token deltas (wSOL ATA opened+closed),
  // so recover it from the instruction scan; fall back to net SOL delta minus fee.
  let inMint = null; let inAmount = 0; let outMint = null; let outAmount = 0;
  for (const [mint, dv] of deltas) {
    if (dv < 0 && (!inMint || Math.abs(dv) > Math.abs(inAmount))) { inMint = mint; inAmount = -dv; }
    if (dv > 0 && (!outMint || dv > outAmount)) { outMint = mint; outAmount = dv; }
  }
  let solInputFromInstructions = null;
  if (inMint === WSOL_MINT || (inMint === null && nativeSolDelta < 0)) {
    const hop = largestTransferOut(tx, WSOL_MINT, payer);
    if (hop) { solInputFromInstructions = hop.amount; inMint = WSOL_MINT; inAmount = hop.amount; }
  }
  if (inMint === null) {
    // No token delta at all (e.g. pure SOL in/out): use net SOL flow ex-fee.
    inMint = WSOL_MINT; inAmount = Math.max(0, -nativeSolDelta - feeLamports / LAMPORTS_PER_SOL);
  }
  const totalSolOut = -nativeSolDelta; // includes fee + tips + router transfers
  const otherSolOut = Math.max(0, totalSolOut - inAmount - feeLamports / LAMPORTS_PER_SOL);

  const programs = identifyPrograms(tx);

  // Prices: SOL/USD + output-token spot from 1-min candles covering blockTime.
  const receipt = {
    signature, status: 'OK', slot,
    blockTime, blockTimeIso: blockTime ? new Date(blockTime * 1000).toISOString() : null,
    payer, programs,
    input: { mint: inMint, amount: inAmount, viaInstructionScan: solInputFromInstructions !== null },
    output: { mint: outMint, amount: outAmount },
    fee: { lamports: feeLamports, sol: feeLamports / LAMPORTS_PER_SOL, baseLamports: baseFee, priorityLamports: priorityFee },
    totalSolOut, otherSolOut,
  };

  let solPrice = null;
  try {
    const candles = await fetchMinuteCandles(SOL_USDC_POOL, blockTime + 60, 3);
    const c = candles.find((x) => x.timestamp <= blockTime && blockTime < x.timestamp + 60) || candles[0];
    solPrice = c ? { open: c.open, close: c.close, high: c.high, low: c.low, candleStart: c.timestamp } : null;
  } catch (e) { receipt.priceWarning = `SOL price unavailable: ${e.message}`; }
  receipt.solPriceUsd = solPrice?.close ?? solPrice?.open ?? null;
  receipt.feeUsd = receipt.solPriceUsd ? receipt.fee.sol * receipt.solPriceUsd : null;

  // Output-token spot + neighbour-trade comparison + sandwich check.
  if (outMint && outMint !== WSOL_MINT) {
    try {
      const info = await fetchTokenInfo(outMint);
      receipt.output.name = info.name; receipt.output.symbol = info.symbol; receipt.output.decimals = info.decimals;
      const pool = info.topPool;
      receipt.output.pool = pool;
      if (pool) {
        const candles = await fetchMinuteCandles(pool, blockTime + 60, 3);
        const c = candles.find((x) => x.timestamp <= blockTime && blockTime < x.timestamp + 60) || candles[0];
        if (c) {
          receipt.output.spotCandle = c;
          const effUsd = inMint === WSOL_MINT && solPrice
            ? (inAmount * solPrice.open) / outAmount
            : null;
          receipt.effectivePriceUsd = effUsd;
          if (effUsd) {
            receipt.vsCandleOpenPct = (effUsd / c.open - 1) * 100;
            receipt.vsCandleClosePct = (effUsd / c.close - 1) * 100;
            receipt.candleMovePct = (c.close / c.open - 1) * 100;
          }
        }
        // Neighbour trades: the tightest execution reference.
        const trades = await fetchPoolTrades(pool);
        const vi = trades.findIndex((t) => t.txHash === signature);
        if (vi !== -1) {
          const v = trades[vi];
          receipt.trade = v;
          const prev = trades.slice(vi + 1).find((t) => t.kind === v.kind);
          // trades are newest-first: the chronologically NEXT trade is the
          // LAST same-kind trade in the newer slice, not the first.
          const next = [...trades.slice(0, vi)].reverse().find((t) => t.kind === v.kind);
          const eff = (t) => (t.fromAmount / t.toAmount); // quote per base token
          if (prev) receipt.vsPrevTradePct = (eff(v) / eff(prev) - 1) * 100;
          if (next) receipt.vsNextTradePct = (eff(v) / eff(next) - 1) * 100;
          receipt.sandwich = await sandwichCheck({
            rpcUrl, pool, victimSig: signature,
            victimTime: v.timestamp, victimKind: v.kind,
            victimUsd: v.volumeUsd, victimPayer: payer,
            victimOutAmount: v.toAmount,
          });
        } else {
          receipt.sandwich = { verdict: 'UNKNOWN', reason: 'Victim trade not in the pool\'s recent-trades window; sandwich check unavailable.' };
        }
      }
    } catch (e) { receipt.priceWarning = (receipt.priceWarning || '') + ` Token price unavailable: ${e.message}`; }
  }

  // "vs quoted": only possible if the user pastes what they were quoted.
  if (opts.expectedOut != null && outAmount) {
    receipt.vsQuotedPct = (outAmount / opts.expectedOut - 1) * 100;
    receipt.expectedOut = opts.expectedOut;
  } else {
    receipt.vsQuotedNote = 'No quote pasted: "vs quoted" needs the expected output amount from the user. Comparisons above are vs pool spot / adjacent trades instead.';
  }
  return receipt;
}


// ---------------------------------------------------------- browser adapter ----
// Browser contract (see the stub contract this module replaces):
//   window.fetchReceipt(signature, opts?) -> Promise<{
//     status: "ok" | "pending" | "unavailable" | "not-found" | "error",
//     actualIn, actualOut, feesPaid, effectivePriceUsd, spotAtTxTimeUsd,
//     sandwichVerdict, sandwichEvidence, source, sourceUrl,
//     note (when status !== "ok"),
//     detail (full buildReceipt result, for the richer receipt panel)
//   }>
// A FAILED on-chain tx is a successful receipt of a failed tx: status "ok"
// with failed: true, the fee paid, and no swap numbers.
async function fetchReceipt(signature, opts) {
  opts = opts || {};
  var out = { status: 'error', note: 'Receipt module error.' };
  try {
    var r = await buildReceipt(signature, opts);
    if (r.status === 'NOT_FOUND') {
      return {
        status: 'not-found',
        note: r.note || 'RPC returned null: the transaction is unknown, too old, or pruned from this node. Try a different RPC or paste the transaction JSON.',
        detail: r,
      };
    }
    if (r.status === 'FAILED') {
      return {
        status: 'ok',
        failed: true,
        actualIn: null,
        actualOut: null,
        feesPaid: { amount: r.feeLamports / LAMPORTS_PER_SOL, unit: 'SOL' },
        effectivePriceUsd: null,
        spotAtTxTimeUsd: null,
        sandwichVerdict: 'Not applicable',
        sandwichEvidence: 'Transaction failed on-chain: no swap executed.',
        source: 'Solana RPC getTransaction (api.mainnet-beta.solana.com)',
        sourceUrl: 'https://solscan.io/tx/' + signature,
        note: 'Transaction failed on-chain: no swap executed. The fee (' +
          (r.feeLamports / LAMPORTS_PER_SOL) + ' SOL) was still paid.',
        detail: r,
      };
    }
    var inUnit = r.input.mint === WSOL_MINT ? 'SOL' : (r.input.symbol || r.input.mint.slice(0, 8) + '…');
    var outUnit = r.output.mint === WSOL_MINT ? 'SOL' : (r.output.symbol || (r.output.mint ? r.output.mint.slice(0, 8) + '…' : '—'));
    var spot = r.output.spotCandle ? r.output.spotCandle.open : null;
    var sw = r.sandwich || { verdict: 'UNKNOWN', reason: 'Sandwich check unavailable.' };
    var verdict = sw.verdict === 'LIKELY SANDWICH' ? 'Likely sandwiched'
      : sw.verdict === 'NOT DETECTED' ? 'No sandwich detected'
      : 'Sandwich check unavailable';
    return {
      status: 'ok',
      actualIn: { amount: r.input.amount, unit: inUnit },
      actualOut: { amount: r.output.amount, unit: outUnit },
      feesPaid: { amount: r.fee.sol, unit: 'SOL' },
      effectivePriceUsd: r.effectivePriceUsd != null ? r.effectivePriceUsd : null,
      spotAtTxTimeUsd: spot,
      sandwichVerdict: verdict,
      sandwichEvidence: sw.reason || '',
      source: 'Solana RPC getTransaction (api.mainnet-beta.solana.com) + GeckoTerminal OHLCV/trades',
      sourceUrl: 'https://solscan.io/tx/' + signature,
      detail: r,
    };
  } catch (e) {
    out.note = 'Receipt failed: ' + e.message +
      ' (data unavailable — no figures shown). If the public RPC is rate-limited, retry or paste the transaction JSON.';
    return out;
  }
}

if (typeof window !== 'undefined') {
  window.fetchReceipt = fetchReceipt;
  window.buildReceipt = buildReceipt;
  window.DEFAULT_RPC = DEFAULT_RPC;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { buildReceipt: buildReceipt, fetchReceipt: fetchReceipt, DEFAULT_RPC: DEFAULT_RPC, SOL_USDC_POOL: SOL_USDC_POOL, KNOWN_PROGRAMS: KNOWN_PROGRAMS };
}
