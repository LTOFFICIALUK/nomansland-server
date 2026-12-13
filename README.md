# nomansland-server

Live battle engine for nomansland.fun. Every Solana memecoin gets a battlefield: buys deploy bulls, sells deploy bears, the front line is price inside a +/-8% round band.

- Trades: GeckoTerminal pool trades (shared 24 calls/min budget)
- Trading: Jupiter swap v1, simulated before it is handed to Phantom, platform fee to the fee wallet's wSOL account
- Buyback: fee wSOL buys TOKEN_MINT and burns it (BUYBACK_ENABLED=1)

Env: PORT, DATABASE_URL, RPC_URL, TOKEN_MINT, FEE_WALLET_SECRET, PLATFORM_FEE_BPS, BUYBACK_ENABLED, BUYBACK_MIN_SOL
