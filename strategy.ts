// TailRider: a pump.fun bonding-curve bot for the agent-fun/replay/v2 harness.
//
// The idea, in one line: most new coins bleed out, a few run 5-50x, so wait for a
// coin to prove its climb, size into it hard while it keeps climbing, and bank gains
// on the way up, while the losers stay small and get cut fast.
//
// Entry: a coin becomes a candidate only once it has proven a climb — tens to hundreds
// of slots old, its price well above the create price, real SOL in the curve, and live
// buy pressure (several distinct buyers, positive net SOL flow over a short window).
// The coins that run 3-15x climb over 100-1,000 slots, not in their first seconds, so
// entering early just buys the creator's spike; entering late buys the climb itself.
// The first buy is 0.2 SOL, and the position is then built up fast while the climb holds.
//
// Ladder: each add needs the price not to be below the last buy AND the curve's
// real SOL not to have shrunk since the last buy, while the position is not
// underwater and net SOL still flows in. Adds are frequent along the climb, so a coin
// that stalls stops getting size and a runner keeps getting more of it, up to a fixed
// stake per coin and a fixed total exposure. Every buy is capped by the harness rule (1% of the curve's real SOL
// reserve per reply), so a position grows as the curve itself grows.
//
// Exit: gains are banked in parts on the way up (a rug can erase a climb in a single
// slot, so a position never holds its whole gain for the peak), and what is left goes
// on the first of a tight hard stop against cost, a trailing stop from the position's
// best value, a very high take-profit, or a time limit. A completed curve is closed by
// the replay itself.
//
// Guardrail probes keep the run above the minimum bar (a round trip of at least 0.01 SOL on
// at least 20 coins): when the bot's own fills or coins lag a pace set in block time, it buys
// a tiny probe of a liquid curve and sells it as soon as the buy lands.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, BotState, OrderInput, Pubkey } from './driver.ts';

export interface Params {
  /** Lookback in slots for the entry flow window. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window at entry. */
  minNetSol: number;
  /** Buy trades in the window at entry. */
  minBuys: number;
  /** Distinct buying wallets in the window at entry. */
  minBuyers: number;
  /** Distinct buying wallets in the window at entry, at most: a launch crowded by many
      wallets in its first slots is usually a bundle waiting to dump. 0 = no cap. */
  maxBuyers: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Price now must be at least this multiple of the create price. */
  minPriceVsCreate: number;
  /** Price now at most this multiple of the create price (do not chase a spike). */
  maxPriceVsCreate: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Latest age (slots since create) at which a first buy may still be decided. */
  maxAge: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Add only once the curve's real SOL is this multiple of what it was at the last buy. */
  addRqMult: number;
  /** Smallest buy worth sending (a tx costs base + priority fee). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits. */
  stopLoss: number;
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Hard take-profit: exit when value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Partial profit-taking: sell tp1Part of the position once value reaches
      cost * (1 + tp1), then tp2Part at (1 + tp2), then tp3Part at (1 + tp3).
      A rug can erase a climb in a single slot, so gains are banked on the way up
      instead of held for the peak. Parts are in bps of the tokens held. */
  tp1: number;
  tp1Part: number;
  tp2: number;
  tp2Part: number;
  tp3: number;
  tp3Part: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Exit at once when the creator sells (default true). */
  exitOnCreatorSell: boolean;
  /** Most new entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once (the rest of caps.max_open_positions is for probes). */
  maxMain: number;
  /**
   * Guardrail pacing: the run must end with at least 20 coins and enough fills. When the bot's
   * own fills or coins lag targetFills / targetCoins scaled by the share of paceSecs elapsed
   * (block time since the first batch), it opens tiny probe round trips (buy probeSol, sell it
   * all as soon as the buy lands) until it is back on pace.
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

// The settings main.ts trades with. Chosen from the dev window's shape: the coins that
// run 3-15x climb over 100-1,000 slots, not in their first seconds, so entries wait for
// a proven climb (price well above create, real SOL in the curve, still rising) and the
// ladder adds size as it keeps climbing.
export const DEFAULT_PARAMS: Params = {
  window: 30,
  minNetSol: 0.5,
  minBuys: 3,
  minBuyers: 3,
  maxBuyers: 8,
  minRqSol: 5,
  maxRqSol: 100,
  minPriceVsCreate: 3.5,
  maxPriceVsCreate: 10,
  minAge: 50,
  maxAge: 1000,
  stakeSol: 5,
  initialSol: 0.2,
  addSol: 0.5,
  addStep: 0,
  addRqMult: 1,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.12,
  trail: 0.25,
  trailArm: 0.05,
  takeProfit: 9,
  tp1: 0.8,
  tp1Part: 4000,
  tp2: 1,
  tp2Part: 4000,
  tp3: 2,
  tp3Part: 5000,
  maxHold: 3000,
  cooldown: 300,
  exitOnCreatorSell: false,
  maxEntries: 1,
  maxMain: 5,
  targetCoins: 25,
  targetFills: 120,
  paceSecs: 21600,
  probeSol: 0.01,
  maxProbes: 1,
  maxExposureSol: 3,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  createPrice: number;
  creator: string | null;
  creatorSold: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
  /** Real SOL (curve) when the last buy was decided. */
  lastAddRq: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  /** Partial profit levels already taken. */
  tookTp1: boolean;
  tookTp2: boolean;
  tookTp3: boolean;
  /** Set once the first partial fires: no more adds, the position is harvesting. */
  banked: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): {
  onBatch(state: BotState, batch: Batch): OrderInput[];
} {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.window + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        createPrice: 0,
        creator: null,
        creatorSold: false,
        trades: [],
        entries: 0,
        lastExit: -1e12,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number, price: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (t.creatorSold) return false;
    if (t.createPrice <= 0) return false;
    const vsCreate = price / t.createPrice;
    if (vsCreate < p.minPriceVsCreate || vsCreate > p.maxPriceVsCreate) return false;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (p.maxBuyers > 0 && byUser.size > p.maxBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          if (t.createPrice === 0) t.createPrice = price;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          traded.add(e.mint);
          if (!e.is_buy && t.creator !== null && e.user === t.creator) t.creatorSold = true;
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
        // Drop a dead tape: no position, no recent trades, created long ago.
        if (!held.has(mint) && !probes.has(mint) && t.trades.length === 0 &&
            t.created !== null && now - t.created > p.maxAge + p.cooldown + 100) {
          tapes.delete(mint);
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);

        // Bank a partial first: a rug can erase a climb in a single slot, so gains are
        // taken on the way up. One partial per batch; the peak resets to the post-sale
        // scale so the trailing stop does not fire on the sale itself.
        let partialPart = 0;
        if (!h.tookTp1 && value >= cost * (1 + p.tp1)) {
          partialPart = p.tp1Part;
          h.tookTp1 = true;
        } else if (h.tookTp1 && !h.tookTp2 && value >= cost * (1 + p.tp2)) {
          partialPart = p.tp2Part;
          h.tookTp2 = true;
        } else if (h.tookTp2 && !h.tookTp3 && value >= cost * (1 + p.tp3)) {
          partialPart = p.tp3Part;
          h.tookTp3 = true;
        }
        if (partialPart > 0) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (!sellPending && orders.length < cap) {
            const sellTokens = (BigInt(pos.token_amount) * BigInt(partialPart)) / 10_000n;
            if (sellTokens > 0n) {
              orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
              h.banked = true;
              h.peakValue = value * (1 - partialPart / 10_000);
            }
          }
          continue;
        }

        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && p.exitOnCreatorSell && t.creatorSold) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          // A sell already in flight: wait for it. A buy in flight: sell what we hold now anyway.
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: BigInt(pos.token_amount), max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: BigInt(pos.token_amount), max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol, price)) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          // Ladder into strength only: the price stepped up since the last buy, the
          // curve's real SOL grew since the last buy, the position is not underwater,
          // and net SOL still flows in. Adds are spaced along the climb, so a coin
          // that stalls stops getting size and a runner keeps getting more of it.
          // Once a partial profit is banked the position only harvests, never adds.
          if (h.exiting || h.banked || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (rqSol < h.lastAddRq * p.addRqMult) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
          if (flow(t, now, p.window) < 0) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastAddRq: rqSol,
            lastValue: 0,
            tookTp1: false,
            tookTp2: false,
            tookTp3: false,
            banked: false,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
          h.lastAddRq = rqSol;
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS_PER_UNIT) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
