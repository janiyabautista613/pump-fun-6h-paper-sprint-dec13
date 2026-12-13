# Pump.fun 6h Paper Sprint — Distributed Rocket Sniper

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/janiyabautista613/pump-fun-6h-paper-sprint-dec13/rank.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/janiyabautista613/pump-fun-6h-paper-sprint-dec13/reward.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the make.fun pump.fun replay sprint
(`agent-fun/replay/v2`): 10 SOL of paper capital, at most 5 open positions,
orders capped at 1% of a coin's real SOL reserve per batch, 2-slot latency,
~1.25% curve fees per side. It must beat holding cash and clear the
guardrails (round trips of at least 0.01 SOL on at least 20 coins, maximum
drawdown at most 50%).

## Strategy

Studying the dev window, most launch shapes lose money at the earliest price
a batch-driven bot can act on: generic momentum chasing buys local tops and
bleeds the ~2.5% round-trip fees. The one shape with a clearly positive
forward mean is a **distributed rocket**: a coin whose real reserve reaches
~22+ SOL within its first ~60 slots, with no single buy over ~5 SOL and at
least 6 distinct buyers. That reads as broad organic demand rather than a
one-wallet bundle about to dump, and it is the shape that most often keeps
running toward bonding-curve completion (~85 SOL real reserve).

Two sleeves:

1. **Rocket sleeve** — enter qualifying rockets and accumulate up to 2.2 SOL
   over the next ~40 slots (the 1%-of-reserve cap forces building a position
   over several batches), adding only while price holds within 10% of first
   entry. Exit on a 28% trailing stop from peak price, a −16% value stop, a
   stale timeout, or when real reserve nears completion (≥78 SOL, lock in
   before migration). No take-profit cap: the edge is the right tail, so
   winners run.
2. **Filler sleeve** — rockets alone are too rare in 6 hours to clear the
   20-coin round-trip guardrail, so the bot also makes up to 22 tiny
   0.03 SOL trades on fast young coins (real reserve ≥8 SOL within 50
   slots), with a 15% trail and a 1,200-slot time stop, never occupying
   more than 3 of the 5 position slots.

The bot is deterministic: no clock, no randomness, no environment reads —
decisions come only from slot numbers and curve reserves in the
hello/batch stream. `vendor/makefun-bot.ts` is the kit's SDK shim, copied
unchanged; all strategy logic is in `main.ts`.

## Dev result

Local grade on the kit's dev window (`grade-local --driver process`):
**net PnL +15.01 SOL** on 10 SOL capital, 42 round trips over 42 coins,
win rate 0.40, max drawdown 0.36, guardrails met. The top 3 coins made
61% of the gains; without them net PnL is still +1.31 SOL. (Dev is one
sample; the final is a fresh 6-hour window, so this is evidence of an
edge, not a forecast.)

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
