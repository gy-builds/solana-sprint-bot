# Reserve-Band Climber — Solana Memecoin Paper-Trading Bot

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/gy-builds/solana-sprint-bot/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/gy-builds/solana-sprint-bot/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) bounty on make.fun. It trades 10 SOL of paper money on a replay of pump.fun bonding-curve data. Nothing is traded for real.

## Strategy

A pump.fun curve's price is `virtual_quote / virtual_token` reserves, and the
curve migrates once real SOL passes ~85. Between ~40 and ~70 SOL of real
reserve the curve is in its steepest climb, so this bot only buys curves that
are already deep in that band **and** still climbing fast:

- real SOL reserve in [40, 60], up at least 3 SOL over the last 60 slots;
- net buy flow of at least 8 SOL over the last 60 slots, from at least 6 buys
  by at least 6 distinct wallets;
- price up at least 5% over the window and sitting within 5% of its window high.

It buys up to 3 SOL per position in chunks (each buy capped at 90% of the
harness's 1%-of-real-reserve limit), tops up only while the climb continues,
and sells whole on the first of: real reserve reaching 72 SOL, a 30%
stop-loss, a 40% trailing stop (armed at +10%), or a 20,000-slot time limit.
A small pacer opens 0.02 SOL probe round trips when fills or coins lag the
pace needed for the 20-coin guardrail, and a drawdown brake pauses new
entries while equity sits 25% below its peak.

Deterministic by construction: no clock, no randomness, no environment reads —
the bot is executed twice by the grader and both action logs must match.

## Local result (dev window, kit's own simulator)

Net PnL **+11.17 SOL** on the 24-hour dev window (10 SOL starting capital),
298 fills across 58 coins, max drawdown 17.3%, zero rejected orders.

## Run

The grader runs `node /bot/main.ts` (Node 22+). `main.ts` is the entrypoint,
`strategy.ts` holds the strategy, `vendor/makefun-bot.ts` is the kit's SDK
shim vendored byte for byte. No dependencies, no build step, no network.
