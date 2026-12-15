import pg from 'pg';

let pool = null;

export async function initDb() {
  if (!process.env.DATABASE_URL) {
    console.warn('[db] DATABASE_URL not set, round history will not persist');
    return;
  }
  pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: /railway\.internal/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
    max: 8,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  // a dropped idle connection must never take the process down
  pool.on('error', (e) => console.error('[db] pool error', e.message));
  await pool.query(`
    create table if not exists fields (
      mint text primary key,
      bull_wins integer not null default 0,
      bear_wins integer not null default 0,
      anchor_price double precision,
      round_started bigint,
      last_trade_ts bigint,
      updated_at timestamptz not null default now()
    );
    create table if not exists deployments (
      signature text primary key,
      mint text not null,
      wallet text not null,
      side text not null,
      created_at timestamptz not null default now()
    );
    create table if not exists secrets (
      name text primary key,
      value text not null,
      created_at timestamptz not null default now()
    );
    create table if not exists airstrikes (
      signature text primary key,
      sol double precision not null,
      tokens_burned double precision,
      burn_signature text,
      created_at timestamptz not null default now()
    );
  `);
  console.log('[db] ready');
}

export async function loadField(mint) {
  if (!pool) return null;
  const r = await pool.query('select * from fields where mint=$1', [mint]);
  return r.rows[0] || null;
}

export async function saveField(f) {
  if (!pool) return;
  await pool.query(
    `insert into fields (mint,bull_wins,bear_wins,anchor_price,round_started,last_trade_ts,updated_at)
     values ($1,$2,$3,$4,$5,$6,now())
     on conflict (mint) do update set bull_wins=$2,bear_wins=$3,anchor_price=$4,round_started=$5,last_trade_ts=$6,updated_at=now()`,
    [f.mint, f.bullWins, f.bearWins, f.anchor, f.roundStarted, f.lastTs]
  );
}

const deployedSigs = new Set();
export async function loadDeployments() {
  if (!pool) return;
  const r = await pool.query("select signature from deployments where created_at > now() - interval '3 days'");
  for (const row of r.rows) deployedSigs.add(row.signature);
}

export async function recordDeployment(d) {
  deployedSigs.add(d.signature);
  if (!pool) return;
  await pool.query(
    'insert into deployments (signature,mint,wallet,side) values ($1,$2,$3,$4) on conflict do nothing',
    [d.signature, d.mint, d.wallet, d.side]
  );
}

export async function isDeployment(sig) {
  return deployedSigs.has(sig);
}

export async function recordAirstrike(a) {
  if (!pool) return;
  await pool.query(
    'insert into airstrikes (signature,sol,tokens_burned,burn_signature) values ($1,$2,$3,$4) on conflict do nothing',
    [a.signature, a.sol, a.tokensBurned, a.burnSignature]
  );
}

let aCache = { at: 0, totals: null, recent: null };
export async function airstrikeTotals() {
  if (Date.now() - aCache.at < 60_000 && aCache.totals) return aCache.totals;
  aCache.totals = await airstrikeTotalsRaw(); aCache.at = Date.now();
  return aCache.totals;
}
async function airstrikeTotalsRaw() {
  if (!pool) return { count: 0, sol: 0 };
  const r = await pool.query('select count(*)::int as count, coalesce(sum(sol),0)::float as sol from airstrikes');
  return r.rows[0];
}

export async function recentAirstrikes(limit = 20) {
  if (!pool) return [];
  if (Date.now() - aCache.at < 60_000 && aCache.recent) return aCache.recent.slice(0, limit);
  aCache.recent = await recentAirstrikesRaw(20);
  return aCache.recent.slice(0, limit);
}
async function recentAirstrikesRaw(limit) {
  const r = await pool.query('select * from airstrikes order by created_at desc limit $1', [limit]);
  return r.rows;
}

export async function getSecret(name) {
  if (!pool) return null;
  const r = await pool.query('select value from secrets where name=$1', [name]);
  return r.rows[0]?.value || null;
}

export async function putSecret(name, value) {
  if (!pool) return false;
  const r = await pool.query('insert into secrets (name,value) values ($1,$2) on conflict (name) do nothing', [name, value]);
  return r.rowCount > 0;
}

export async function putSecretForce(name, value) {
  if (!pool) return false;
  await pool.query('insert into secrets (name,value) values ($1,$2) on conflict (name) do update set value=$2', [name, value]);
  return true;
}
