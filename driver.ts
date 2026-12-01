// Minimal driver for the agent-fun/replay/v2 wire protocol.
//
// The harness talks newline-delimited JSON on stdin: one `hello`, then `batch` messages,
// then a `done`. This driver answers every batch with exactly one `reply` line on stdout
// echoing the batch's seq and carrying the strategy's orders, then exits on `done`.
//
// The bot's whole view of the run lives in BotState: the hello config (capital, caps,
// latency, fees), the cash and positions the harness reports each batch, the curves
// (reserves, kept current from marks and events), and the orders sent but not yet
// reported in a fill (pending). All money is bigint lamports on the wire; the strategy
// works in SOL where that reads better.
//
// Deterministic: one reply per batch, client ids o1, o2, ... in send order, no clock,
// no randomness, no I/O besides the two streams.

import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

export const PROTOCOL = 'agent-fun/replay/v2';
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS = 10_000n;

export type U64 = string;
export type Pubkey = string;

export interface Hello {
  type: 'hello';
  protocol: typeof PROTOCOL;
  seed: U64;
  universe: {
    program: string;
    quote: 'SOL';
    mayhem: 'excluded';
    exclude_cashback: true;
    sample: { hash: 'sha256'; modulus: number; residue: number };
  };
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: false;
    leverage: false;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

export interface TradeEvent {
  event: 'TradeEvent';
  mint: Pubkey;
  sol_amount: U64;
  token_amount: U64;
  is_buy: boolean;
  user: Pubkey;
  timestamp: string;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_sol_reserves: U64;
  real_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_quote_reserves: U64;
  creator: Pubkey;
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
  [key: string]: unknown;
}

export interface CreateEvent {
  event: 'CreateEvent';
  name: string;
  symbol: string;
  uri: string;
  mint: Pubkey;
  bonding_curve: Pubkey;
  user: Pubkey;
  creator: Pubkey;
  timestamp: string;
  virtual_token_reserves: U64;
  virtual_sol_reserves: U64;
  real_token_reserves: U64;
  token_total_supply: U64;
  token_program: Pubkey;
  is_mayhem_mode: boolean;
  is_cashback_enabled: boolean;
  quote_mint: Pubkey;
  virtual_quote_reserves: U64;
  creator_fee_bps: U64;
  is_holder_reward: boolean;
  depth: number;
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
  [key: string]: unknown;
}

export interface CompleteEvent {
  event: 'CompleteEvent';
  user: Pubkey;
  mint: Pubkey;
  bonding_curve: Pubkey;
  timestamp: string;
  quote_mint: Pubkey;
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
  [key: string]: unknown;
}

export type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

export interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

export interface Fill {
  client_id: string;
  mint: Pubkey;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

export interface Holding {
  mint: Pubkey;
  token_amount: U64;
  cost_lamports: U64;
}

export interface Account {
  cash_lamports: U64;
  positions: Holding[];
}

export interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

export interface Done {
  type: 'done';
  seq: number;
  reason: 'end_of_data' | 'aborted';
  account: Account;
}

export interface BuyOrder {
  side: 'buy';
  mint: Pubkey;
  /** Quote lamports to spend. */
  quote_lamports: bigint;
  max_slippage_bps: number;
}

export interface SellOrder {
  side: 'sell';
  mint: Pubkey;
  /** Token amount to sell. */
  token_amount: bigint;
  max_slippage_bps: number;
}

export type OrderInput = BuyOrder | SellOrder;

interface WireOrder {
  side: 'buy' | 'sell';
  client_id: string;
  mint: Pubkey;
  quote_lamports?: U64;
  token_amount?: U64;
  max_slippage_bps: number;
}

interface Curve {
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_token_reserves: bigint;
  real_quote_reserves: bigint;
  reserves_slot: number;
  complete: boolean;
  trades: number;
}

interface PendingOrder {
  order: WireOrder;
  seq: number;
  decided_slot: number;
}

/** Everything the bot knows, kept current before each strategy call. */
export class BotState {
  readonly hello: Hello;
  seq = -1;
  slot = -1;
  account: Account;
  cash: bigint;
  readonly positions = new Map<Pubkey, Holding>();
  /** Every curve seen, by mint, in first-seen order. */
  readonly curves = new Map<Pubkey, Curve>();
  /** Orders sent and not yet reported in a fill, by client_id, in send order. */
  readonly pending = new Map<string, PendingOrder>();
  #used = new Set<string>();
  #next = 1;

  constructor(hello: Hello) {
    this.hello = hello;
    this.account = { cash_lamports: hello.capital.lamports, positions: [] };
    this.cash = BigInt(hello.capital.lamports);
  }

  /** A fresh client_id (o1, o2, ...), never one already used in this run. */
  clientId(): string {
    let id = `o${this.#next}`;
    this.#next++;
    while (this.#used.has(id)) {
      id = `o${this.#next}`;
      this.#next++;
    }
    this.#used.add(id);
    return id;
  }

  /** Base + priority fee every sent order pays, filled or not. */
  txFeeLamports(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  /**
   * The size cap on this mint now: the most this batch's buys on it may spend together;
   * 0 when unknown or complete.
   */
  maxBuyLamports(mint: Pubkey): bigint {
    const c = this.curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (c.real_quote_reserves * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS;
  }

  /** Mints held plus mints with a buy pending: what counts against max_open_positions. */
  committedPositionCount(): number {
    const mints = new Set<Pubkey>(this.positions.keys());
    for (const p of this.pending.values()) {
      if (p.order.side === 'buy') mints.add(p.order.mint);
    }
    return mints.size;
  }

  /** Cash minus what pending orders will take if they fill (buy amounts and every tx fee). */
  freeCashLamports(): bigint {
    const tx = this.txFeeLamports();
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= tx;
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports ?? '0');
    }
    return free;
  }

  /** Fold a batch in: its fills, account, marks and events (in that order). */
  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.#setAccount(batch.account);
    for (const m of batch.marks) {
      const c = this.curves.get(m.mint);
      if (c !== undefined && m.slot < c.reserves_slot) continue;
      const curve = c ?? this.#newCurve(m.mint, m.slot);
      curve.virtual_token_reserves = BigInt(m.virtual_token_reserves);
      curve.virtual_quote_reserves = BigInt(m.virtual_quote_reserves);
      curve.real_token_reserves = BigInt(m.real_token_reserves);
      curve.real_quote_reserves = BigInt(m.real_quote_reserves);
      curve.reserves_slot = m.slot;
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const curve = this.#newCurve(e.mint, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        curve.real_token_reserves = BigInt(e.real_token_reserves);
        curve.real_quote_reserves = 0n;
      } else if (e.event === 'TradeEvent') {
        const curve = this.curves.get(e.mint) ?? this.#newCurve(e.mint, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        curve.real_token_reserves = BigInt(e.real_token_reserves);
        curve.real_quote_reserves = BigInt(e.real_quote_reserves);
        curve.reserves_slot = e.slot;
        curve.trades += 1;
      } else {
        const curve = this.curves.get(e.mint) ?? this.#newCurve(e.mint, e.slot);
        curve.complete = true;
      }
    }
  }

  #setAccount(account: Account): void {
    this.account = account;
    this.cash = BigInt(account.cash_lamports);
    this.positions.clear();
    for (const pos of account.positions) this.positions.set(pos.mint, pos);
  }

  #newCurve(mint: Pubkey, slot: number): Curve {
    const curve: Curve = {
      virtual_token_reserves: 0n,
      virtual_quote_reserves: 0n,
      real_token_reserves: 0n,
      real_quote_reserves: 0n,
      reserves_slot: slot,
      complete: false,
      trades: 0,
    };
    this.curves.set(mint, curve);
    return curve;
  }

  /**
   * Turn the strategy's orders into wire orders, dropping anything the harness would
   * reject (over the per-batch cap, a non-positive amount, a bad slippage), and record
   * the ones sent as pending. Throws never: a bad batch still gets a reply.
   */
  toWireOrders(result: unknown): WireOrder[] {
    const out: WireOrder[] = [];
    if (!Array.isArray(result)) return out;
    const cap = this.hello.caps.max_orders_per_batch;
    for (const raw of result) {
      if (out.length >= cap) break;
      if (raw === null || typeof raw !== 'object') continue;
      const o = raw as { side?: unknown; mint?: unknown; quote_lamports?: unknown; token_amount?: unknown; max_slippage_bps?: unknown };
      if (o.side !== 'buy' && o.side !== 'sell') continue;
      if (typeof o.mint !== 'string' || o.mint.length < 32) continue;
      const amount = o.side === 'buy' ? o.quote_lamports : o.token_amount;
      if (typeof amount !== 'bigint' || amount <= 0n) continue;
      const bps = typeof o.max_slippage_bps === 'number' ? Math.floor(o.max_slippage_bps) : -1;
      if (bps < 0 || bps > 10_000) continue;
      const id = this.clientId();
      const amountStr = amount.toString();
      if (o.side === 'buy') {
        out.push({ side: 'buy', client_id: id, mint: o.mint, quote_lamports: amountStr, max_slippage_bps: bps });
      } else {
        out.push({ side: 'sell', client_id: id, mint: o.mint, token_amount: amountStr, max_slippage_bps: bps });
      }
    }
    for (const order of out) {
      this.pending.set(order.client_id, { order, seq: this.seq, decided_slot: this.slot });
    }
    return out;
  }
}

/** Read stdin line by line and drive the strategy until `done`. */
async function main(): Promise<void> {
  const strategy = createStrategy(DEFAULT_PARAMS);
  let state: BotState | null = null;
  let buffer = '';
  const out = process.stdout;
  const writeReply = (seq: number, orders: WireOrder[]): void => {
    out.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
  };

  for await (const chunk of process.stdin) {
    buffer += chunk.toString('utf8');
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (line.trim() === '') continue;
      let msg: { type?: unknown; seq?: unknown };
      try {
        msg = JSON.parse(line) as { type?: unknown; seq?: unknown };
      } catch {
        process.stderr.write('driver: skipping an unparsable line\n');
        continue;
      }
      if (msg.type === 'hello') {
        state = new BotState(msg as unknown as Hello);
      } else if (msg.type === 'batch') {
        if (state === null) {
          process.stderr.write('driver: batch before hello\n');
          continue;
        }
        const batch = msg as unknown as Batch;
        state.applyBatch(batch);
        let orders: WireOrder[] = [];
        try {
          orders = state.toWireOrders(strategy.onBatch(state, batch));
        } catch (err) {
          process.stderr.write(`driver: strategy failed on batch ${batch.seq}: ${String(err)}\n`);
          orders = [];
        }
        writeReply(batch.seq, orders);
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
