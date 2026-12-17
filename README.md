# Free Solana Hourly Bars Sprint — mean-reversion bot

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Zikri167/makefun-solana-bars-e325f39e/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Zikri167/makefun-solana-bars-e325f39e/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard)

Entry for the make.fun bounty
[Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e),
trading hourly bars over a seven-symbol Solana-ecosystem universe with
10,000 USDC of paper capital.

## Strategy

Sharp short-term drops tend to bounce, so the bot buys weakness rather than
chasing strength:

- Every 6 traded bars it ranks all symbols by their 6-bar return, most
  negative first, and buys fallers down more than 2% that it does not
  already hold — at most 4 open positions, 23% of equity each (inside the
  25% per-symbol weight cap), and only while equity drawdown from its peak
  is at most 15%.
- Each position exits on whichever comes first: +3.5% take-profit or -6%
  stop-loss versus its fee-inclusive average entry, 24 bars of age, or a
  12-bar return turning positive after at least 6 bars held.
- A guard sleeve keeps the entry inside the minimum-trades guardrail: if
  fewer than 8 trades have filled by bar 54 of a short window, a 600 USDC
  sleeve rotates in and out every other bar until the minimum is met, and
  is always flat again by bar 68.

The bot is deterministic (no clock, randomness, environment, or network)
and speaks the bars-replay protocol through the vendored SDK shim in
`vendor/makefun-bars.ts`. `main.ts` is erasable TypeScript and runs as-is
under Node 22.
