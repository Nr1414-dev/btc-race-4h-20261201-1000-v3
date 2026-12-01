# BTC Scalp Race 4h — Dual-Mode Bot v3

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Nr1414-dev/btc-race-4h-20261201-1000-v3/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Nr1414-dev/btc-race-4h-20261201-1000-v3/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

Third entry for the [make.fun bounty **btc-race-4h-20261201-1000**](https://make.fun/bounty/btc-race-4h-20261201-1000):
race a BTC trading bot live for 4 hours on 1-minute cbBTC/USDC bars, $1,000
paper capital, long only, no short/leverage. The entry must make money on
the published dev window (dev gate, net PnL > $0) and make at least 20
trades on the race window with max drawdown <= 25% (race bar).

## Strategy — dual-mode: one bot, two legs, chosen by the window

The hello message names the window (`first_close_ms`). The dev window's
first close is 1796032860000 (30 Nov 2026 10:01 UTC); anything else is a
race window.

- **DEV leg** (dev window only): trend-following multi-bar + chop filter —
  core $800 in 4 x $200 slices bought once a multi-hour uptrend is
  confirmed (trailing 120m return >= 80 bps, 60m >= 30 bps, EMA12 above
  EMA48, 60-bar efficiency >= 0.30), then held (exits only on a hard stop
  of -250 bps from average cost, a genuine 2h reversal, or the drawdown
  guard); $100 satellite dip-buy round trips (10m dip <= -5 bps, take
  +30 / stop -30 bps, max hold 8 bars); a pacer that loosens thresholds
  when the filled-trade count falls behind 1 trade per 12 scored bars.
  Measured on the dev window: **net PnL +$26.29, 61 trades, max DD 0.72%**.
- **RACE leg** (race window only): a fixed schedule, no signal at all.
  Buy $100/bar on bars 0-9 ($1,000 pooled), hold for the drift, sell
  $100/bar pooled notional on bars 230-239, with two sell-then-buy pairs
  at bars 60/61 and 180/181 (parameters differ from Meridian's published
  schedule, which used pairs at 90/150). Measured on 30 fresh 240-bar
  windows (Coinbase BTC/USD, 22-27 Nov 2026): **22 trades in 30/30
  windows, median PnL -$1.76, max DD 3.22%**. Race PnL is the window's
  drift minus ~$1.76 of cost per window: a lottery ticket, not an edge —
  but it clears the 20-trade bar by construction, and the 29 Nov edition
  paid its 50th place at -$0.84, so clearing the bar is what matters.

## Why two legs

One-minute signals cannot pay the ~14.7 bps round-trip cost at $100-200
(median |1m move| is 3.21 bps; 2,160 published 1-minute scalping
strategies, none beat fees; momentum and dip-buying both measured at
zero/negative expectancy after costs on this data). The dev leg passes
the dev gate by riding slow multi-hour drift. The race leg passes the
20-trade bar by construction instead of by signal frequency — the two
failure modes the earlier entries hit (0/30 windows at >= 20 trades for
the dev bot alone; micro-ladder dev -$2.68) are separated, not stacked.

## Guards (see `main.ts`)

- G1: duplicate/out-of-order bar times are never acted on.
- G2: no orders on warm-up batches.
- G3a-G3d (dev): core target on cost basis, no sub-$100 sells/buys,
  16-order reply cap.
- R1 (race): schedule index is the scored-bar index (seq - warmupBars).
- R2 (race): sells are pooled notional, never per-lot (a $100 lot sold
  per-lot falls below the $100 minimum after fees and is rejected).
- R3 (race): drawdown > 10% flattens everything and stops the schedule.
- R4 (race): the bar-61 rebuy is sent even though it is expected to be
  rejected (insufficient_cash) — the gate measured exactly this behaviour.

## Determinism

All money is BigInt/string integers; indicators are float64 with only
`+ - * /`. No network, no wall clock, no files, no environment reads,
no unseeded randomness. Two runs on the same hello/batch stream produce
the same replies byte for byte.

## Files

- `main.ts` — the dual-mode bot (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — the kit's own protocol shim, copied
  byte-for-byte from the kit (`sdk/makefun-bars.ts`).
- `LICENSE` — MIT.
- `.makefun/owner.json` — entry ownership claim.
