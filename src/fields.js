import { gecko, mapPool, mapTrade, cleanImage, budgetLeft } from './gecko.js';
import { loadField, saveField, isDeployment } from './db.js';
import { kolOf, kolTradesFor } from './kols.js';

export const BAND = Number(process.env.ROUND_BAND || 0.08); // each round spans +/- 8% around its anchor price
const FORCE_WINDOW_MS = 15 * 60_000;
const KEEP_TRADES = 160;
const MAIN_MINT = (process.env.TOKEN_MINT || '').trim();

export const fields = new Map(); // mint -> field
export const strikes = []; // global biggest strikes feed
const metaCache = new Map(); // mint -> { at, meta }
const listeners = new Set(); // fn(event)

export function onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(ev) { for (const fn of listeners) { try { fn(ev); } catch (e) { console.error(e); } } }

export function unitFor(usd) {
  if (usd >= 25_000) return 'bomber';
  if (usd >= 8_000) return 'jet';
  if (usd >= 2_000) return 'helicopter';
  if (usd >= 250) return 'tank';
  return 'infantry';
}

export function isMint(s) { return typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s); }

export async function resolveMeta(mint) {
  const c = metaCache.get(mint);
  if (c && Date.now() - c.at < 10 * 60_000) return c.meta;
  const j = await gecko(`/networks/solana/tokens/${mint}?include=top_pools`);
  const a = j.data?.attributes || {};
  const pools = (j.included || []).filter((x) => x.type === 'pool').map((p) => mapPool(p, []));
  pools.sort((x, y) => (y.liquidityUsd || 0) - (x.liquidityUsd || 0));
  const top = pools[0] || null;
  const meta = {
    mint,
    name: a.name || null,
    symbol: a.symbol || null,
    image: cleanImage(a.image_url),
    decimals: a.decimals ?? null,
    pool: top?.pool || null,
    dex: top?.dex || null,
    priceUsd: a.price_usd != null ? Number(a.price_usd) : top?.priceUsd ?? null,
    fdvUsd: a.fdv_usd != null ? Number(a.fdv_usd) : null,
    mcapUsd: a.market_cap_usd != null ? Number(a.market_cap_usd) : top?.mcapUsd ?? null,
    liquidityUsd: top?.liquidityUsd ?? null,
    change: top?.change || null,
    volume: top?.volume || null,
  };
  metaCache.set(mint, { at: Date.now(), meta });
  return meta;
}

function frontOf(f) {
  if (!f.anchor || !f.price) return 0;
  const v = Math.log(f.price / f.anchor) / Math.log(1 + BAND);
  return Math.max(-1, Math.min(1, v));
}

export function snapshot(f, withTrades = true) {
  const now = Date.now();
  let bullUsd = 0, bearUsd = 0, bullCount = 0, bearCount = 0;
  for (const t of f.trades) {
    if (now - t.ts > FORCE_WINDOW_MS) continue;
    if (t.side === 'buy') { bullUsd += t.usd; bullCount++; } else { bearUsd += t.usd; bearCount++; }
  }
  return {
    mint: f.mint,
    main: f.mint === MAIN_MINT,
    meta: f.meta,
    price: f.price,
    round: { anchor: f.anchor, band: BAND, started: f.roundStarted, number: f.bullWins + f.bearWins + 1 },
    front: frontOf(f),
    wins: { bull: f.bullWins, bear: f.bearWins },
    force: { bullUsd, bearUsd, bullCount, bearCount, windowMin: FORCE_WINDOW_MS / 60_000 },
    lastPoll: f.lastPoll,
    ready: f.lastPoll > 0,
    trades: withTrades ? f.trades.slice(-120) : undefined,
    lastWin: f.lastWin,
    generals: [...(f.generals || new Map()).values()].sort((a, b) => b.usd - a.usd).slice(0, 24),
  };
}

export async function ensureField(mint, reason = 'view') {
  let f = fields.get(mint);
  if (f) { if (reason === 'trend') f.trend = true; return f; }
  f = {
    mint, meta: null, pool: null, price: null, anchor: null, roundStarted: null,
    bullWins: 0, bearWins: 0, lastTs: 0, trades: [], seen: new Set(),
    viewers: 0, lastView: Date.now(), lastPoll: 0, trend: reason === 'trend', lastWin: null, loading: null, generals: new Map(),
  };
  fields.set(mint, f);
  f.loading = (async () => {
    const saved = await loadField(mint).catch(() => null);
    if (saved) {
      f.bullWins = saved.bull_wins; f.bearWins = saved.bear_wins;
      f.anchor = saved.anchor_price; f.roundStarted = Number(saved.round_started) || null;
      f.lastTs = Number(saved.last_trade_ts) || 0;
    }
    f.meta = await resolveMeta(mint);
    f.pool = f.meta.pool;
    if (!f.price && f.meta.priceUsd) f.price = f.meta.priceUsd;
  })().catch((e) => { f.error = String(e.message || e); });
  await f.loading;
  // generals who fought here before anyone opened this field
  const past = kolTradesFor(mint);
  if (past.length) await ingestTrades(f, past).catch(() => {});
  return f;
}

async function poll(f) {
  if (!f.pool) {
    // retry resolving pools occasionally (new coins get indexed after a short while)
    if (Date.now() - (f.lastMetaTry || 0) > 60_000) {
      f.lastMetaTry = Date.now();
      metaCache.delete(f.mint);
      try { f.meta = await resolveMeta(f.mint); f.pool = f.meta.pool; } catch {}
    }
    if (!f.pool) return;
  }
  const j = await gecko(`/networks/solana/pools/${f.pool}/trades?token=${f.mint}`);
  f.lastPoll = Date.now();
  const batch = (j.data || []).map((t) => mapTrade(t, f.mint));
  // once the live feed runs, Gecko only fills gaps: anything it reports was already seen by signature
  await ingestTrades(f, f.rt && f.backfilled ? batch.filter((t) => t.ts < Date.now() - 90_000) : batch);
  f.backfilled = true;
}

export async function ingestTrades(f, list) {
  const batch = list.filter((t) => t.ts && !f.seen.has(t.sig));
  batch.sort((a, b) => a.ts - b.ts);
  const fresh = [];
  for (const t of batch) {
    f.seen.add(t.sig);
    if (t.priceUsd) {
      if (!f.anchor) { f.anchor = t.priceUsd; f.roundStarted = t.ts; }
      f.price = t.priceUsd;
    }
    const kol = t.kol || kolOf(t.wallet);
    if (kol) { t.kol = { name: kol.name, x: kol.x }; t.general = true; }
    t.unit = t.general ? unitFor(Math.max(t.usd, 250)) : unitFor(t.usd);
    if (t.ts > f.lastTs) {
      const fr = frontOf(f);
      if (fr >= 1 || fr <= -1) {
        const winner = fr >= 1 ? 'bull' : 'bear';
        if (winner === 'bull') f.bullWins++; else f.bearWins++;
        f.lastWin = { side: winner, ts: t.ts, from: f.anchor, to: f.price, round: f.bullWins + f.bearWins };
        t.victory = f.lastWin;
        f.anchor = f.price; f.roundStarted = t.ts;
        f.generals = new Map();
      }
      f.lastTs = t.ts;
    } else if (f.anchor && t.priceUsd) {
      const fr = frontOf(f);
      if (fr >= 1 || fr <= -1) { f.anchor = f.price; f.roundStarted = t.ts; }
    }
    if (t.kol) {
      const g = f.generals.get(t.wallet) || { wallet: t.wallet, name: t.kol.name, x: t.kol.x, usd: 0, buys: 0, sells: 0 };
      g.usd += t.usd; g.side = t.side === 'buy' ? 'bull' : 'bear'; g.ts = t.ts; if (t.side === 'buy') g.buys++; else g.sells++;
      f.generals.set(t.wallet, g);
    }
    if (await isDeployment(t.sig).catch(() => false)) t.deployed = true;
    f.trades.push(t);
    fresh.push(t);
    if (t.usd >= 1000) {
      strikes.push({ ...t, symbol: f.meta?.symbol, image: f.meta?.image });
      strikes.sort((a, b) => b.ts - a.ts);
      if (strikes.length > 60) strikes.length = 60;
    }
  }
  if (f.seen.size > 6000) f.seen = new Set(f.trades.map((t) => t.sig));
  if (f.trades.length > KEEP_TRADES) f.trades.splice(0, f.trades.length - KEEP_TRADES);
  f.lastPoll = f.lastPoll || Date.now();
  if (fresh.length) {
    // batched: at most one write per field every 15s, never one per trade
    if (!f.saveTimer) f.saveTimer = setTimeout(() => { f.saveTimer = null; saveField(f).catch((e) => console.error('[db] save', e.message)); }, 15_000);
    emit({ type: 'trades', mint: f.mint, trades: fresh, state: snapshot(f, false) });
  } else if (!f.rt) {
    emit({ type: 'state', mint: f.mint, state: snapshot(f, false) });
  }
}

function dueIn(f) {
  if (f.rt && f.backfilled) return 120_000;
  if (f.mint === MAIN_MINT) return 6_000;
  if (f.viewers > 0) return 9_000;
  if (f.trend) return 24_000;
  return Infinity;
}

let ticking = false;
export function startScheduler() {
  setInterval(async () => {
    if (ticking) return;
    if (budgetLeft() <= 3) return; // keep headroom for lookups and trending
    const now = Date.now();
    let best = null, bestLate = 0;
    for (const f of fields.values()) {
      if (f.loading && !f.meta) continue;
      const late = now - f.lastPoll - dueIn(f);
      if (late >= 0 && late >= bestLate) { best = f; bestLate = late; }
    }
    if (!best) return;
    ticking = true;
    try { await poll(best); } catch (e) { best.lastPoll = Date.now() - dueIn(best) + 15_000; console.warn('[poll]', best.mint, e.message); }
    finally { ticking = false; }
  }, 1200);

  // evict idle fields
  setInterval(() => {
    for (const [mint, f] of fields) {
      if (mint === MAIN_MINT || f.trend || f.viewers > 0) continue;
      if (Date.now() - f.lastView > 15 * 60_000) fields.delete(mint);
    }
  }, 60_000);
}

// ---------- trending battles ----------
export const trending = { at: 0, list: [] };

export async function refreshTrending() {
  const j = await gecko('/networks/solana/trending_pools?include=base_token,quote_token,dex&page=1');
  const inc = j.included || [];
  const seen = new Set();
  const list = [];
  for (const p of j.data || []) {
    const m = mapPool(p, inc);
    if (!m.mint || seen.has(m.mint)) continue;
    seen.add(m.mint);
    list.push(m);
  }
  trending.list = list;
  trending.at = Date.now();
  // keep the top live fields warm so the home page shows real rounds
  const top = list.slice(0, Number(process.env.LIVE_TRENDING || 4));
  for (const f of fields.values()) if (f.trend && !top.find((t) => t.mint === f.mint)) f.trend = false;
  for (const t of top) {
    const f = fields.get(t.mint);
    if (f) { f.trend = true; continue; }
    ensureField(t.mint, 'trend').catch(() => {});
  }
  emit({ type: 'trending', list: trendingView() });
}

export function trendingView() {
  return trending.list.map((t) => {
    const f = fields.get(t.mint);
    return { ...t, live: f && f.lastPoll ? snapshot(f, false) : null };
  });
}

export function closestFights() {
  return [...fields.values()]
    .filter((f) => f.lastPoll && f.anchor && f.meta)
    .map((f) => snapshot(f, false))
    .sort((a, b) => Math.abs(b.front) - Math.abs(a.front))
    .slice(0, 6);
}

export function startTrending() {
  const run = () => refreshTrending().catch((e) => console.warn('[trending]', e.message));
  run();
  setInterval(run, 90_000);
}

export { MAIN_MINT };
