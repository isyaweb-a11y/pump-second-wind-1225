# Second-Wind Ledger

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/isyaweb-a11y/pump-second-wind-1225/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/isyaweb-a11y/pump-second-wind-1225/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A deterministic paper-trading bot for the pump.fun bonding-curve replay
([bounty page](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)).

Most launches die in their first minutes, and most vertical candles are one
wallet painting the tape. What survives is a second wind: a curve that
already holds real SOL, goes quiet or dips, and then draws a broad set of
fresh buyers whose net flow accelerates. This bot keeps a per-coin ledger of
that story — price marks, signed flow, distinct buyers, creator behaviour,
the running high — and only pays for the second wind, never the first spark.

## How it trades

- **Momentum door.** A mature curve (past its first ~2 minutes, at least
  10 SOL of real reserves) with accelerating, broad-based net inflow —
  several distinct buyers, no single wallet dominating — and a price rising
  near its recent high without already going vertical.
- **Dip door.** A curve that once held deep reserves, fell 30–45% from its
  high, and is being bought again decisively. Dip entries start smaller and
  layer in tranches on a further dip or a confirmed rebound, under a much
  lower stake cap than momentum entries.
- **Pyramided sizing.** A modest first ticket, then adds on later batches
  while flow stays positive and price holds above the last add. The
  1%-of-real-reserve reply cap makes one-shot size impossible on young
  curves anyway, so size is earned over time. Exceptional flow earns a
  larger per-coin cap; total exposure is capped to protect drawdown.
- **Exits.** A hard stop on liquidation value, a trailing stop that arms
  only after real profit, a flow-fade exit, a creator-sell exit, and a time
  stop for positions that go nowhere. Curves nearing completion get a wider
  trail and no time stop — the last leg into migration is where the money is.
- **Anti-zero-trade.** If no main entry fires for a long stretch, entry
  thresholds loosen progressively, and a pacing probe keeps round trips
  coming so the 20-coin guardrail is met even in a dead window. The bot
  trades in uptrends, downtrends and flat tape alike, and never re-enters a
  coin it already traded — re-entry was churn, not edge.

## Determinism

No clock, no randomness, no I/O, no network. Iteration is over
insertion-ordered maps fed only by the batch stream, so the two graded
executions produce byte-identical action logs.

## Layout

- `main.ts` — the strategy, written fresh for this bounty.
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` bot shim,
  copied as the kit instructs.

Runs on Node 22.18+ with nothing to install: `node main.ts` speaks the
replay protocol on stdin/stdout.

## License

MIT — see [LICENSE](LICENSE).
