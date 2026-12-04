[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/azizp0549/btc-ledger/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/azizp0549/btc-ledger/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

# BTC Ledger — basket trend bot

An entry for the make.fun competition **"BTC Ledger: Trade 14 Assets, Keep
the Most BTC"** (`u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`).

Paper trading only: start with 1.0 BTC of play money, trade ETH, SOL and
RAY against BTC over 288 fifteen-minute steps. Scored on final BTC times
(1 − worst drawdown). No deposit, no real wallet, no network.

## Run it

```sh
node main.ts
```

Node 22.18+ (the grader runs Node 22.23.4). No dependencies, no build
step — the file is TypeScript that Node runs directly via type stripping.

The bot reads NDJSON candle lines on stdin and writes exactly one JSON
decision line on stdout per input line:

```json
{"asset":"ETH","t":1796000000000,"open":"28000000000000","high":"28100000000000","low":"27900000000000","close":"28050000000000","volume":"0"}
```

→

```json
{"action":"hold"}
```

or `{"action":"buy","pct":34}` / `{"action":"sell","pct":100}`. Prices are
integer decimal strings in pBTC (10^-12 BTC) per whole unit. It exits when
stdin closes.

## How it works

See [STRATEGY.md](STRATEGY.md). In short: hold a basket (one third of
holdings per asset), buy an asset when it prints a fresh 12-hour high
with a positive 24-hour momentum and a risk-adjusted score above 1.0,
sell it in full on a fresh 12-hour low, a momentum rollover, a 5%
trailing stop, or a 5% per-position drawdown guard. The ledger is mirrored
exactly in BigInt pBTC so sizing never exceeds the BTC on hand, and every
decision is a pure function of the candles seen so far (deterministic).

## Practice-window backtest

Backtested with an exact simulator of the ledger against the kit's
practice dataset (2026-12-01T00:15Z – 2026-12-04T00:00Z, 288 steps):

- **Final BTC: 1.0579** (+5.8%)
- **Score: 1.0375 BTC**
- **Worst drawdown: 1.93%**
- **Trades: 5 fills** (4 buys, 1 sell), 0 rejects, 0 malformed lines
- **Deterministic:** two runs give byte-identical decisions, and the same
  decisions under Node 22.23.4 (the grader's version) and Node 24.22.1.
- **Exits cleanly** (code 0), writes one line per input line, no stderr
  from the bot itself.

## Files

- `main.ts` — the bot (entrypoint).
- `STRATEGY.md` — how it decides, the backtest, and what the iterations
  taught.
- `LICENSE` — MIT.
