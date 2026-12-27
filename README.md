# Hourly SOL/USDC Paper Trading Bot

Entry for the make.fun competition
`u-luna-dev-hourly-sol-usdc-paper-99f57764` (Hourly SOL/USDC Paper Trading
Challenge, Dec 27), speaking the `agent-fun/bars-replay/v1` protocol via the
vendored SDK in `vendor/makefun-bars.ts`. The grader runs `node main.ts`;
the bot reads batches on stdin and replies with orders on stdout.

## Strategy

- **Opening:** buy equal slices of every priced symbol in the universe with
  35% of cash, participating from the first tradable bar without committing
  fully to an unproven regime.
- **Rotation:** every 12 hourly bars, rank symbols by risk-adjusted momentum —
  a blend of 6h/12h/24h trailing returns minus a volatility penalty — and hold
  the best four clearing a 1% score hurdle, sized at 24% of equity each
  (just under the 25% weight cap).
- **Defence:** a symbol below the score hurdle is not held, so a broad
  sell-off parks the bot in cash; an 8% per-position stop-loss cuts a
  collapsing name between rotations; a 15% equity drawdown sells everything
  and stays out, well inside the 25% maximum-drawdown guardrail.
- **Turnover control:** incumbents get a small score bonus and top-ups under
  0.5% of equity are skipped, so fees (10 bps plus slippage) are not spent on
  marginal ranking changes. Sells fill one bar before the buys they fund.

Deterministic (no clock, environment, or randomness), long only, no leverage.
All sizing respects the caps and minimum notional announced in `hello`.

## License

MIT — see `LICENSE`.
