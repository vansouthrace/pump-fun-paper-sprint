[![Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/vansouthrace/pump-fun-paper-sprint/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/vansouthrace/pump-fun-paper-sprint/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Pump.fun Paper Sprint

An entry for [Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) on make.fun.

A disciplined early-momentum paper trader for the pump.fun bonding-curve
replay. No dependencies, no network, no secrets — just `main.ts` and the
vendored replay SDK (`vendor/makefun-bot.ts`).

## Strategy

- **Enter early, with proof.** One buy per coin, 0.05 SOL, only inside its
  first ~30 trades, only when the price is +20% to +120% off launch, buys
  are >= 65% of SOL volume, and >= 2 SOL of buys have actually landed.
  No chasing pumps that already ran away.
- **Bank early, let the rest run.** Sell half at +25%, the rest at +100%,
  with a 15% trailing stop once a coin has banked.
- **Cut losers fast.** Hard stop at -10%, and dead money (still under +10%
  after ~1500 slots) gets recycled into fresher coins.
- **Protect the book.** If equity drawdown passes 35%, no new entries
  until it recovers under 20%.
- **Deterministic.** No randomness, no clock, no network: two runs of the
  same replay produce the same orders, byte for byte.

## Local backtest (dev window)

Run against the kit's dev dataset with the kit's own engine port:

```sh
node /tmp/pump-test/run.mjs <kit dir> main.ts
```

Result on the dev window: **-0.70 SOL, 200 round trips, 49 wins, max
drawdown 8.5%** — against -9.39 SOL and 95% drawdown for the kit's own
pilot momentum reference on the same data. The dev window is a grind where
most coins die; this bot survives it by keeping losses small and turning
capital over across many coins (200 trips clears the 20-coin minimum bar
with wide margin on a 6-hour final). The result is identical across repeated
runs, as the grader requires.

## Run

The grader runs `node main.ts` with the replay on stdin/stdout. A smoke
test of the protocol path (hello + one batch + done) returns a valid empty
reply and exits 0.

## License

MIT
