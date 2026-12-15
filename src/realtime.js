// Real-time trades from a Helius websocket. Each watched coin gets a logsSubscribe on its mint;
// swap transactions are fetched and turned into trades from the signer's balance changes.
import WebSocket from 'ws';
import { fields, ingestTrades, unitFor, MAIN_MINT } from './fields.js';

const KEY = process.env.HELIUS_API_KEY || '';
// the stream uses the standard endpoint so user trades keep RPC_URL to themselves
const HTTP = KEY ? `https://mainnet.helius-rpc.com/?api-key=${KEY}` : (process.env.RPC_URL || '');
const WSS = process.env.RPC_WS || (KEY ? `wss://mainnet.helius-rpc.com/?api-key=${KEY}` : '');
const SOL = 'So11111111111111111111111111111111111111112';
const STABLES = new Set(['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']); // USDC, USDT
// programs whose presence marks a real swap (pump.fun, PumpSwap, Jupiter, Raydium, Meteora, Orca)
const SWAP_PROGRAMS = [
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8',
  'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK',
  'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG',
  'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB', 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
  'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN',
];
const MAX_FETCH_PER_SEC = Number(process.env.RT_MAX_FETCH || 4); // per coin
const MAX_LIVE = Number(process.env.RT_MAX_FIELDS || 6);

let ws = null, nextId = 10, solUsd = null, lastMsg = Date.now();
const subs = new Map(); // mint -> subscription id
const pendingSub = new Map(); // request id -> mint
const budget = new Map(); // mint -> { sec, n }

export const rtEnabled = () => !!(HTTP && WSS);

async function rpc(method, params) {
  const r = await fetch(HTTP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

async function refreshSolUsd() {
  try {
    const j = await fetch(`https://lite-api.jup.ag/price/v3?ids=${SOL}`).then((r) => r.json());
    solUsd = Number(j[SOL]?.usdPrice) || solUsd;
  } catch {}
}

function allow(mint) {
  const sec = Math.floor(Date.now() / 1000);
  const b = budget.get(mint) || { sec, n: 0 };
  if (b.sec !== sec) { b.sec = sec; b.n = 0; }
  b.n++; budget.set(mint, b);
  return b.n <= MAX_FETCH_PER_SEC;
}

async function fetchTx(sig) {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, i === 0 ? 1500 : 2000));
    const t = await rpc('getTransaction', [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]).catch(() => null);
    if (t) return t;
  }
  return null;
}

function parseTrade(t, sig, f) {
  const keys = t.transaction.message.accountKeys;
  const signer = (keys.find((k) => k.signer) || keys[0]).pubkey;
  const sum = (arr, mint) => (arr || []).filter((b) => b.owner === signer && b.mint === mint).reduce((s, b) => s + Number(b.uiTokenAmount.uiAmount || 0), 0);
  const dTok = sum(t.meta.postTokenBalances, f.mint) - sum(t.meta.preTokenBalances, f.mint);
  if (!dTok || Math.abs(dTok) < 1e-9) return null;
  const idx = keys.findIndex((k) => k.pubkey === signer);
  const dLamports = (t.meta.postBalances[idx] - t.meta.preBalances[idx] + (idx === 0 ? t.meta.fee : 0)) / 1e9;
  const dWsol = sum(t.meta.postTokenBalances, SOL) - sum(t.meta.preTokenBalances, SOL);
  const dSol = dLamports + dWsol;
  let quoteUsd = null;
  if (solUsd && Math.abs(dSol) > 1e-6 && Math.sign(dSol) === -Math.sign(dTok)) quoteUsd = Math.abs(dSol) * solUsd;
  else for (const s of STABLES) { const d = sum(t.meta.postTokenBalances, s) - sum(t.meta.preTokenBalances, s); if (d && Math.sign(d) === -Math.sign(dTok)) { quoteUsd = Math.abs(d); break; } }
  let priceUsd = quoteUsd ? quoteUsd / Math.abs(dTok) : null;
  const ref = f.price || f.meta?.priceUsd;
  // routed or bundled txs can distort the implied price; keep the trade but not that price
  // small trades carry fees, tips and account rent in the SOL delta, so only sizeable ones set the price
  if (priceUsd && (quoteUsd < 40 || (ref && (priceUsd / ref > 1.2 || priceUsd / ref < 0.83)))) priceUsd = null;
  const usd = quoteUsd ?? (ref ? Math.abs(dTok) * ref : 0);
  return {
    id: sig, sig, ts: (t.blockTime ? t.blockTime * 1000 : Date.now()), side: dTok > 0 ? 'buy' : 'sell',
    usd, tokens: Math.abs(dTok), priceUsd, wallet: signer, mint: f.mint, unit: unitFor(usd), live: true,
  };
}

// small queue per coin so trades land in order
const queues = new Map();
function enqueue(mint, sig) {
  const f = fields.get(mint);
  if (!f || f.seen.has(sig) || !allow(mint)) return;
  const q = queues.get(mint) || [];
  const p = (async () => {
    const t = await fetchTx(sig);
    if (!t || t.meta?.err) return null;
    return parseTrade(t, sig, f);
  })();
  q.push(p); queues.set(mint, q);
  if (q.length === 1) drain(mint);
}
async function drain(mint) {
  const q = queues.get(mint);
  while (q && q.length) {
    const trade = await q[0].catch(() => null);
    q.shift();
    const f = fields.get(mint);
    if (trade && f) await ingestTrades(f, [trade]).catch((e) => console.warn('[rt] ingest', e.message));
  }
}

function connect() {
  ws = new WebSocket(WSS);
  ws.onopen = () => {
    console.log('[rt] connected');
    subs.clear();
    for (const f of fields.values()) f.rt = false;
    sync();
  };
  ws.onmessage = (e) => {
    lastMsg = Date.now();
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.id && pendingSub.has(m.id)) {
      const mint = pendingSub.get(m.id); pendingSub.delete(m.id);
      if (m.result != null) { subs.set(mint, m.result); const f = fields.get(mint); if (f) f.rt = true; }
      return;
    }
    if (m.method !== 'logsNotification') return;
    const v = m.params.result.value;
    if (v.err) return;
    const mint = [...subs.entries()].find(([, id]) => id === m.params.subscription)?.[0];
    if (!mint) return;
    const logs = v.logs || [];
    if (!logs.some((l) => SWAP_PROGRAMS.some((p) => l.includes(p)))) return;
    if (!logs.some((l) => /Instruction: (Buy|Sell|Swap|Route|SharedAccountsRoute|ExactOutRoute)/i.test(l))) return;
    enqueue(mint, v.signature);
  };
  ws.onclose = () => { console.warn('[rt] closed, reconnecting'); for (const f of fields.values()) f.rt = false; subs.clear(); setTimeout(connect, 3000); };
  ws.onerror = () => {};
}

function wanted() {
  return [...fields.values()]
    .filter((f) => f.meta && (f.mint === MAIN_MINT || f.viewers > 0 || f.trend))
    .sort((a, b) => (b.mint === MAIN_MINT) - (a.mint === MAIN_MINT) || b.viewers - a.viewers)
    .slice(0, MAX_LIVE).map((f) => f.mint);
}

function sync() {
  if (!ws || ws.readyState !== 1) return;
  const want = new Set(wanted());
  for (const [mint, id] of subs) if (!want.has(mint)) {
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'logsUnsubscribe', params: [id] }));
    subs.delete(mint); const f = fields.get(mint); if (f) f.rt = false;
  }
  for (const mint of want) if (!subs.has(mint) && ![...pendingSub.values()].includes(mint)) {
    const id = nextId++; pendingSub.set(id, mint);
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method: 'logsSubscribe', params: [{ mentions: [mint] }, { commitment: 'confirmed' }] }));
  }
}

export function startRealtime() {
  if (!rtEnabled()) { console.warn('[rt] no Helius key, using GeckoTerminal only'); return; }
  refreshSolUsd(); setInterval(refreshSolUsd, 60_000);
  connect();
  setInterval(sync, 3000);
  setInterval(() => { if (ws?.readyState === 1) ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' })); }, 30_000);
  // busy coins send messages every few seconds; 3 silent minutes with live subs means a stuck socket
  setInterval(() => {
    if (ws && subs.size && Date.now() - lastMsg > 180_000) { console.warn('[rt] stream silent, reconnecting'); lastMsg = Date.now(); try { ws.terminate(); } catch {} }
  }, 60_000);
}

export function rtStatus() { return { enabled: rtEnabled(), connected: ws?.readyState === 1, live: [...subs.keys()], solUsd }; }
