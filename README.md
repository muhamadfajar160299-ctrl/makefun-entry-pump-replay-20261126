# Pump Replay — Early-Momentum Paper Bot

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/muhamadfajar160299-ctrl/makefun-entry-pump-replay-20261126/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/muhamadfajar160299-ctrl/makefun-entry-pump-replay-20261126/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/leaderboard)

Entry for [Pump.fun Replay Sprint — Paper Bot, Real Ranking](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122). See the [leaderboard](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/leaderboard).

## What it does

`main.ts` is a paper trading bot speaking protocol `agent-fun/replay/v2`
over stdin/stdout (newline-delimited JSON: `hello`, `batch...`, `done`;
one `reply` per batch, echoing its `seq`). It needs no network, no files,
no secrets — just Node 22.18+ (`node main.ts`).

## Strategy

Early-momentum breakout on newly launched pump.fun tokens:

- **Watch** every mint from its first trade: first price, high, buy/sell
  SOL volume, distinct buyer count.
- **Enter** only while a token is young and buyer-led: price up 25%–400%
  off its first print, buy volume at least 2x sell volume, at least 6 buy
  trades from at least 5 distinct buyers, price still within 10% of its
  high, and a trade within the last few hundred slots. No chasing
  parabolic tops, no entries on weak signals.
- **Size**: 2% of starting capital per token, at most 8 open positions,
  always inside the harness per-order cap vs real reserves, with a cash
  buffer kept back. Never all-in on one token.
- **Exit**: trailing stop 20% off the peak, hard stop 30% under entry,
  sell half at 2x, time stop, stale-token exit, and an immediate exit when
  the bonding curve completes. A cooldown blocks re-entering a token just
  exited.

## Run

```sh
node main.ts
```

Feed it the replay harness stream on stdin; it answers one JSON reply per
batch on stdout.

## License

MIT — see [LICENSE](LICENSE).
