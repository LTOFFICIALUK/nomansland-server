// GeckoTerminal client with a shared rate budget (free tier: 30 calls/min).
const BASE = 'https://api.geckoterminal.com/api/v2';
const PER_MIN = Number(process.env.GECKO_PER_MIN || 24);

const stamps = [];
let chain = Promise.resolve();

function waitSlot() {
  const run = async () => {
    for (;;) {
      const now = Date.now();
      while (stamps.length && now - stamps[0] > 60_000) stamps.shift();
      if (stamps.length < PER_MIN) { stamps.push(now); return; }
      await new Promise((r) => setTimeout(r, 60_000 - (now - stamps[0]) + 50));
    }
  };
  chain = chain.then(run, run);
  return chain;
}

export function budgetLeft() {
  const now = Date.now();
  return PER_MIN - stamps.filter((t) => now - t <= 60_000).length;
}

export async function gecko(path) {
  await waitSlot();
  const res = await fetch(BASE + path, { headers: { accept: 'application/json;version=20230302' } });
  if (res.status === 429) {
    // back off: fill the window so other callers wait too
    const now = Date.now();
    while (stamps.length < PER_MIN) stamps.push(now);
    throw new Error('gecko 429');
  }
  if (!res.ok) throw new Error('gecko ' + res.status);
  return res.json();
}

const num = (v) => (v == null || v === '' ? null : Number(v));

export function mapPool(p, included = []) {
  const a = p.attributes;
  const rel = p.relationships || {};
  const baseId = rel.base_token?.data?.id;
  const quoteId = rel.quote_token?.data?.id;
  const base = included.find((x) => x.id === baseId);
  const dex = rel.dex?.data?.id || null;
  return {
    pool: a.address,
    name: a.name,
    dex,
    mint: baseId ? baseId.replace(/^solana_/, '') : null,
    quoteMint: quoteId ? quoteId.replace(/^solana_/, '') : null,
    symbol: base?.attributes?.symbol || (a.name || '').split(' / ')[0],
    tokenName: base?.attributes?.name || (a.name || '').split(' / ')[0],
    image: cleanImage(base?.attributes?.image_url),
    priceUsd: num(a.base_token_price_usd),
    fdvUsd: num(a.fdv_usd),
    mcapUsd: num(a.market_cap_usd),
    liquidityUsd: num(a.reserve_in_usd),
    change: {
      m5: num(a.price_change_percentage?.m5),
      h1: num(a.price_change_percentage?.h1),
      h24: num(a.price_change_percentage?.h24),
    },
    tx: {
      m5: a.transactions?.m5 || null,
      h1: a.transactions?.h1 || null,
    },
    volume: { m5: num(a.volume_usd?.m5), h1: num(a.volume_usd?.h1), h24: num(a.volume_usd?.h24) },
    createdAt: a.pool_created_at || null,
  };
}

export function cleanImage(u) {
  if (!u || /missing/i.test(u)) return null;
  return u;
}

export function mapTrade(t, mint) {
  const a = t.attributes;
  const isBuy = a.kind === 'buy';
  const tokenAmt = Number(isBuy ? a.to_token_amount : a.from_token_amount);
  const priceUsd = Number(isBuy ? a.price_to_in_usd : a.price_from_in_usd);
  return {
    id: t.id,
    sig: a.tx_hash,
    ts: Date.parse(a.block_timestamp),
    side: isBuy ? 'buy' : 'sell',
    usd: Number(a.volume_in_usd) || 0,
    tokens: tokenAmt,
    priceUsd: Number.isFinite(priceUsd) && priceUsd > 0 ? priceUsd : null,
    wallet: a.tx_from_address,
    mint,
  };
}
