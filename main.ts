// Hourly Solana bot: diversified trend + dip allocation across the seven
// assets, long only, capped at the 25% per-asset weight limit.
//
// The final window is 72 forward hourly bars, so the bot does not fit a
// schedule to the dev window. Instead it scores every asset each bar on
// (a) trend: EMA12 above EMA48, (b) 24h momentum, (c) dip depth below
// the 48h high while the trend is still up. Capital is spread over the
// positive-scoring assets in proportion to score, total exposure scales
// with breadth (how many assets are in an uptrend), and rebalancing has
// a 3%-of-equity deadband so fees (10 bps + slippage) do not churn the
// book on noise. When nothing trends, the bot sits in cash, which is
// what beats buy-and-hold in a falling final window; when breadth is
// strong it is fully invested in the leaders, which is what keeps up
// in a rising one.

import * as readline from "node:readline";

type Bar = { symbol: string; o: string; h: string; l: string; c: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Hello = {
  type: "hello";
  symbols: { symbol: string; price_scale: number; qty_scale: number }[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_weight_bps: number; max_orders_per_bar: number };
};
type Batch = {
  type: "batch";
  seq: number;
  bars: Bar[];
  account: {
    cash_quote_units: string;
    equity_quote_units: string;
    positions: Position[];
  };
};

const history = new Map<string, number[]>();
const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
let quoteScale = 6;
let maxWeight = 0.25;
let orderSeq = 0;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function scoreAsset(closes: number[]): number {
  const n = closes.length;
  if (n < 8) return 0;
  const last = closes[n - 1];
  const fast = ema(closes.slice(-36), 12);
  const slow = ema(closes.slice(-96), 48);
  const trend = (fast - slow) / slow; // signed trend strength
  const lookback = Math.min(24, n - 1);
  const momentum = last / closes[n - 1 - lookback] - 1;
  const window = closes.slice(-48);
  const high = Math.max(...window);
  const dip = high > 0 ? (high - last) / high : 0;
  // Volatility-normalised-ish score: trend and momentum count in full,
  // a dip only counts while the trend is up (buy the pullback, not the
  // falling knife), and a deep dip in a downtrend is penalised.
  // 24h momentum mostly chases noise at this horizon; the EMA trend
  // spread is the signal, momentum only a tie-breaker.
  let score = trend * 6 + momentum * 0.3;
  if (trend > 0) score += Math.min(dip, 0.12) * 0.6;
  else score -= Math.min(dip, 0.2) * 0.8;
  return score;
}

function targetWeights(): Map<string, number> {
  const scores = new Map<string, number>();
  let breadth = 0;
  let total = 0;
  for (const [symbol, closes] of history) {
    const s = scoreAsset(closes);
    scores.set(symbol, s);
    if (s > 0) {
      breadth++;
      total += s;
    }
  }
  const weights = new Map<string, number>();
  if (total <= 0 || breadth === 0) return weights;
  // Exposure: 25% with a single leader, rising to 100% at 6 leaders.
  const exposure = Math.min(1, 0.25 + 0.15 * (breadth - 1));
  for (const [symbol, s] of scores) {
    if (s <= 0) continue;
    weights.set(symbol, Math.min(maxWeight, (exposure * s) / total));
  }
  return weights;
}

function handleBatch(batch: Batch): object[] {
  const prices = new Map<string, number>();
  for (const bar of batch.bars) {
    const scale = priceScale.get(bar.symbol) ?? 6;
    const close = Number(bar.c) / 10 ** scale;
    prices.set(bar.symbol, close);
    const closes = history.get(bar.symbol) ?? [];
    closes.push(close);
    if (closes.length > 240) closes.shift();
    history.set(bar.symbol, closes);
  }
  const equity = Number(batch.account.equity_quote_units) / 10 ** quoteScale;
  if (!(equity > 0)) return [];
  const held = new Map<string, number>();
  const heldQty = new Map<string, number>();
  for (const pos of batch.account.positions) {
    const qty = Number(pos.qty) / 10 ** (qtyScale.get(pos.symbol) ?? 6);
    heldQty.set(pos.symbol, qty);
    held.set(pos.symbol, qty * (prices.get(pos.symbol) ?? 0));
  }
  const targets = targetWeights();
  const orders: object[] = [];
  const symbols = new Set([...targets.keys(), ...held.keys()]);
  for (const symbol of symbols) {
    const targetValue = (targets.get(symbol) ?? 0) * equity;
    const currentValue = held.get(symbol) ?? 0;
    const delta = targetValue - currentValue;
    if (Math.abs(delta) < 0.01 * equity) continue; // deadband vs fees
    if (Math.abs(delta) < 1) continue; // min notional 1 USDC
    if (delta > 0) {
      orders.push({
        side: "buy",
        client_id: `o${orderSeq++}`,
        symbol,
        notional_quote_units: String(
          Math.round(delta * 10 ** quoteScale),
        ),
        max_slippage_bps: 50,
      });
    } else if (currentValue > 0) {
      // Sells are sized in quantity: sell the fraction of the position
      // that the target weight no longer wants.
      const fraction = Math.min(1, -delta / currentValue);
      const qty = Math.floor(
        (heldQty.get(symbol) ?? 0) * fraction *
          10 ** (qtyScale.get(symbol) ?? 6),
      );
      if (qty <= 0) continue;
      orders.push({
        side: "sell",
        client_id: `o${orderSeq++}`,
        symbol,
        qty: String(qty),
        max_slippage_bps: 50,
      });
    }
    if (orders.length >= 16) break;
  }
  return orders;
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    const hello = msg as Hello;
    quoteScale = hello.capital.quote_scale;
    maxWeight = (hello.caps.max_weight_bps ?? 2500) / 10000;
    for (const s of hello.symbols) {
      priceScale.set(s.symbol, s.price_scale);
      qtyScale.set(s.symbol, s.qty_scale);
    }
  } else if (msg.type === "batch") {
    const orders = handleBatch(msg as Batch);
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
    );
  }
});
