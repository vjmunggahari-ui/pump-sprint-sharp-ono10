// Sharp entries, sharper exits.
//
// A lean momentum bot for the pump.fun paper sprint. It never scans every
// curve: each batch it folds in only that batch's events (plus marks for
// mints it already tracks), evaluates buys only among mints touched by the
// batch, and evaluates exits only among mints it actually holds. Per-mint
// state is pruned through a creation-order queue once a mint is too old to
// buy and is not held, so memory and per-batch work stay proportional to
// activity, not to the size of the universe.
//
// Entry thesis: a fresh curve (<= 600 slots old) that has already attracted
// broad, buy-dominated flow (>= 14 trades, >= 7 distinct buyers, >= 72%
// buys), has lifted 1.35x-2.6x off its first price, and holds at least
// 2.5 SOL of real quote reserves has demonstrated demand without yet being
// extended. Stake is capped at 0.45 SOL and by the harness size cap.
//
// Exit thesis: exits are sharper than entries. Take profit at 2.3x entry,
// cut at 0.66x entry, trail out when price falls to 0.62x of a peak that
// reached at least 1.5x entry, force-exit anything held over 2700
// slots, and sell all if the mint sees no trade for 900 slots while held
// (a dead coin whose marks never move cannot trip a price exit), so
// capital never sits in a stale curve. Sells always go before
// buys when the per-batch order cap binds. Each mint is bought at most
// once in the run: no averaging down, no re-entry after an exit.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---- entry thresholds -------------------------------------------------------
const MAX_AGE_SLOTS = 600;
const MIN_TRADES = 14;
const MIN_DISTINCT_BUYERS = 7;
const MIN_BUY_SHARE = 0.72;
const MIN_LIFT = 1.35; // price / first price
const MAX_LIFT = 2.6;
const MIN_REAL_QUOTE = 2_500_000_000n; // 2.5 SOL
const MAX_STAKE = 450_000_000n; // 0.45 SOL
const MIN_STAKE = 80_000_000n; // 0.08 SOL
const BUY_SLIPPAGE_BPS = 2000;

// ---- exit thresholds --------------------------------------------------------
const TAKE_PROFIT = 2.3; // price / entry price
const STOP_LOSS = 0.66;
const TRAIL_FRACTION = 0.62; // price / peak
const TRAIL_ARM = 1.5; // peak / entry price needed to arm the trail
const MAX_HOLD_SLOTS = 2700;
const DEAD_COIN_SLOTS = 900; // no trade on a held mint for this long -> exit
const SELL_SLIPPAGE_BPS = 3500;

// Distinct-buyer sets are capped: past this many the exact count no longer
// changes any decision, and the cap bounds memory on viral mints.
const BUYER_SET_CAP = 64;
// A non-held mint older than this can never qualify again; prune it.
const PRUNE_AGE_SLOTS = 900;

interface Track {
  createdSlot: number;
  firstPrice: number; // virtual_quote / virtual_token at first sight
  lastPrice: number;
  trades: number;
  buys: number;
  sells: number;
  buyVolume: bigint; // quote lamports spent by buyers
  buyers: Set<string>;
  realQuote: bigint; // latest real_quote_reserves
  complete: boolean;
  // Held-position bookkeeping (meaningful only while held).
  entrySlot: number; // -1 when not held
  entryPrice: number; // lamports per raw token unit, 0 when not held
  peak: number; // highest price seen since entry
  lastTradeSlot: number; // slot of latest TradeEvent, -1 when not held
}

const tracks = new Map<string, Track>();
const boughtBefore = new Set<string>();
// Creation-order queue for amortized pruning (head index, compacted rarely).
const creationQueue: string[] = [];
let queueHead = 0;

function priceOf(virtualQuote: unknown, virtualToken: unknown): number {
  let q: number;
  let t: number;
  try {
    q = Number(BigInt(virtualQuote as string));
    t = Number(BigInt(virtualToken as string));
  } catch {
    return 0;
  }
  if (!Number.isFinite(q) || !Number.isFinite(t) || q <= 0 || t <= 0) return 0;
  const p = q / t;
  return Number.isFinite(p) && p > 0 ? p : 0;
}

function toBig(value: unknown): bigint {
  try {
    const n = BigInt(value as string);
    return n > 0n ? n : 0n;
  } catch {
    return 0n;
  }
}

function trackFor(mint: string, slot: number, price: number): Track {
  let tr = tracks.get(mint);
  if (tr === undefined) {
    tr = {
      createdSlot: slot,
      firstPrice: price,
      lastPrice: price,
      trades: 0,
      buys: 0,
      sells: 0,
      buyVolume: 0n,
      buyers: new Set<string>(),
      realQuote: 0n,
      complete: false,
      entrySlot: -1,
      entryPrice: 0,
      peak: 0,
      lastTradeSlot: -1,
    };
    tracks.set(mint, tr);
    creationQueue.push(mint);
  }
  return tr;
}

function notePrice(tr: Track, price: number): void {
  if (price <= 0) return;
  if (tr.firstPrice <= 0) tr.firstPrice = price;
  tr.lastPrice = price;
  if (tr.entrySlot >= 0 && price > tr.peak) tr.peak = price;
}

function prune(slot: number, held: ReadonlySet<string>, pending: ReadonlySet<string>): void {
  while (queueHead < creationQueue.length) {
    const mint = creationQueue[queueHead];
    const tr = tracks.get(mint);
    if (tr === undefined) {
      queueHead++;
      continue;
    }
    if (slot - tr.createdSlot <= PRUNE_AGE_SLOTS) break;
    if (held.has(mint) || pending.has(mint) || tr.entrySlot >= 0) {
      // Held mints leave the queue but stay tracked until their exit fill;
      // they are few, and the exit path clears entrySlot.
      queueHead++;
      continue;
    }
    tracks.delete(mint);
    queueHead++;
  }
  if (queueHead > 4096 && queueHead * 2 >= creationQueue.length) {
    creationQueue.splice(0, queueHead);
    queueHead = 0;
  }
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const touched = new Set<string>();

    // Fills first: pin entry slot/price from our own buy fills, clear held
    // bookkeeping on sell fills (including harness closes).
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const tr = tracks.get(fill.mint);
      if (tr === undefined) continue;
      if (fill.side === 'buy') {
        const tokens = Number(toBig(fill.token_amount));
        const cost = Number(toBig(fill.quote_lamports));
        if (tokens > 0 && cost > 0 && Number.isFinite(cost / tokens)) {
          tr.entryPrice = cost / tokens;
        }
        tr.entrySlot = fill.slot;
        if (tr.lastTradeSlot < fill.slot) tr.lastTradeSlot = fill.slot;
        if (tr.peak < tr.lastPrice) tr.peak = tr.lastPrice;
        if (tr.peak <= 0) tr.peak = tr.entryPrice;
      } else {
        tr.entrySlot = -1;
        tr.entryPrice = 0;
        tr.peak = 0;
        tr.lastTradeSlot = -1;
      }
    }

    // Marks: fresh prices for mints we already track (held ones above all),
    // so exits can fire in a batch with no trade event for that mint.
    for (const mark of batch.marks) {
      const tr = tracks.get(mark.mint);
      if (tr === undefined) continue;
      notePrice(tr, priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves));
      const rq = toBig(mark.real_quote_reserves);
      if (rq > 0n) tr.realQuote = rq;
    }

    // Events: the only source of new mints and flow statistics.
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const price = priceOf(event.virtual_quote_reserves, event.virtual_token_reserves);
        const tr = trackFor(event.mint, event.slot, price);
        tr.createdSlot = event.slot;
        if (price > 0 && tr.trades === 0) tr.firstPrice = price;
        notePrice(tr, price);
      } else if (event.event === 'TradeEvent') {
        const price = priceOf(event.virtual_quote_reserves, event.virtual_token_reserves);
        const tr = trackFor(event.mint, event.slot, price);
        if (event.slot > tr.lastTradeSlot) tr.lastTradeSlot = event.slot;
        tr.trades++;
        if (event.is_buy) {
          tr.buys++;
          tr.buyVolume += toBig(event.quote_amount) || toBig(event.sol_amount);
          if (tr.buyers.size < BUYER_SET_CAP && typeof event.user === 'string') {
            tr.buyers.add(event.user);
          }
        } else {
          tr.sells++;
        }
        const rq = toBig(event.real_quote_reserves);
        if (rq > 0n) tr.realQuote = rq;
        notePrice(tr, price);
        touched.add(event.mint);
      } else {
        // CompleteEvent: tradable life over; the harness closes positions.
        const tr = tracks.get(event.mint);
        if (tr !== undefined) tr.complete = true;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Reconcile held bookkeeping with the account (covers a position whose
    // buy fill arrived before its mint was tracked, and drops stale entry
    // state for positions that are gone).
    for (const [mint, holding] of state.positions) {
      const tr = trackFor(mint, slot, 0);
      if (tr.entrySlot < 0) {
        const tokens = Number(holding.token_amount);
        const cost = Number(holding.cost_lamports);
        tr.entryPrice =
          tokens > 0 && cost > 0 && Number.isFinite(cost / tokens) ? cost / tokens : tr.lastPrice;
        tr.entrySlot = slot;
        if (tr.lastTradeSlot < slot) tr.lastTradeSlot = slot;
        tr.peak = Math.max(tr.lastPrice, tr.entryPrice);
      }
    }

    const cap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];

    // ---- exits first -------------------------------------------------------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= cap) break;
      if (pendingMints.has(mint)) continue; // never sell into a pending order
      const tr = tracks.get(mint);
      if (tr === undefined || tr.complete) continue;
      const price = tr.lastPrice;
      const entry = tr.entryPrice;
      let exit = false;
      if (tr.entrySlot >= 0 && slot - tr.entrySlot > MAX_HOLD_SLOTS) exit = true;
      if (!exit && tr.entrySlot >= 0 && tr.lastTradeSlot >= 0 &&
          slot - tr.lastTradeSlot >= DEAD_COIN_SLOTS) exit = true; // dead coin
      if (!exit && price > 0 && entry > 0) {
        if (price >= TAKE_PROFIT * entry) exit = true;
        else if (price <= STOP_LOSS * entry) exit = true;
        else if (tr.peak >= TRAIL_ARM * entry && price <= TRAIL_FRACTION * tr.peak) exit = true;
      }
      if (!exit) continue;
      const sell: SellInput = {
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      };
      orders.push(sell);
      pendingMints.add(mint);
    }

    // ---- entries among touched mints only ----------------------------------
    if (orders.length < cap) {
      interface Candidate {
        mint: string;
        buyVolume: bigint;
        buyShare: number;
      }
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (boughtBefore.has(mint) || pendingMints.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const tr = tracks.get(mint);
        if (tr === undefined || tr.complete) continue;
        if (slot - tr.createdSlot > MAX_AGE_SLOTS) continue;
        if (tr.trades < MIN_TRADES) continue;
        if (tr.buyers.size < MIN_DISTINCT_BUYERS) continue;
        const decided = tr.buys + tr.sells;
        if (decided <= 0) continue;
        const buyShare = tr.buys / decided;
        if (buyShare < MIN_BUY_SHARE) continue;
        if (tr.firstPrice <= 0 || tr.lastPrice <= 0) continue;
        const lift = tr.lastPrice / tr.firstPrice;
        if (lift < MIN_LIFT || lift > MAX_LIFT) continue;
        if (tr.realQuote < MIN_REAL_QUOTE) continue;
        candidates.push({ mint, buyVolume: tr.buyVolume, buyShare });
      }
      // Strongest demonstrated demand first; mint breaks ties so the run is
      // deterministic byte for byte.
      candidates.sort((a, b) => {
        if (a.buyVolume !== b.buyVolume) return a.buyVolume > b.buyVolume ? -1 : 1;
        if (a.buyShare !== b.buyShare) return b.buyShare - a.buyShare;
        return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
      });

      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();
      let committed = state.committedPositionCount();
      const maxPositions = state.hello.caps.max_open_positions;

      for (const cand of candidates) {
        if (orders.length >= cap) break;
        if (committed >= maxPositions) break;
        const sizeCap = state.maxBuyLamports(cand.mint);
        let stake = MAX_STAKE < sizeCap ? MAX_STAKE : sizeCap;
        const affordable = freeCash - txFee;
        if (stake > affordable) stake = affordable;
        if (stake < MIN_STAKE) continue;
        const buy: BuyInput = {
          side: 'buy',
          mint: cand.mint,
          quote_lamports: stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        };
        orders.push(buy);
        boughtBefore.add(cand.mint);
        pendingMints.add(cand.mint);
        freeCash -= stake + txFee;
        committed++;
      }
    }

    prune(slot, new Set(state.positions.keys()), pendingMints);
    return orders;
  },
});

// Referenced so the stake constants above stay visibly denominated in SOL
// lamports even if thresholds are retuned; LAMPORTS_PER_SOL = 1e9.
void LAMPORTS_PER_SOL;
