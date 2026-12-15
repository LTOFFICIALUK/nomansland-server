import http from 'http';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import { PublicKey } from '@solana/web3.js';
import { initDb, recordDeployment, airstrikeTotals, recentAirstrikes, loadDeployments } from './db.js';
import {
  fields, strikes, ensureField, snapshot, isMint, onEvent, startScheduler, startTrending,
  trendingView, closestFights, MAIN_MINT, resolveMeta,
} from './fields.js';
import { buildSwap, connection, feeAccount, FEE_BPS, initFeeWallet, ensureFeeAta, feeWallet } from './swap.js';
import { startBuyback } from './buyback.js';
import { budgetLeft } from './gecko.js';
import { startRealtime, rtStatus } from './realtime.js';
import { startKols, kolBoard, kolCount, recentKolTrades } from './kols.js';

process.on('unhandledRejection', (e) => console.error('[proc] unhandled rejection', e?.message || e));
process.on('uncaughtException', (e) => console.error('[proc] uncaught exception', e?.stack || e));

const app = express();
app.use(cors());
app.use(express.json({ limit: '32kb' }));

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.warn('[api]', req.path, e.message, e.detail || '');
  res.status(e.status || 400).json({ error: e.message });
});

app.get('/', (_req, res) => res.json({ ok: true, service: 'nomansland-server' }));
app.get('/api/health', wrap(async (_req, res) => {
  res.json({ ok: true, fields: fields.size, budget: budgetLeft(), main: MAIN_MINT || null, feeWallet: feeWallet()?.publicKey.toBase58() || null, realtime: rtStatus(), kols: kolCount(), feeLive: !!(await feeAccount().catch(() => null)), feeBps: FEE_BPS });
}));

app.get('/api/home', wrap(async (_req, res) => {
  let main = null;
  if (MAIN_MINT) {
    const f = await ensureField(MAIN_MINT, 'main');
    main = snapshot(f, true);
  }
  res.json({
    main,
    trending: trendingView(),
    strikes: strikes.slice(0, 24),
    closest: closestFights(),
    kolBoard: kolBoard(),
    kolTrades: recentKolTrades(20),
    kolCount: kolCount(),
    airstrikes: { totals: await airstrikeTotals().catch(() => ({ count: 0, sol: 0 })), recent: await recentAirstrikes(10).catch(() => []) },
  });
}));

app.get('/api/field/:mint', wrap(async (req, res) => {
  const { mint } = req.params;
  if (!isMint(mint)) { const e = new Error('not a Solana address'); e.status = 400; throw e; }
  const f = await ensureField(mint, 'view');
  f.lastView = Date.now();
  if (f.error && !f.meta) { const e = new Error('coin not indexed yet'); e.status = 404; throw e; }
  res.json(snapshot(f, true));
}));

app.get('/api/search/:mint', wrap(async (req, res) => {
  const { mint } = req.params;
  if (!isMint(mint)) throw new Error('not a Solana address');
  res.json(await resolveMeta(mint));
}));

app.get('/api/balance', wrap(async (req, res) => {
  const { wallet, mint } = req.query;
  const owner = new PublicKey(String(wallet));
  const sol = (await connection.getBalance(owner)) / 1e9;
  let tokens = 0, decimals = null;
  if (mint && isMint(String(mint))) {
    const accs = await connection.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(String(mint)) });
    for (const a of accs.value) {
      const info = a.account.data.parsed.info.tokenAmount;
      tokens += Number(info.uiAmount || 0); decimals = info.decimals;
    }
  }
  res.json({ sol, tokens, decimals });
}));

app.post('/api/swap', wrap(async (req, res) => {
  const { mint, side, amount, wallet, slippageBps } = req.body || {};
  if (!isMint(mint) || !isMint(wallet)) throw new Error('bad address');
  if (side !== 'buy' && side !== 'sell') throw new Error('bad side');
  if (!(Number(amount) > 0)) throw new Error('bad amount');
  res.json(await buildSwap({ mint, side, amount, wallet, slippageBps }));
}));

app.post('/api/deployed', wrap(async (req, res) => {
  const { signature, mint, wallet, side } = req.body || {};
  if (!signature || !isMint(mint) || !isMint(wallet)) throw new Error('bad body');
  await recordDeployment({ signature, mint, wallet, side });
  broadcast(mint, { type: 'deployed', mint, signature, wallet, side });
  res.json({ ok: true });
}));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('error', (e) => console.error('[ws] server error', e.message));
const subs = new Map(); // ws -> Set(mint | '*')

function broadcast(mint, msg) {
  const data = JSON.stringify(msg);
  for (const [ws, set] of subs) if (ws.readyState === 1 && (set.has(mint) || set.has('*'))) ws.send(data);
}

wss.on('connection', (ws) => {
  ws.on('error', () => {});
  subs.set(ws, new Set());
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', async (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const set = subs.get(ws);
    if (m.sub === '*') { set.add('*'); return; }
    if (m.sub && isMint(m.sub) && !set.has(m.sub) && set.size < 8) {
      set.add(m.sub);
      try {
        const f = await ensureField(m.sub, 'view');
        f.viewers++; f.lastView = Date.now();
        ws.send(JSON.stringify({ type: 'snapshot', mint: f.mint, state: snapshot(f, true) }));
      } catch (e) { ws.send(JSON.stringify({ type: 'error', mint: m.sub, error: e.message })); }
    }
    if (m.unsub && set.has(m.unsub)) { set.delete(m.unsub); const f = fields.get(m.unsub); if (f) f.viewers = Math.max(0, f.viewers - 1); }
  });
  ws.on('close', () => {
    for (const mint of subs.get(ws) || []) { const f = fields.get(mint); if (f) { f.viewers = Math.max(0, f.viewers - 1); f.lastView = Date.now(); } }
    subs.delete(ws);
  });
});

setInterval(() => {
  for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); }
}, 30_000);

onEvent((ev) => {
  if (ev.type === 'trending') { broadcast('*', ev); return; }
  broadcast(ev.mint, ev);
  if (ev.type === 'trades') {
    const big = ev.trades.filter((t) => t.usd >= 1000);
    if (big.length) broadcast('*', { type: 'strikes', strikes: big.map((t) => ({ ...t, symbol: ev.state.meta?.symbol, image: ev.state.meta?.image })) });
    broadcast('*', { type: 'fieldstate', state: ev.state });
  }
});

const port = Number(process.env.PORT || 8080);
await initDb().catch((e) => console.error('[db] init failed', e.message));
await loadDeployments().catch((e) => console.error('[db] deployments', e.message));
await initFeeWallet().catch((e) => console.error('[fee]', e.message));
const feeTick = () => ensureFeeAta().catch((e) => console.warn('[fee] ata', e.message));
feeTick(); setInterval(feeTick, 5 * 60_000);
server.listen(port, () => console.log('[nomansland] listening on', port, 'main', MAIN_MINT || '(pending)'));
startTrending();
startScheduler();
startRealtime();
startKols((ev) => broadcast('*', ev)).catch((e) => console.error('[kols]', e.message));
if (MAIN_MINT) ensureField(MAIN_MINT, 'main').catch((e) => console.warn('[main]', e.message));
startBuyback((strike) => broadcast(MAIN_MINT, { type: 'airstrike', mint: MAIN_MINT, strike }));
