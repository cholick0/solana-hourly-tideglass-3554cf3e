# Tideglass — hourly Solana bars bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) [![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/cholick0/solana-hourly-tideglass-3554cf3e/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) [![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/cholick0/solana-hourly-tideglass-3554cf3e/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript bot for the make.fun `solana-bars-1h` replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF hourly bars, ranked by
Net PnL over the final 72-hour window, must beat buy-and-hold).

## Strategy

Round-trip trading cost (fees, slippage, pool impact) is roughly 25–40 bps,
so the bot trades rarely and in meaningful size:

- **Probe, then regime sizing.** Opens with a diversified 35%-gross probe
  across all symbols (the final window starts with no history), then every
  18 bars sets gross exposure from the market regime: ~95% (top 6) when the
  median symbol trends up with broad participation, 55% mid, 32% flat, and
  ~8% (mostly cash) when breadth collapses.
- **Score.** Each symbol is ranked by blended 3/6/12/24-bar returns, an
  EMA6/EMA18 trend term, a small oversold-dip (mean-reversion) bonus, and a
  volatility penalty. Sizes are score-tilted, vol-damped, capped at 24% of
  equity per symbol; top-ups below 3.5% of equity are skipped as they do
  not cover trading costs.
- **Risk exits hourly.** A 3% stop from average cost and a 2.2% trailing
  stop after a 3% gain run every bar, independent of the slow rotation
  clock. No new symbols are opened late in the 72-bar window.

No clock, randomness, network, or environment reads: two runs over the same
bars produce byte-identical orders.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

`vendor/makefun-bars.ts` is the make.fun bars SDK shim from the bounty kit.
