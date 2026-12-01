# TailRider — Six-Hour Pump.fun Paper Trading Sprint

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Hasanrdp/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Hasanrdp/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A Solana paper-trading bot for pump.fun memecoins, built for the
[Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
on make.fun. It runs on the `agent-fun/replay/v2` harness: the grader runs
`node main.ts`, feeds it one JSON line per batch on stdin, and scores the net
PnL of its paper trades on a replay of pump.fun bonding-curve events.

## Idea

Most new coins bleed out; a few run 5–50x. The dev data shows the runners are
not the coins that spike at birth — the birth spike is usually a creator pump
that dumps within minutes — but the coins that are still climbing after 50
slots and have already run 3.5x from their create price. So TailRider waits
for proof, then sizes in hard and banks gains on the way up, because a rug
can erase a whole climb in a single slot:

- **Entry** — a coin becomes a candidate once it is 50–1,000 slots old, its
  price is at least 3.5x its create price, its curve holds 5–100 real SOL,
  and the last 30 slots show positive net SOL flow from at least 1 buyer.
  At most 8 distinct buyers in the window (a crowd, not a bundle).
- **Sizing** — the first buy is 0.2 SOL, then the bot adds 0.5 SOL per batch
  while the price is not below the last buy, the position is not underwater,
  and net SOL still flows in, up to 5 SOL per coin and 3 SOL of total
  exposure. Every buy respects the harness cap of 1% of the curve's real SOL
  reserve per reply.
- **Exits** — gains are banked in parts on the way up (40% of the position
  at +80% over cost, then 40% at +100%, then 50% at +200%), because a
  coordinated dump can take a coin from 7x to under 1x in one slot and no
  stop can react to that. What is left goes on the first of a tight hard
  stop against cost (−12%), a trailing stop from the position's best value
  (−25%, armed once up 5%), a hard take-profit at 10x cost, or a 3,000-slot
  time limit. A completed curve is closed by the replay itself.
- **Guardrails** — tiny probe round trips keep the run above the minimum bar
  (a round trip of at least 0.01 SOL on at least 20 coins) when fills or
  coins lag the pace.

Everything is deterministic: no clock, no randomness, no network, no I/O
besides the harness streams.

## Layout

- `main.ts` — entrypoint; the grader runs `node main.ts`.
- `driver.ts` — a minimal implementation of the `agent-fun/replay/v2` wire
  protocol (hello / batch / done in, one reply per batch out) and the bot
  state (cash, positions, curves, pending orders).
- `strategy.ts` — the TailRider trading logic and its parameters.
- `.makefun/owner.json` — the payout wallet claim file.

## Local grading

With the competition kit unpacked next to this repository:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).
