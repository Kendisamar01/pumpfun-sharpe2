import rl from 'node:readline';
import fs from 'node:fs';

type Obj = Record<string, unknown>;

interface Hello {
  type: 'hello';
  seed: string;
  capital: { lamports: string };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  fees: { protocol_bps_fallback: number; creator_bps_fallback: number; base_fee_lamports: string; priority_fee_lamports: string };
  latency_slots: number;
}

interface Mark {
  mint: string;
  vt: bigint;
  vq: bigint;
  rt: bigint;
  rq: bigint;
}

interface Tick {
  slot: number;
  price: number;
  sol: number;
  buy: boolean;
}

interface Curve {
  vt: bigint;
  vq: bigint;
  rt: bigint;
  rq: bigint;
  complete: boolean;
}

interface Book {
  created: number;
  complete: boolean;
  trades: Tick[];
  entry: number;
  cooldown: number;
  committed: bigint;
  exiting: boolean;
}

interface Pending {
  mint: string;
  side: 'buy' | 'sell';
  amount: bigint;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  max_slippage_bps: number;
  quote_lamports?: string;
  token_amount?: string;
}

const STAKE = 20_000_000n;
const MIN_BUY = 10_000_000n;
const TP = 0.03;
const SL = -0.02;
const MAX_HOLD = 300;
const COOLDOWN = 100;
const MIN_AGE = 60;
const LOOKBACK = 250;
const DD_MIN = 0.02;
const DD_MAX = 0.2;
const MIN_REAL = 1_000_000_000n;
const MAX_EXPOSURE = 600_000_000n;

let hello: Hello | null = null;
let cash = 0n;
let txFee = 0n;
let feeBps = 125n;
let slot = -1;
let nextId = 1;
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const pending = new Map<string, Pending>();
const books = new Map<string, Book>();
const curves = new Map<string, Curve>();
const dbg = { batches: 0, touched: 0, busy: 0, cooldown: 0, age: 0, ticks: 0, lastbuy: 0, dd: 0, flow: 0, real: 0, size: 0, cash: 0, orders: 0 };

function obj(v: unknown): Obj | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : null;
}

function big(v: unknown): bigint {
  try {
    const n = BigInt(String(v));
    return n >= 0n ? n : 0n;
  } catch {
    return 0n;
  }
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function bookOf(mint: string): Book {
  let b = books.get(mint);
  if (b === undefined) {
    b = { created: -1, complete: false, trades: [], entry: -1, cooldown: -1, committed: 0n, exiting: false };
    books.set(mint, b);
  }
  return b;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function sellValue(m: Mark, tokens: bigint): bigint {
  if (m.vt + tokens <= 0n) return 0n;
  let q = (tokens * m.vq) / (m.vt + tokens);
  if (q > m.rq) q = m.rq;
  const fee = ceilDiv(q * feeBps, 10000n);
  return q > fee ? q - fee - txFee : 0n;
}

function buyCap(m: { rq: bigint }): bigint {
  return (m.rq * BigInt(hello?.caps.max_order_bps_of_real_reserve ?? 100)) / 10000n;
}

function committedCount(): number {
  const set = new Set<string>();
  for (const mint of positions.keys()) set.add(mint);
  for (const p of pending.values()) if (p.side === 'buy') set.add(p.mint);
  return set.size;
}

function exposure(): bigint {
  let total = 0n;
  for (const p of positions.values()) total += p.cost;
  for (const o of pending.values()) if (o.side === 'buy') total += o.amount;
  return total;
}

function handleHello(msg: Obj): void {
  const caps = obj(msg.caps);
  const fees = obj(msg.fees);
  const capital = obj(msg.capital);
  if (caps === null || fees === null || capital === null) return;
  hello = {
    type: 'hello',
    seed: str(msg.seed),
    capital: { lamports: big(capital.lamports).toString() },
    caps: {
      max_open_positions: num(caps.max_open_positions),
      max_order_bps_of_real_reserve: num(caps.max_order_bps_of_real_reserve),
      max_orders_per_batch: num(caps.max_orders_per_batch),
    },
    fees: {
      protocol_bps_fallback: num(fees.protocol_bps_fallback),
      creator_bps_fallback: num(fees.creator_fee_basis_points ?? fees.creator_bps_fallback),
      base_fee_lamports: big(fees.base_fee_lamports).toString(),
      priority_fee_lamports: big(fees.priority_fee_lamports).toString(),
    },
    latency_slots: num(msg.latency_slots),
  };
  cash = big(capital.lamports);
  txFee = big(fees.base_fee_lamports) + big(fees.priority_fee_lamports);
  feeBps = BigInt(hello.fees.protocol_bps_fallback + hello.fees.creator_bps_fallback);
}

function absorbFills(raw: unknown): void {
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    const f = obj(item);
    if (f === null) continue;
    const id = str(f.client_id);
    if (id.length > 0) pending.delete(id);
    if (str(f.status) !== 'filled') continue;
    const b = bookOf(str(f.mint));
    if (str(f.side) === 'sell') {
      if (f.client_id !== undefined && !positions.has(str(f.mint))) {
        b.cooldown = slot + COOLDOWN;
        b.committed = 0n;
        b.exiting = false;
        b.entry = -1;
      }
    } else {
      b.committed = 0n;
      b.entry = slot;
      b.exiting = false;
    }
  }
}

function absorbAccount(raw: unknown): void {
  const a = obj(raw);
  if (a === null) return;
  cash = big(a.cash_lamports);
  positions.clear();
  if (!Array.isArray(a.positions)) return;
  for (const item of a.positions) {
    const p = obj(item);
    if (p === null) continue;
    const mint = str(p.mint);
    const tokens = big(p.token_amount);
    if (mint.length === 0 || tokens === 0n) continue;
    positions.set(mint, { tokens, cost: big(p.cost_lamports) });
  }
}

function absorbMarks(raw: unknown): Map<string, Mark> {
  const out = new Map<string, Mark>();
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    const m = obj(item);
    if (m === null) continue;
    const mint = str(m.mint);
    if (mint.length === 0) continue;
    const curve: Curve = {
      vt: big(m.virtual_token_reserves),
      vq: big(m.virtual_quote_reserves),
      rt: big(m.real_token_reserves),
      rq: big(m.real_quote_reserves),
      complete: false,
    };
    out.set(mint, { mint, ...curve });
    const old = curves.get(mint);
    if (old !== undefined) curve.complete = old.complete;
    curves.set(mint, curve);
  }
  return out;
}

function absorbEvents(raw: unknown): string[] {
  const touched: string[] = [];
  if (!Array.isArray(raw)) return touched;
  for (const item of raw) {
    const e = obj(item);
    if (e === null) continue;
    const kind = str(e.event);
    const mint = str(e.mint);
    if (mint.length === 0) continue;
    const b = bookOf(mint);
    if (kind === 'CreateEvent') {
      b.created = num(e.slot);
      curves.set(mint, {
        vt: big(e.virtual_token_reserves),
        vq: big(e.virtual_quote_reserves),
        rt: big(e.real_token_reserves),
        rq: 0n,
        complete: false,
      });
      continue;
    }
    if (kind === 'CompleteEvent') {
      b.complete = true;
      b.cooldown = Number.MAX_SAFE_INTEGER;
      const c = curves.get(mint);
      if (c !== undefined) c.complete = true;
      continue;
    }
    if (kind !== 'TradeEvent') continue;
    const vt = big(e.virtual_token_reserves);
    const vq = big(e.virtual_quote_reserves);
    curves.set(mint, {
      vt,
      vq,
      rt: big(e.real_token_reserves),
      rq: big(e.real_quote_reserves),
      complete: false,
    });
    const price = vt > 0n ? Number(vq) / Number(vt) : 0;
    const sol = Number(big(e.sol_amount));
    b.trades.push({ slot: num(e.slot), price, sol, buy: e.is_buy === true });
    if (b.trades.length > LOOKBACK) b.trades.splice(0, b.trades.length - LOOKBACK);
    if (!touched.includes(mint)) touched.push(mint);
  }
  return touched;
}

function decide(marks: Map<string, Mark>, touched: string[]): Order[] {
  const orders: Order[] = [];
  if (hello === null) return orders;
  const maxOrders = Math.max(0, Math.min(hello.caps.max_orders_per_batch, 16));
  let free = cash - txFee * BigInt(pending.size);
  for (const p of pending.values()) if (p.side === 'buy') free -= p.amount;

  const held = [...positions.keys()].sort();
  for (const mint of held) {
    if (orders.length >= maxOrders) break;
    const b = books.get(mint);
    const h = positions.get(mint);
    const mark = marks.get(mint);
    if (b === undefined || h === undefined || mark === undefined || b.complete || b.exiting) continue;
    let busy = false;
    for (const p of pending.values()) if (p.mint === mint) busy = true;
    if (busy) continue;
    const value = sellValue(mark, h.tokens);
    const gain = h.cost > 0n ? Number(value - h.cost) / Number(h.cost) : 0;
    const age = b.entry >= 0 ? slot - b.entry : 999;
    const tiny = value < txFee * 3n;
    if (gain >= TP || (gain <= SL && age > 20) || age >= MAX_HOLD || tiny) {
      orders.push({ side: 'sell', client_id: `c${nextId++}`, mint, token_amount: h.tokens.toString(), max_slippage_bps: 10000 });
      b.exiting = true;
    }
  }

  let open = committedCount();
  let spent = exposure();
  let entries = 0;
  for (const mint of touched) {
    if (orders.length >= maxOrders || entries >= 2) break;
    if (open >= hello.caps.max_open_positions) break;
    if (positions.has(mint) || pending.has(mint)) continue;
    let busy = false;
    for (const p of pending.values()) if (p.mint === mint) busy = true;
    if (busy) { dbg.busy++; continue; }
    const b = books.get(mint);
    const curve = curves.get(mint);
    if (b === undefined || curve === undefined || b.complete || curve.complete || slot < b.cooldown) { dbg.cooldown++; continue; }
    if (b.created >= 0 && slot - b.created < MIN_AGE) { dbg.age++; continue; }
    if (b.trades.length < 6) { dbg.ticks++; continue; }
    const ticks = b.trades;
    const last = ticks[ticks.length - 1]!;
    if (!last.buy) { dbg.lastbuy++; continue; }
    let high = 0;
    for (const t of ticks) {
      if (slot - t.slot > LOOKBACK * 4) continue;
      if (t.price > high) high = t.price;
    }
    if (high <= 0 || last.price <= 0) { dbg.dd++; continue; }
    const dd = 1 - last.price / high;
    if (dd < DD_MIN || dd > DD_MAX) { dbg.dd++; continue; }
    let buys = 0;
    let net = 0;
    for (let i = Math.max(0, ticks.length - 6); i < ticks.length; i++) {
      const t = ticks[i]!;
      if (t.buy) {
        buys++;
        net += t.sol;
      } else net -= t.sol;
    }
    if (buys < 3 || net < 0) { dbg.flow++; continue; }
    if (curve.rq < MIN_REAL) { dbg.real++; continue; }
    let amount = STAKE;
    const cap = (buyCap(curve) * 95n) / 100n;
    if (amount > cap) amount = cap;
    if (amount < MIN_BUY || amount > MAX_EXPOSURE - spent) { dbg.size++; continue; }
    if (free < amount + txFee) { dbg.cash++; continue; }
    dbg.orders++;
    orders.push({ side: 'buy', client_id: `c${nextId++}`, mint, quote_lamports: amount.toString(), max_slippage_bps: 10000 });
    free -= amount + txFee;
    spent += amount;
    open++;
    entries++;
    b.committed = amount;
    b.entry = slot;
  }
  return orders;
}

function handleBatch(msg: Obj): void {
  if (hello === null) return;
  slot = num(msg.slot);
  dbg.batches++;
  absorbFills(msg.fills);
  absorbAccount(msg.account);
  const marks = absorbMarks(msg.marks);
  const touched = absorbEvents(msg.events);
  dbg.touched += touched.length;
  const orders = decide(marks, touched);
  for (const order of orders) {
    pending.set(order.client_id, {
      mint: order.mint,
      side: order.side,
      amount: order.side === 'buy' ? big(order.quote_lamports) : 0n,
    });
  }
  process.stdout.write(`${JSON.stringify({ type: 'reply', seq: num(msg.seq), orders })}\n`);
}

async function run(): Promise<void> {
  const input = rl.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let seenHello = false;
  for await (const line of input) {
    if (line.trim().length === 0) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    const m = obj(msg);
    if (m === null) continue;
    const type = str(m.type);
    if (type === 'hello') {
      if (seenHello) continue;
      handleHello(m);
      seenHello = true;
    } else if (type === 'batch') {
      if (!seenHello) continue;
      try {
        handleBatch(m);
      } catch {
        process.stdout.write(`${JSON.stringify({ type: 'reply', seq: num(m.seq), orders: [] })}\n`);
      }
    } else if (type === 'done') {
      fs.writeFileSync('/workspace/makefun/sharpe/repo/out/debug.json', JSON.stringify(dbg));
      break;
    }
  }
  input.close();
}

await run();
