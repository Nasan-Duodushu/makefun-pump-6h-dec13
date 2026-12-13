// Shelf-breakout scalper for the 6h pump.fun paper sprint.
//
// Idea: most fresh curves either die in the first prints or go vertical
// immediately (unbuyable under the 1%-of-reserve cap without chasing).
// The tradable middle is a coin that first builds a shelf — real reserve
// in a sane band, a run of prints from many distinct buyers, price
// drifting sideways-to-up — and then prints a fresh high on a buy. We
// buy that first shelf-break print, small, and leave fast: a fixed take,
// a hard stop, a trailing give-back once the trade has worked, and a
// stall exit for breakouts that go nowhere. Nothing here needs the coin
// to graduate; it needs twenty-plus ordinary round trips and a few
// shelves that actually break.

import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

interface Print {
  slot: number;
  price: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  prints: Print[];
  bornSlot: number;
  entries: number;
  cooldownUntil: number;
}

interface Held {
  entryPrice: number;
  entrySlot: number;
  peak: number;
  exitSent: boolean;
}

const CFG = {
  reserveMin: 8, // SOL of real reserve: shelf exists, cap allows a ticket
  reserveMax: 90, // past this the easy multiple is usually gone
  minPrints: 18,
  window: 14, // prints inspected for the shelf
  minBuyShare: 0.62, // share of window SOL that was buys
  minBuyers: 6,
  maxWhaleShare: 0.45, // biggest single buy vs window buy SOL
  shelfGainMin: -0.10, // window price change: a dip that held, not a collapse
  shelfGainMax: 0.08, // ...and not already vertical
  breakMin: 0.005, // newest print must clear the prior window high by this
  breakMax: 0.04, // but not by so much that we are chasing the spike
  ticketFrac: 0.007, // of real reserve, under the 1% order cap
  ticketMax: 0.2, // SOL
  ticketMin: 0.05,
  takeProfit: 0.25,
  stopLoss: -0.04,
  trailArm: 0.12,
  trailGiveBack: 0.05,
  stallSlots: 300,
  stallMinGain: 0.02,
  maxHoldSlots: 1900,
  cooldownSlots: 2400,
  maxEntriesPerCoin: 2,
  maxEntriesTotal: 40,
  buySlippageBps: 900,
  sellSlippageBps: 1600,
};

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export function createStrategy() {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  let totalEntries = 0;

  function coinFor(mint: string, slot: number): Coin {
    let c = coins.get(mint);
    if (!c) {
      c = { prints: [], bornSlot: slot, entries: 0, cooldownUntil: 0 };
      coins.set(mint, c);
    }
    return c;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const touched = new Set<string>();

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coinFor(e.mint, e.slot);
        } else if (e.event === 'TradeEvent') {
          const c = coinFor(e.mint, e.slot);
          c.prints.push({
            slot: e.slot,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            buy: e.is_buy,
            sol: Number(BigInt(e.quote_amount)) / SOL,
            user: e.user,
          });
          if (c.prints.length > 90) c.prints.splice(0, c.prints.length - 90);
          touched.add(e.mint);
        }
      }

      // Drop bookkeeping for positions the account no longer holds.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) held.delete(mint);
      }

      // ---- exits first: freeing a slot matters more than a new entry.
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        let h = held.get(mint);
        if (!h) {
          // Position appeared without our note (fill timing): anchor on cost.
          const cost = Number(pos.cost_lamports) / SOL;
          const tokens = Number(pos.token_amount);
          const anchor = tokens > 0 ? (cost * SOL) / tokens : px;
          h = { entryPrice: anchor, entrySlot: batch.slot, peak: px, exitSent: false };
          held.set(mint, h);
        }
        if (px > h.peak) h.peak = px;
        if (h.exitSent || h.entryPrice <= 0) continue;
        const gain = px / h.entryPrice - 1;
        const age = batch.slot - h.entrySlot;
        const trail = h.peak / h.entryPrice - 1 >= CFG.trailArm && px / h.peak - 1 <= -CFG.trailGiveBack;
        const stall = age >= CFG.stallSlots && gain < CFG.stallMinGain;
        if (gain >= CFG.takeProfit || gain <= CFG.stopLoss || trail || stall || age >= CFG.maxHoldSlots) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: CFG.sellSlippageBps,
          });
          h.exitSent = true;
          const c = coins.get(mint);
          if (c) c.cooldownUntil = batch.slot + CFG.cooldownSlots;
        }
      }

      // ---- entries: only mints that printed in this batch can break a shelf.
      const caps = state.hello.caps;
      let slotsFree = caps.max_open_positions - state.committedPositionCount();
      let cash = state.freeCashLamports();
      const tx = state.txFeeLamports();

      for (const mint of touched) {
        if (orders.length >= caps.max_orders_per_batch || slotsFree <= 0) break;
        if (totalEntries >= CFG.maxEntriesTotal) break;
        if (state.positions.has(mint) || held.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!c || !curve || curve.complete) continue;
        if (c.entries >= CFG.maxEntriesPerCoin || batch.slot < c.cooldownUntil) continue;
        if (c.prints.length < CFG.minPrints) continue;

        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < CFG.reserveMin || reserve > CFG.reserveMax) continue;

        const win = c.prints.slice(-CFG.window);
        const last = win[win.length - 1];
        if (!last.buy) continue;
        const prior = win.slice(0, -1);
        const priorHigh = Math.max(...prior.map((p) => p.price));
        const breakBy = last.price / priorHigh - 1;
        if (breakBy < CFG.breakMin || breakBy > CFG.breakMax) continue;
        const shelfGain = last.price / win[0].price - 1;
        if (shelfGain < CFG.shelfGainMin || shelfGain > CFG.shelfGainMax) continue;

        let buySol = 0;
        let sellSol = 0;
        let whale = 0;
        const buyers = new Set<string>();
        for (const p of win) {
          if (p.buy) {
            buySol += p.sol;
            buyers.add(p.user);
            if (p.sol > whale) whale = p.sol;
          } else {
            sellSol += p.sol;
          }
        }
        if (buySol <= 0) continue;
        if (buySol / (buySol + sellSol) < CFG.minBuyShare) continue;
        if (buyers.size < CFG.minBuyers) continue;
        if (whale / buySol > CFG.maxWhaleShare) continue;

        const cap = state.maxBuyLamports(mint);
        let ticket = BigInt(Math.floor(Math.min(reserve * CFG.ticketFrac, CFG.ticketMax) * SOL));
        if (ticket > cap) ticket = cap;
        if (ticket < BigInt(Math.floor(CFG.ticketMin * SOL))) continue;
        if (cash < ticket + tx) continue;

        orders.push({
          side: 'buy',
          mint,
          quote_lamports: ticket,
          max_slippage_bps: CFG.buySlippageBps,
        });
        held.set(mint, { entryPrice: last.price, entrySlot: batch.slot, peak: last.price, exitSent: false });
        c.entries += 1;
        totalEntries += 1;
        slotsFree -= 1;
        cash -= ticket + tx;
      }

      return orders.slice(0, caps.max_orders_per_batch);
    },
  };
}
