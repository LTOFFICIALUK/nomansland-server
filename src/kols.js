// KOL layer: Kolscan's public leaderboard gives wallet -> name/X handle. One Helius
// transactionSubscribe watches every KOL wallet, so their trades show on any coin.
import WebSocket from 'ws';
import { fields, ingestTrades, unitFor } from './fields.js';
import { getSecret, putSecretForce } from './db.js';

const KEY = process.env.HELIUS_API_KEY || '';
const WSS = KEY ? `wss://mainnet.helius-rpc.com/?api-key=${KEY}` : '';
const HTTP = KEY ? `https://mainnet.helius-rpc.com/?api-key=${KEY}` : '';
const SOL = 'So11111111111111111111111111111111111111112';
const STABLES = new Set(['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']);
const BOARD_WINDOW = 2 * 60 * 60_000;

export const kols = new Map(); // wallet -> { name, x }
const kolTrades = []; // recent KOL trades across every coin
const assetCache = new Map(); // mint -> { at, meta }
let solUsd = null;
let onBoard = null;
let ws = null;
let lastMsg = Date.now();

export const kolOf = (wallet) => kols.get(wallet) || null;
export const kolCount = () => kols.size;

async function loadKols() {
  try {
    const html = await fetch('https://kolscan.io/leaderboard', { headers: { 'user-agent': 'Mozilla/5.0' } }).then((r) => r.text());
    const flat = html.replace(/\\"/g, '"');
    const re = /\{"wallet_address":"([1-9A-HJ-NP-Za-km-z]{32,44})","name":"([^"]*)"[^{}]*?"twitter":(null|"[^"]*")/g;
    const next = new Map();
    let m;
    while ((m = re.exec(flat))) {
      const x = m[3] === 'null' ? null : m[3].replace(/"/g, '').split('/').filter(Boolean).pop() || null;
      if (!next.has(m[1])) next.set(m[1], { name: m[2], x });
    }
    if (next.size > 50) {
      kols.clear(); for (const [k, v] of next) kols.set(k, v);
      putSecretForce('kols_cache', JSON.stringify([...kols])).catch(() => {});
      console.log('[kols] loaded', kols.size, 'from kolscan');
      return true;
    }
  } catch (e) { console.warn('[kols] kolscan', e.message); }
  if (!kols.size) {
    const cached = await getSecret('kols_cache').catch(() => null);
    if (cached) { for (const [k, v] of JSON.parse(cached)) kols.set(k, v); console.log('[kols] loaded', kols.size, 'from cache'); }
  }
  return false;
}

async function rpc(method, params) {
  const r = await fetch(HTTP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

async function assetMeta(mint) {
  const c = assetCache.get(mint);
  if (c && Date.now() - c.at < 60 * 60_000) return c.meta;
  const f = fields.get(mint);
  if (f?.meta?.symbol) { const meta = { symbol: f.meta.symbol, name: f.meta.name, image: f.meta.image }; assetCache.set(mint, { at: Date.now(), meta }); return meta; }
  try {
    const a = await rpc('getAsset', { id: mint });
    const meta = { symbol: a?.content?.metadata?.symbol || null, name: a?.content?.metadata?.name || null, image: a?.content?.links?.image || a?.content?.files?.[0]?.cdn_uri || null };
    assetCache.set(mint, { at: Date.now(), meta });
    return meta;
  } catch { return { symbol: null, name: null, image: null }; }
}

async function refreshSol() {
  try { const j = await fetch(`https://lite-api.jup.ag/price/v3?ids=${SOL}`).then((r) => r.json()); solUsd = Number(j[SOL]?.usdPrice) || solUsd; } catch {}
}

function parse(result) {
  const tx = result.transaction;
  if (!tx?.meta || tx.meta.err) return [];
  const keys = tx.transaction.message.accountKeys;
  const signer = (keys.find((k) => k.signer) || keys[0]).pubkey;
  const kol = kols.get(signer);
  if (!kol) return [];
  const deltas = new Map();
  for (const b of tx.meta.preTokenBalances || []) if (b.owner === signer) deltas.set(b.mint, (deltas.get(b.mint) || 0) - Number(b.uiTokenAmount.uiAmount || 0));
  for (const b of tx.meta.postTokenBalances || []) if (b.owner === signer) deltas.set(b.mint, (deltas.get(b.mint) || 0) + Number(b.uiTokenAmount.uiAmount || 0));
  const idx = keys.findIndex((k) => k.pubkey === signer);
  const dSol = (tx.meta.postBalances[idx] - tx.meta.preBalances[idx] + (idx === 0 ? tx.meta.fee : 0)) / 1e9 + (deltas.get(SOL) || 0);
  let stable = 0; for (const s of STABLES) stable += deltas.get(s) || 0;
  const out = [];
  const coins = [...deltas].filter(([mint, d]) => mint !== SOL && !STABLES.has(mint) && Math.abs(d) >= 1e-9);
  if (coins.length !== 1) return []; // token-to-token routes and LP moves are not one clear side
  for (const [mint, d] of coins) {
    // a swap: the coin moves one way, SOL or a stable the other
    const quoteUsd = Math.sign(dSol) === -Math.sign(d) && Math.abs(dSol) > 1e-5 && solUsd ? Math.abs(dSol) * solUsd
      : Math.sign(stable) === -Math.sign(d) && Math.abs(stable) > 0 ? Math.abs(stable) : null;
    if (quoteUsd == null) continue; // transfers, airdrops, LP moves
    out.push({
      id: result.signature, sig: result.signature, ts: Date.now(), side: d > 0 ? 'buy' : 'sell', usd: quoteUsd,
      tokens: Math.abs(d), priceUsd: quoteUsd >= 40 ? quoteUsd / Math.abs(d) : null, wallet: signer, mint,
      kol: { name: kol.name, x: kol.x }, unit: unitFor(Math.max(quoteUsd, 250)), general: true, live: true,
    });
  }
  return out;
}

export function kolBoard() {
  const cutoff = Date.now() - BOARD_WINDOW;
  const by = new Map();
  for (const t of kolTrades) {
    if (t.ts < cutoff) continue;
    const e = by.get(t.mint) || { mint: t.mint, buys: 0, sells: 0, buyUsd: 0, sellUsd: 0, last: 0, kols: new Map(), meta: t.meta };
    if (t.side === 'buy') { e.buys++; e.buyUsd += t.usd; } else { e.sells++; e.sellUsd += t.usd; }
    e.last = Math.max(e.last, t.ts);
    e.kols.set(t.wallet, { wallet: t.wallet, name: t.kol.name, x: t.kol.x, side: t.side, ts: t.ts });
    by.set(t.mint, e);
  }
  return [...by.values()]
    .map((e) => ({ ...e, kols: [...e.kols.values()].sort((a, b) => b.ts - a.ts), live: !!fields.get(e.mint)?.lastPoll }))
    .sort((a, b) => b.kols.length - a.kols.length || b.last - a.last)
    .slice(0, 12);
}

export function kolTradesFor(mint) { return kolTrades.filter((t) => t.mint === mint).map((t) => ({ ...t })); }

export function recentKolTrades(n = 30) { return kolTrades.slice(-n).reverse(); }

function connect() {
  ws = new WebSocket(WSS);
  ws.on('open', () => {
    console.log('[kols] stream open,', kols.size, 'wallets');
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'transactionSubscribe', params: [{ accountInclude: [...kols.keys()], vote: false, failed: false }, { commitment: 'confirmed', encoding: 'jsonParsed', transactionDetails: 'full', maxSupportedTransactionVersion: 1 }] }));
  });
  ws.on('message', async (raw) => {
    lastMsg = Date.now();
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.method !== 'transactionNotification') return;
    for (const t of parse(m.params.result)) {
      t.meta = await assetMeta(t.mint);
      kolTrades.push(t);
      if (kolTrades.length > 3000) kolTrades.splice(0, kolTrades.length - 3000);
      const f = fields.get(t.mint);
      if (f) ingestTrades(f, [{ ...t }]).catch(() => {});
      onBoard?.({ type: 'kol', trade: t });
    }
  });
  ws.on('close', () => { console.warn('[kols] stream closed, reconnecting'); setTimeout(connect, 4000); });
  ws.on('error', () => {});
  const ping = setInterval(() => { if (ws.readyState === 1) ws.ping(); else clearInterval(ping); }, 30_000);
}

export async function startKols(emit) {
  onBoard = emit;
  await loadKols();
  setInterval(loadKols, 6 * 60 * 60_000);
  if (!WSS || !kols.size) { console.warn('[kols] stream off'); return; }
  refreshSol(); setInterval(refreshSol, 60_000);
  connect();
  // 376 KOL wallets trade constantly; 5 silent minutes means a stuck socket
  setInterval(() => { if (ws && Date.now() - lastMsg > 300_000) { console.warn('[kols] stream silent, reconnecting'); lastMsg = Date.now(); try { ws.terminate(); } catch {} } }, 60_000);
  let last = '';
  setInterval(() => {
    const b = kolBoard();
    const key = b.map((e) => e.mint + e.kols.length + e.buys + e.sells).join();
    if (key !== last) { last = key; emit({ type: 'kolboard', board: b }); }
  }, 8000);
}
