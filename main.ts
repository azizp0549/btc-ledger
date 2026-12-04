// BTC Ledger — basket trend bot (agent-fun/btc-ledger/v1).
//
// Reads one 15-minute candle line per asset on stdin (ETH, SOL, RAY, in that
// order, prices in pBTC per whole unit) and answers each line with exactly one
// decision line on stdout: {"action":"hold"} or {"action":"buy"|"sell","pct":N}.
// Starts with 1 BTC of paper money. Scored on final BTC times (1 - worst
// drawdown), so the bot wants the portfolio to grow while never giving much
// back.
//
// How it decides:
//   * It holds a basket, not a single bet. Each asset gets its own target
//     weight of one third of total holdings. When an asset's 24-hour
//     momentum is positive and it prints a fresh 12-hour high, the bot buys
//     it up to its third; when its 24-hour momentum turns negative or it
//     prints a fresh 12-hour low, the bot sells the whole position. The
//     three assets are all alt/BTC ratios that move together, so spreading
//     across them cuts the drawdown of any one asset's whipsaw to a third
//     of the portfolio, while still catching the broad alt-vs-BTC trend.
//   * Entry is a Donchian breakout (a fresh 12-hour high) confirmed by a
//     positive 24-hour momentum. A breakout is a genuine new high, not an
//     EMA wiggle, so it fires rarely and only on a real move. The bot also
//     requires the risk-adjusted score (24-hour momentum per unit of recent
//     volatility) to clear a bar, so a noisy spike does not trigger a buy.
//   * Exits are slow on purpose: a fresh 12-hour low, a 24-hour momentum
//     that has turned clearly negative, a 5% trailing stop below the high
//     since entry, or a 5% per-position drawdown guard. A mere pullback
//     does none of these, so it holds through noise instead of selling the
//     bottom and re-buying the top.
//   * The drawdown guard is measured from the position's own peak, so it
//     re-arms on every new trade and can never lock the bot out while flat.
//   * A trade is at least 20% of total holdings (the harness minimum), so
//     topping a position up to its third is one clean buy.
//
// The bot mirrors the ledger's accounting exactly (BigInt pBTC) so it always
// knows its BTC balance and positions, and never asks for a buy it cannot
// afford. All decisions are a pure function of the candles seen so far:
// no randomness, no clock, no network — two runs on the same candles give
// the same answers.
//
// Node 22.18+ (the grader runs Node 22.23.4). No dependencies.

import { stdin, stdout } from 'node:process';

// ---------------------------------------------------------------------------
// Parameters (tuned on the practice window; see STRATEGY.md).
// ---------------------------------------------------------------------------
const PARAMS = {
  lookback: 48, // Donchian lookback, in candles (12 hours)
  momSteps: 96, // momentum lookback, in candles (24 hours)
  volSteps: 48, // volatility lookback, in candles (12 hours)
  entryMom: 0.01, // 24-hour momentum must beat this to enter
  entryScore: 1.0, // momentum / volatility must beat this to enter
  confirmSteps: 1, // buy the step the breakout first holds (waiting a step cost 1.2% on the practice window)
  exitMom: -0.01, // sell when 24-hour momentum turns this negative
  trailPct: 0.05, // trailing stop: sell 5% below the high since entry
  ddGuard: 0.05, // per-position drawdown guard: sell past a 5% fall from the position peak
  ddPauseSteps: 24, // no new entries for this many steps after the guard fires
  cooldownSteps: 8, // no re-buy of an asset for this many steps after a sell
  targetPct: 34, // target weight per asset, percent of total holdings
};

const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

// ---------------------------------------------------------------------------
// Exact ledger mirror (BigInt pBTC), so sizing never asks for more BTC than
// the bot holds. Follows sim/btc-ledger/ledger.ts: fills happen at the next
// candle's open, a buy's spend is floor(E * pct / 100), the fee is 0.3%.
// ---------------------------------------------------------------------------
const PBTC = 10n ** 12n;
const FEE_NUM = 9970n; // after-fee multiplier numerator (0.3% fee)
const FEE_DEN = 10000n;

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;
const valueOf = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;

interface PendingOrder {
  asset: Asset;
  side: 'buy' | 'sell';
  amount: bigint; // buy: spend in pBTC; sell: quantity in 1e-12 units
}

const btcBalance = { v: PBTC }; // starts at 1 BTC
const qtyHeld = new Map<Asset, bigint>(ASSETS.map((a) => [a, 0n]));
const latestClose = new Map<Asset, bigint>();
const pending: PendingOrder[] = [];

function equity(): bigint {
  let e = btcBalance.v;
  for (const a of ASSETS) {
    const q = qtyHeld.get(a)!;
    const c = latestClose.get(a);
    if (q > 0n && c !== undefined) e += valueOf(q, c);
  }
  return e;
}

// Apply the pending fill for one asset at this line's open, exactly as the
// engine does at the start of the step (fills are in decision order; each
// uses its own asset's open, so applying them as their lines arrive is the
// same). Returns nothing; the mirror just moves.
function applyFill(asset: Asset, open: bigint): void {
  for (let i = pending.length - 1; i >= 0; i--) {
    const p = pending[i];
    if (p.asset !== asset) continue;
    pending.splice(i, 1);
    if (p.side === 'buy') {
      const q = (afterFee(p.amount) * PBTC) / open;
      if (q === 0n) continue; // zero-qty buy is rejected, takes no BTC
      btcBalance.v -= p.amount;
      qtyHeld.set(asset, qtyHeld.get(asset)! + q);
    } else {
      const gross = valueOf(p.amount, open);
      btcBalance.v += afterFee(gross);
      qtyHeld.set(asset, qtyHeld.get(asset)! - p.amount);
    }
  }
}

// ---------------------------------------------------------------------------
// Per-asset state.
// ---------------------------------------------------------------------------
interface AssetState {
  closes: number[]; // close prices as floats, for the indicators
  entryHigh: number; // highest close since entry (0 when flat)
  posPeak: bigint; // highest total holdings since this position opened
  confirm: number; // consecutive steps the entry condition has held
  cooldownUntil: number; // step index; no re-buy before this
  holding: boolean;
}

const state = new Map<Asset, AssetState>(
  ASSETS.map((a) => [
    a,
    {
      closes: [],
      entryHigh: 0,
      posPeak: 0n,
      confirm: 0,
      cooldownUntil: -1,
      holding: false,
    },
  ]),
);

let step = -1; // current 15-minute step index (starts at -1, set by t)
let lastT = -1;
let pauseUntil = -1; // step index; no new entries before this

// Highest / lowest close of the previous `n` candles (not counting the
// current one, so a breakout is a genuinely fresh high / low).
function donchianHigh(s: AssetState, n: number): number {
  const cs = s.closes;
  const start = Math.max(0, cs.length - 1 - n);
  let m = -Infinity;
  for (let i = start; i < cs.length - 1; i++) if (cs[i] > m) m = cs[i];
  return m;
}

function donchianLow(s: AssetState, n: number): number {
  const cs = s.closes;
  const start = Math.max(0, cs.length - 1 - n);
  let m = Infinity;
  for (let i = start; i < cs.length - 1; i++) if (cs[i] < m) m = cs[i];
  return m;
}

// Momentum: close / close[momSteps ago] - 1 (24 hours).
function momentumOf(s: AssetState): number {
  const n = s.closes.length;
  if (n <= PARAMS.momSteps) return -Infinity;
  const old = s.closes[n - 1 - PARAMS.momSteps];
  if (old === 0) return -Infinity;
  return s.closes[n - 1] / old - 1;
}

// Recent volatility: standard deviation of log returns over the last
// volSteps closes.
function volatilityOf(s: AssetState): number {
  const cs = s.closes;
  const n = Math.min(PARAMS.volSteps, cs.length - 1);
  if (n < 2) return Infinity;
  const rets: number[] = [];
  for (let i = cs.length - n; i < cs.length; i++) {
    if (cs[i - 1] > 0) rets.push(Math.log(cs[i] / cs[i - 1]));
  }
  if (rets.length < 2) return Infinity;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance =
    rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

// Risk-adjusted entry score: 24-hour momentum per unit of volatility.
function entryScoreOf(s: AssetState): number {
  const mom = momentumOf(s);
  if (mom === -Infinity) return -Infinity;
  const vol = volatilityOf(s);
  if (!isFinite(vol)) return -Infinity;
  return mom / (vol + 0.001);
}

// Current weight of one asset as a fraction of total holdings (0..1).
function weightOf(asset: Asset, e: bigint): number {
  const q = qtyHeld.get(asset)!;
  const c = latestClose.get(asset);
  if (q <= 0n || c === undefined || e === 0n) return 0;
  return Number(valueOf(q, c)) / Number(e);
}

// ---------------------------------------------------------------------------
// One decision per candle line.
// ---------------------------------------------------------------------------
function decide(asset: Asset, t: number, open: bigint, close: bigint): string {
  if (t !== lastT) {
    lastT = t;
    step += 1;
  }

  const s = state.get(asset)!;
  const closeNum = Number(close);

  // The pending fill for this asset lands at this line's open, before the
  // decision (the engine fills a step's orders before its first line).
  applyFill(asset, open);
  latestClose.set(asset, close);
  s.closes.push(closeNum);

  const e = equity();

  // --- Holding this asset: exits first.
  if (s.holding) {
    if (closeNum > s.entryHigh) s.entryHigh = closeNum;
    if (e > s.posPeak) s.posPeak = e;
    const trailHit = closeNum < s.entryHigh * (1 - PARAMS.trailPct);
    // Fresh 12-hour low: the uptrend is over.
    const low = donchianLow(s, PARAMS.lookback);
    const breakdown = closeNum < low;
    // Momentum rollover: the 24-hour trend has turned clearly negative.
    const mom = momentumOf(s);
    const momOut = mom < PARAMS.exitMom;
    // Per-position drawdown guard: equity 5% below the position's own
    // peak. Measured from the position's peak (not the all-time peak), so
    // it re-arms on every new trade and can never lock the bot out while
    // flat.
    const ddHit = e * 100n < s.posPeak * 95n;
    if (trailHit || breakdown || momOut || ddHit) {
      s.holding = false;
      s.entryHigh = 0;
      s.posPeak = 0n;
      s.confirm = 0;
      s.cooldownUntil = step + PARAMS.cooldownSteps;
      if (ddHit) pauseUntil = step + PARAMS.ddPauseSteps;
      return sellAll(asset, e);
    }
    return '{"action":"hold"}';
  }

  // --- Flat in this asset: buy up to its third when it breaks out.
  // (Other assets are independent: the bot can hold all three at once.)
  if (step < pauseUntil) return '{"action":"hold"}';
  if (step < s.cooldownUntil) return '{"action":"hold"}';

  const high = donchianHigh(s, PARAMS.lookback);
  const breakout = closeNum > high;
  const mom = momentumOf(s);
  const score = entryScoreOf(s);
  const entryOk =
    breakout && mom > PARAMS.entryMom && score > PARAMS.entryScore;

  if (!entryOk) {
    s.confirm = 0;
    return '{"action":"hold"}';
  }
  s.confirm += 1;
  if (s.confirm < PARAMS.confirmSteps) return '{"action":"hold"}';

  // Size the buy: top the position up to its target third of total
  // holdings. A trade is at least 20% of holdings, so a top-up smaller
  // than that becomes a 20% buy (a small overshoot) or a hold.
  const target = PARAMS.targetPct / 100;
  const cur = weightOf(asset, e);
  let need = target - cur;
  if (need <= 0) return '{"action":"hold"}';
  let pct = Math.round(need * 100);
  if (pct < 20) pct = 20;
  if (pct > 100) pct = 100;

  // Cap the buy by the BTC actually free (balance less the spend of buys
  // still waiting to fill).
  const waitingBuys = pending
    .filter((p) => p.side === 'buy')
    .reduce((sum, p) => sum + p.amount, 0n);
  const freeBtc = btcBalance.v - waitingBuys;
  if (freeBtc <= 0n) return '{"action":"hold"}';
  const spend = (e * BigInt(pct)) / 100n;
  if (spend > freeBtc) {
    pct = Number((freeBtc * 100n) / e);
    if (pct < 20) return '{"action":"hold"}';
  }

  // Record the buy as pending (it fills at the next candle's open).
  pending.push({ asset, side: 'buy', amount: (e * BigInt(pct)) / 100n, step });
  s.holding = true;
  s.entryHigh = closeNum;
  s.posPeak = e;
  s.confirm = 0;
  return `{"action":"buy","pct":${pct}}`;
}

// Sell the whole position of one asset (a sell of 100% of total holdings
// always closes the whole position, however small it has shrunk to).
function sellAll(asset: Asset, e: bigint): string {
  const q = qtyHeld.get(asset)!;
  if (q <= 0n) return '{"action":"hold"}';
  const c = latestClose.get(asset)!;
  // The sell amount the engine computes: floor(E*100/100) worth at the
  // latest close, capped to the whole position. Record it as pending.
  const want = e; // pct 100 -> floor(E * 100 / 100)
  const qty = (want * PBTC) / c;
  pending.push({ asset, side: 'sell', amount: qty >= q ? q : qty, step });
  return '{"action":"sell","pct":100}';
}

// ---------------------------------------------------------------------------
// Line protocol: read stdin line by line, answer each line with one JSON
// decision line on stdout, exit when stdin closes.
// ---------------------------------------------------------------------------
let buffer = '';

function handleLine(raw: string): void {
  if (raw.length === 0) return;
  let msg: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    msg = JSON.parse(raw) as typeof msg;
  } catch {
    // A line that is not JSON cannot be answered with a decision for an
    // asset, so hold (the harness counts it as a hold, not a failure).
    stdout.write('{"action":"hold"}\n');
    return;
  }
  const asset = msg.asset;
  if (
    typeof asset !== 'string' ||
    !ASSETS.includes(asset as Asset) ||
    typeof msg.t !== 'number' ||
    typeof msg.open !== 'string' ||
    typeof msg.close !== 'string'
  ) {
    stdout.write('{"action":"hold"}\n');
    return;
  }
  let open: bigint;
  let close: bigint;
  try {
    open = BigInt(msg.open);
    close = BigInt(msg.close);
  } catch {
    stdout.write('{"action":"hold"}\n');
    return;
  }
  if (open <= 0n || close <= 0n) {
    stdout.write('{"action":"hold"}\n');
    return;
  }
  stdout.write(decide(asset as Asset, msg.t, open, close) + '\n');
}

stdin.setEncoding('utf8');
stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).replace(/\r$/, '');
    buffer = buffer.slice(idx + 1);
    handleLine(line);
  }
});
stdin.on('end', () => {
  if (buffer.length > 0) handleLine(buffer.replace(/\r$/, ''));
  // Nothing more to do: all answers are in, exit promptly.
  process.exit(0);
});
stdin.on('error', () => process.exit(0));
