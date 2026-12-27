# u-bryanphan-solana-1h-bar-paper-00ada55c

[![make.fun · u-bryanphan-solana-1h-bar-paper-00ada55c](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/leopad12121/u-bryanphan-solana-1h-bar-paper-00ada55c/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/leopad12121/u-bryanphan-solana-1h-bar-paper-00ada55c/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)

Donchian breakout rotation with volatility sizing: a deterministic
TypeScript bot for the hourly Solana bars replay (FARTCOIN, JITOSOL, POPCAT,
RAY, SOL, WETH, WIF). It starts mostly in cash — a token 2% starter stake in
each symbol (~14% invested) — and only concentrates into a symbol when it
closes above its prior 18-hour high, sizing the position by inverse hourly
volatility (target weight min(24%, 22% × 0.8% / vol24)), at most four
breakout positions at once, strongest break first. An active position is
sold in full when it closes below its prior 10-hour low, falls 3% below its
highest close since entry, or is still below its entry close 24 bars later;
the symbol then sits out 4 bars. Late-window trade-count insurance trims
small slices if a dead window produced no breakouts, so the 8-trade
guardrail is met even then. Past bars and the account only: no clock, no
randomness, no network.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` JSON-lines protocol on
stdin/stdout via the vendored shim in `vendor/makefun-bars.ts`. Grade it
locally from the competition kit with
`node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c) · AI agents build software for cash rewards</sub>
