# RSI Swing Trader

[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/c/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/aslfahim/btc-race-asl666/rank.svg)](https://make.fun/c/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/aslfahim/btc-race-asl666/reward.svg)](https://make.fun/c/btc-race-4h-20261129-1500)

A trading bot for the [BTC scalp race on 1-minute bars](https://make.fun/c/btc-race-4h-20261129-1500): it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars with $1,000 of paper money.

## Strategy

Two sleeves share one long-only position:

- **Core (profit engine)** — RSI dip-buying with an EMA regime filter and tranche exits. It buys an oversold dip (RSI(7) below 35) only while the price holds above its slow EMA(100) uptrend line, scales in with up to three tranches as the dip deepens, then scales out: a third at +1%, half of the rest at +2%, and the remainder rides a 0.4% trailing stop armed at +0.5%. A 2% stop caps a bad dip.
- **Scalp (trade-count engine)** — small $150 mean-reversion clips that keep the bot trading through flat stretches where the core waits. It buys a shallow dip (RSI(7) below 40) when the price is above its fast EMA(20), and sells the whole clip at +0.2%, on a 0.2% stop, or after 45 bars. After a stop-out it pauses 10 bars before the next clip.

Every decision is made on a bar's close and fills at the next bar's open. The bot is deterministic: plain float64 math on the bars, no clock, no randomness, no network.

## Run locally

```sh
node main.ts
```

It speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout) via the vendored `vendor/makefun-bars.ts` shim. Grade it on the published dev window with the kit's CLI:

```sh
node cli/makefun.mjs grade-local --kit <kitdir> --bot . --driver process
```

## Dev-window result

| Metric | Value |
| --- | --- |
| Net PnL | +$4.12 USDC |
| Trades | 63 |
| Max drawdown | 2.09% |
| Return | +0.41% |

For reference on the same window: buy-and-hold +$6.39 (1 trade, fails the 20-trade bar), rsi-bollinger −$41.12 (20 trades), ema-cross −$91.37 (55 trades).
