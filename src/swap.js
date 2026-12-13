import { Connection, PublicKey, VersionedTransaction, Keypair } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, NATIVE_MINT } from '@solana/spl-token';
import bs58 from 'bs58';

export const SOL_MINT = NATIVE_MINT.toBase58();
const JUP = process.env.JUP_BASE || 'https://lite-api.jup.ag/swap/v1';
export const FEE_BPS = Number(process.env.PLATFORM_FEE_BPS || 50);
export const connection = new Connection(process.env.RPC_URL || 'https://api.mainnet-beta.solana.com', 'confirmed');

let feeKp = null;
export function feeWallet() { return feeKp; }

// Fee wallet: from FEE_WALLET_SECRET if set, otherwise generated once and kept in the database.
export async function initFeeWallet() {
  const { getSecret, putSecret } = await import('./db.js');
  const raw = process.env.FEE_WALLET_SECRET || (await getSecret('fee_wallet').catch(() => null));
  if (raw) {
    try {
      const bytes = raw.trim().startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw.trim());
      feeKp = Keypair.fromSecretKey(bytes);
    } catch { console.error('[fee] stored fee wallet unreadable'); }
  } else {
    const kp = Keypair.generate();
    if (await putSecret('fee_wallet', bs58.encode(kp.secretKey)).catch(() => false)) feeKp = kp;
  }
  if (feeKp) console.log('[fee] fee wallet', feeKp.publicKey.toBase58());
  return feeKp;
}

// Create the fee wallet's wSOL account once it holds enough SOL to pay rent and gas.
export async function ensureFeeAta() {
  const kp = feeKp; if (!kp) return;
  const { createAssociatedTokenAccountIdempotentInstruction } = await import('@solana/spl-token');
  const { Transaction } = await import('@solana/web3.js');
  const ata = getAssociatedTokenAddressSync(NATIVE_MINT, kp.publicKey);
  if (await connection.getAccountInfo(ata)) return;
  const bal = await connection.getBalance(kp.publicKey);
  if (bal < 2_500_000) return;
  const tx = new Transaction().add(createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, ata, kp.publicKey, NATIVE_MINT));
  tx.feePayer = kp.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash('confirmed')).blockhash;
  tx.sign(kp);
  const sig = await connection.sendRawTransaction(tx.serialize());
  console.log('[fee] created wSOL fee account', ata.toBase58(), sig);
  feeAtaReady = { at: 0, ok: false, ata: null };
}

let feeAtaReady = { at: 0, ok: false, ata: null };
export async function feeAccount() {
  const kp = feeWallet();
  if (!kp) return null;
  if (Date.now() - feeAtaReady.at < 60_000) return feeAtaReady.ok ? feeAtaReady.ata : null;
  const ata = getAssociatedTokenAddressSync(NATIVE_MINT, kp.publicKey);
  const info = await connection.getAccountInfo(ata).catch(() => null);
  feeAtaReady = { at: Date.now(), ok: !!info, ata: ata.toBase58() };
  return info ? ata.toBase58() : null;
}

async function j(url, init) {
  const r = await fetch(url, init);
  const t = await r.text();
  let body; try { body = JSON.parse(t); } catch { body = { error: t.slice(0, 200) }; }
  if (!r.ok || body.error) throw new Error(body.error || body.message || `jupiter ${r.status}`);
  return body;
}

export async function getDecimals(mint) {
  const info = await connection.getParsedAccountInfo(new PublicKey(mint));
  const d = info.value?.data?.parsed?.info?.decimals;
  if (d == null) throw new Error('mint not found');
  return d;
}

/**
 * Build a Phantom-ready swap. side=buy spends SOL, side=sell spends the coin.
 * amount is a UI amount (SOL for buys, tokens for sells).
 */
export async function buildSwap({ mint, side, amount, wallet, slippageBps = 300 }) {
  const user = new PublicKey(wallet);
  const inputMint = side === 'buy' ? SOL_MINT : mint;
  const outputMint = side === 'buy' ? mint : SOL_MINT;
  const decimals = side === 'buy' ? 9 : await getDecimals(mint);
  const raw = BigInt(Math.floor(Number(amount) * 10 ** decimals));
  if (raw <= 0n) throw new Error('amount too small');
  if (side === 'buy') {
    const lamports = BigInt(await connection.getBalance(user));
    if (lamports < raw + 4_000_000n) throw new Error('not enough SOL for this deployment (keep about 0.004 SOL for fees)');
  }

  const fee = await feeAccount().catch(() => null);
  const params = new URLSearchParams({
    inputMint, outputMint, amount: raw.toString(),
    slippageBps: String(Math.min(Math.max(Number(slippageBps) || 300, 50), 2500)),
    maxAccounts: '38', restrictIntermediateTokens: 'true',
  });
  if (fee) params.set('platformFeeBps', String(FEE_BPS));
  const quote = await j(`${JUP}/quote?${params}`);

  const swap = await j(`${JUP}/swap`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey: user.toBase58(),
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: 2_000_000, priorityLevel: 'high' } },
      ...(fee ? { feeAccount: fee } : {}),
    }),
  });

  const bytes = Buffer.from(swap.swapTransaction, 'base64');
  if (bytes.length > 1232) throw new Error('route too large, try a smaller amount');
  const tx = VersionedTransaction.deserialize(bytes);

  // Phantom must be able to simulate it: run the same check before handing it over.
  const sim = await connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: 'processed' });
  if (sim.value.err) {
    const logs = (sim.value.logs || []).slice(-4).join(' | ');
    const msg = /insufficient (lamports|funds)/i.test(logs) ? 'not enough balance for this deployment' : 'route failed simulation, try again';
    const err = new Error(msg); err.detail = logs; throw err;
  }

  return {
    tx: swap.swapTransaction,
    size: bytes.length,
    lastValidBlockHeight: swap.lastValidBlockHeight,
    quote: {
      inAmount: quote.inAmount, outAmount: quote.outAmount, minOut: quote.otherAmountThreshold,
      priceImpactPct: Number(quote.priceImpactPct || 0), route: quote.routePlan?.map((r) => r.swapInfo?.label).filter(Boolean),
      feeBps: fee ? FEE_BPS : 0, inDecimals: side === 'buy' ? 9 : decimals, outDecimals: side === 'buy' ? null : 9,
    },
  };
}

export async function quoteOnly({ mint, side, amount }) {
  const inputMint = side === 'buy' ? SOL_MINT : mint;
  const outputMint = side === 'buy' ? mint : SOL_MINT;
  const decimals = side === 'buy' ? 9 : await getDecimals(mint);
  const raw = BigInt(Math.floor(Number(amount) * 10 ** decimals));
  const q = await j(`${JUP}/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${raw}&slippageBps=300&maxAccounts=38`);
  return { outAmount: q.outAmount, priceImpactPct: Number(q.priceImpactPct || 0) };
}
