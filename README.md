# Floodgate Momentum — Pump.fun 6H Paper Sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/prisma-ui/pump-paper-dec15-dec17/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/prisma-ui/pump-paper-dec15-dec17/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot that buys broad-based early momentum on pump.fun, sizes by pool depth, and exits on a take-profit ladder, trailing stop, distribution signal, or time stop.
It rotates through many coins to satisfy the distinct-mint guardrail while keeping each ticket small against fees and slippage.

## Run

Node 22.18 or later, no dependencies. The bot speaks newline-delimited JSON: it reads a hello line then batch messages (events, marks, fills, account) on stdin and replies to every batch with its orders.

```sh
node main.ts
```
