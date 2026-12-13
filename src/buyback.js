import { PublicKey, VersionedTransaction, Transaction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, createBurnCheckedInstruction, NATIVE_MINT, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { connection, feeWallet, SOL_MINT } from './swap.js';
import { recordAirstrike } from './db.js';

const JUP = process.env.JUP_BASE || 'https://lite-api.jup.ag/swap/v1';
const MIN_SOL = Number(process.env.BUYBACK_MIN_SOL || 0.05);
const KEEP_LAMPORTS = 3_000_000n; // gas reserve kept in the fee wallet

async function j(url, init) {
  const r = await fetch(url, init);
  const b = await r.json();
  if (!r.ok || b.error) throw new Error(b.error || `jupiter ${r.status}`);
  return b;
}

async function sendAndConfirm(tx) {
  const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  const bh = await connection.getLatestBlockhash('confirmed');
  await connection.confirmTransaction({ signature: sig, ...bh }, 'confirmed');
  return sig;
}

export async function runBuyback(onStrike) {
  const mint = (process.env.TOKEN_MINT || '').trim();
  if (process.env.BUYBACK_ENABLED !== '1' || !mint) return;
  const kp = feeWallet();
  if (!kp) return;
  const wsolAta = getAssociatedTokenAddressSync(NATIVE_MINT, kp.publicKey);
  const bal = await connection.getTokenAccountBalance(wsolAta).catch(() => null);
  if (!bal) return;
  const raw = BigInt(bal.value.amount);
  if (Number(raw) / 1e9 < MIN_SOL) return;
  const solBal = BigInt(await connection.getBalance(kp.publicKey));
  if (solBal < KEEP_LAMPORTS) { console.warn('[buyback] fee wallet needs gas'); return; }

  // 1. swap the collected wSOL into our token
  const quote = await j(`${JUP}/quote?inputMint=${SOL_MINT}&outputMint=${mint}&amount=${raw}&slippageBps=500&maxAccounts=38`);
  const swap = await j(`${JUP}/swap`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ quoteResponse: quote, userPublicKey: kp.publicKey.toBase58(), wrapAndUnwrapSol: false, dynamicComputeUnitLimit: true, prioritizationFeeLamports: 'auto' }),
  });
  const tx = VersionedTransaction.deserialize(Buffer.from(swap.swapTransaction, 'base64'));
  tx.sign([kp]);
  const swapSig = await sendAndConfirm(tx);

  // 2. burn everything the fee wallet holds of our token
  const mintInfo = await connection.getAccountInfo(new PublicKey(mint));
  const programId = mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const ata = getAssociatedTokenAddressSync(new PublicKey(mint), kp.publicKey, false, programId);
  const tb = await connection.getTokenAccountBalance(ata);
  let burnSig = null;
  const amount = BigInt(tb.value.amount);
  if (amount > 0n) {
    const btx = new Transaction().add(createBurnCheckedInstruction(ata, new PublicKey(mint), kp.publicKey, amount, tb.value.decimals, [], programId));
    btx.feePayer = kp.publicKey;
    btx.recentBlockhash = (await connection.getLatestBlockhash('confirmed')).blockhash;
    btx.sign(kp);
    burnSig = await sendAndConfirm(btx);
  }
  const strike = { signature: swapSig, sol: Number(raw) / 1e9, tokensBurned: Number(tb.value.uiAmount || 0), burnSignature: burnSig };
  await recordAirstrike(strike).catch(() => {});
  console.log('[buyback] airstrike', strike);
  onStrike?.(strike);
}

export function startBuyback(onStrike) {
  const run = () => runBuyback(onStrike).catch((e) => console.error('[buyback]', e.message));
  setTimeout(run, 30_000);
  setInterval(run, Number(process.env.BUYBACK_EVERY_MS || 10 * 60_000));
}
