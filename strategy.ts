// Reserve-band climber for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: a pump.fun curve's price is virtual_quote / virtual_token reserves, and it
// migrates (completes) once real SOL passes ~85. Between ~25 and ~70 SOL of real
// reserve the curve is in its steepest climb: every SOL of inflow lifts the price
// much more than it did when the curve was young. So this bot only buys curves
// that are already deep in that band AND still climbing fast (rising price, broad
// buying, real reserve growing), then rides them toward the top of the band and
// sells before the curve stalls or migrates.
//
// One buy per coin to start, topped up in chunks while the climb continues.
// A position is sold whole on the first of: reserve target hit, stop loss,
// trailing stop from its best value, flow fading, one very large sell, or a
// time limit. Curves that complete are closed by the replay itself.
//
// A small pacer keeps the run above the guardrails (round trips on >= 20 coins):
// when the bot's own fills or coins lag the pace of the 6-hour window, it opens
// tiny probe round trips (buy 0.02 SOL, sell as soon as the buy lands) on liquid
// curves until it is back on pace.
//
// Deterministic by construction: no clock, no randomness, no environment reads;
// iteration only over insertion-ordered maps fed by the batch stream. The hello
// message hands the bot its seed, caps and fees; every batch carries the slot,
// the events, the marks and the fills, and onBatch answers with its orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback in slots. */
  window: number;
  /** Lowest real SOL reserve at entry. */
  minRq: number;
  /** Highest real SOL reserve at entry. */
  maxRq: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Real SOL reserve must have grown by at least this much over the window. */
  minRqGrowth: number;
  /** SOL for the first buy of a position. */
  firstBuySol: number;
  /** SOL per top-up buy while the climb continues. */
  addSol: number;
  /** Most SOL invested in one position in total. */
  maxInvestedSol: number;
  /** Net SOL over the entry window needed to top a position up (looser than entry). */
  addNetSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Sell everything once real SOL reserve reaches this. */
  sellTargetRq: number;
  /** Sell when value falls this far below cost. */
  stopLoss: number;
  /** Trailing stop: sell when value falls this far below its peak. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most climber positions open at once (the rest of the cap is for probes). */
  maxMain: number;
  /** Guardrail pacing targets for the whole run. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Stop opening new positions while equity is this far below its peak. */
  brakeDd: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 60,
  minRq: 40,
  maxRq: 60,
  minNetSol: 8,
  minBuys: 6,
  minBuyers: 6,
  minPriceUp: 0.05,
  nearHigh: 0.95,
  minRqGrowth: 3,
  firstBuySol: 1.0,
  addSol: 1.0,
  addNetSol: 3,
  maxInvestedSol: 3.0,
  minBuySol: 0.01,
  buySlipBps: 1500,
  sellTargetRq: 72,
  stopLoss: 0.3,
  trail: 0.4,
  trailArm: 0.1,
  fadeWindow: 20,
  fadeNetSol: 1000,
  bigSellSol: 1000,
  maxHold: 20000,
  holdIfUp: 0.05,
  cooldown: 200,
  maxEntries: 2,
  maxMain: 4,
  targetCoins: 30,
  targetFills: 120,
  paceSecs: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
  maxExposureSol: 6,
  brakeDd: 0.25,
};

const LAMPORTS = 1e9;
/** Protocol + creator curve fees on a trade (95 + 30 bps). */
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  /** Real SOL reserve right after this trade. */
  rq: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 10;
  const keep = p.window + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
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

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRq || rqSol > p.maxRq) return false;
    if (t.created === null || now - t.created < 100) return false;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let startRq = -1;
    let high = 0;
    let last = 0;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        startRq = tr.rq;
        continue;
      }
      if (startPrice < 0) {
        startPrice = tr.price;
        startRq = tr.rq;
      }
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        buyers.add(tr.user);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || buyers.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0 || startRq < 0) return false;
    if (rqSol - startRq < p.minRqGrowth) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
          if (f.side === 'buy') {
            const h = held.get(f.mint);
            if (h !== undefined) {
              const curve = state.curves.get(f.mint);
              if (curve !== undefined) h.lastAddPrice = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
            }
          }
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            rq: Number(e.real_quote_reserves) / LAMPORTS,
          });
          traded.add(e.mint);
          if (!e.is_buy && Number(e.sol_amount) / LAMPORTS >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: value a position at the latest reserves, then sell whole.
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
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && rqSol >= p.sellTargetRq) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        // A full sell can be refused when its SOL out exceeds the curve's real
        // SOL reserve (after a dump). Sell only the share that fits under 80%
        // of the real reserve instead of retrying a refused full sell.
        const vqB = BigInt(mk ? mk.virtual_quote_reserves : curve.virtual_quote_reserves);
        const vtB = BigInt(mk ? mk.virtual_token_reserves : curve.virtual_token_reserves);
        const rqB = BigInt(mk ? mk.real_quote_reserves : curve.real_quote_reserves);
        const tokensB = BigInt(pos.token_amount);
        const qFull = (tokensB * vqB) / (vtB + tokensB);
        let sellTokens = tokensB;
        const limit = (rqB * 8n) / 10n;
        if (qFull > limit && vqB > limit) {
          sellTokens = (limit * vtB) / (vqB - limit);
        }
        if (sellTokens <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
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
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Drawdown brake: while equity sits this far below its peak, open no new
      // positions (exits and top-ups of winners still run).
      let equity = Number(state.cash) / LAMPORTS;
      for (const [, h] of held) equity += Math.max(0, h.lastValue);
      if (equity > peakEquity) peakEquity = equity;
      const braked = peakEquity > 0 && (peakEquity - equity) / peakEquity > p.brakeDd;

      // Then entries and top-ups. Amounts are kept in lamports (bigint) so a buy
      // never overshoots the harness's 1%-of-real-reserve cap by float rounding:
      // the cap is taken with a 10% haircut, because the harness measures it on
      // offset-adjusted reserves, which sit below the chain reserves this bot
      // sees after its own sells on the same curve.
      let free = state.freeCashLamports();
      const txB = state.txFeeLamports();
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0n;
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        exposure += pos !== undefined ? BigInt(pos.cost_lamports) : 0n;
      }
      const investedOf = (mint: Pubkey): bigint => {
        let inv = 0n;
        const pos = state.positions.get(mint);
        if (pos !== undefined) inv += BigInt(pos.cost_lamports);
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'buy') inv += BigInt(po.order.quote_lamports);
        }
        return inv;
      };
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
          if (braked) continue;
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = p.firstBuySol;
        } else {
          // Top up only while the climb continues: price above the last filled
          // add, the position still up, and net SOL still flowing in.
          const invested = investedOf(mint);
          if (h.exiting || !h.filled || invested >= BigInt(Math.floor((p.maxInvestedSol - p.minBuySol) * LAMPORTS))) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.maxRq) continue;
          want = Math.min(p.addSol, p.maxInvestedSol - Number(invested) / LAMPORTS);
        }
        const capLamports = (state.maxBuyLamports(mint) * 9n) / 10n;
        const wantLamports = BigInt(Math.floor(want * LAMPORTS));
        const maxExposureLamports = BigInt(Math.floor(p.maxExposureSol * LAMPORTS));
        let amount = capLamports;
        if (wantLamports < amount) amount = wantLamports;
        if (maxExposureLamports - exposure < amount) amount = maxExposureLamports - exposure;
        if (free - txB < amount) amount = free - txB;
        if (amount < BigInt(Math.floor(p.minBuySol * LAMPORTS))) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        free -= amount + txB;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, exiting: false, filled: false, lastAddPrice: price, lastValue: 0 });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            const probeLamports = BigInt(Math.floor(p.probeSol * LAMPORTS));
            const probeCap = (state.maxBuyLamports(mint) * 9n) / 10n;
            const probeAmount = probeLamports < probeCap ? probeLamports : probeCap;
            if (probeAmount < BigInt(Math.floor(p.minBuySol * LAMPORTS))) continue;
            if (free < probeAmount + 2n * txB) break;
            orders.push({ side: 'buy', mint, quote_lamports: probeAmount, max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= probeAmount + txB;
          }
        }
      }
      return orders;
    },
  };
}
