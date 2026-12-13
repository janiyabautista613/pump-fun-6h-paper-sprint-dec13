// Pump.fun 6h paper sprint bot: "distributed rocket" sniper.
//
// Idea, from studying the dev window: most pump.fun coins die, and chasing any
// coin that merely moves up is a slow bleed (fees alone are ~2.5% round trip).
// The one launch shape with a clearly positive forward mean at slot-end prices
// (the earliest price a batch-driven bot can act on) is a coin whose real SOL
// reserve rockets to ~22+ SOL within its first ~60 slots *without* a single
// whale doing it: no individual buy over ~5 SOL and at least a handful of
// distinct buyers. That shape reads as broad, organic demand rather than a
// one-wallet bundle that dumps into the next slot, and it is the shape that
// most often keeps running toward bonding-curve completion (~85 SOL real).
//
// So the bot has two sleeves:
//  1. Rocket sleeve (the money): enter qualifying rockets and accumulate up to
//     a large target over the next ~40 slots (the per-batch size cap is 1% of
//     real reserve, so a real position has to be built over several batches),
//     adding only while price has not slipped more than 10% from first entry.
//     Exit on a 28% trailing stop from the peak price, a -16% value stop, a
//     stale-position timeout, or when real reserve nears completion (lock in
//     rather than ride the migration). No take-profit cap: the whole edge is
//     the right tail, so winners are allowed to run to completion.
//  2. Filler sleeve (the guardrail): the competition requires round trips of
//     at least 0.01 SOL on at least 20 distinct coins. Rockets alone are too
//     rare in 6 hours to clear that, so the bot also makes up to 22 tiny
//     0.03 SOL trades on fast-moving young coins, with a tight trail and a
//     short time stop, and never lets filler occupy more than 3 of the 5
//     position slots. Expected filler bleed is a few hundredths of a SOL.
//
// Deterministic: no clock, no randomness, no environment reads. All decisions
// come from the hello/batch stream (slot numbers and curve reserves).

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const FEE_RATE = 0.0125; // 95 bps protocol + 30 bps creator, each side
const MIN_BUY = LAMPORTS_PER_SOL / 100n; // 0.01 SOL: guardrail round-trip floor
const CASH_FLOOR = (LAMPORTS_PER_SOL * 3n) / 10n; // keep 0.3 SOL uncommitted
const BUY_SLIPPAGE_BPS = 6000;
const SELL_SLIPPAGE_BPS = 6000;

interface Tier {
  minRealSol: number;
  maxAgeSlots: number;
  targetSol: number;
  maxSingleBuySol: number;
  minBuyers: number;
  trail: number;
  maxHoldSlots: number;
  maxCoins: number; // entry cap for the tier (filler only; rocket is uncapped)
  maxConcurrent: number; // position-slot budget for new entries of this tier
}

const TIERS: Tier[] = [
  {
    // Rocket sleeve.
    minRealSol: 22,
    maxAgeSlots: 60,
    targetSol: 2.2,
    maxSingleBuySol: 5,
    minBuyers: 6,
    trail: 0.28,
    maxHoldSlots: 30000,
    maxCoins: Number.POSITIVE_INFINITY,
    maxConcurrent: 5,
  },
  {
    // Filler sleeve: small, fast, capped.
    minRealSol: 8,
    maxAgeSlots: 50,
    targetSol: 0.03,
    maxSingleBuySol: Number.POSITIVE_INFINITY,
    minBuyers: 0,
    trail: 0.15,
    maxHoldSlots: 1200,
    maxCoins: 22,
    maxConcurrent: 3,
  },
];

const ADD_WINDOW_SLOTS = 40; // keep accumulating this long after first entry
const ADD_MAX_DROP = 0.1; // ...but not if price fell more than this from entry
const STOP_LOSS = 0.16; // exit if position value is down this much vs cost
const STALE_AFTER_SLOTS = 8000;
const STALE_RETURN = -0.05;
const SELL_NEAR_COMPLETE_SOL = 78; // real reserve where we lock in

interface MintInfo {
  createdSlot: number;
  buyers: Set<string>;
  maxBuySol: number;
  tier: number; // -1 until it qualifies and we decide to enter
  firstBuySlot: number; // slot of first buy order (-1 = none yet)
  entryPrice: number; // curve price when first buy was decided
  peakPrice: number;
  exited: boolean; // sell sent (or curve complete): never re-enter
}

const mints = new Map<string, MintInfo>();
const tierEntered = TIERS.map(() => 0);

function infoFor(mint: string, slot: number): MintInfo {
  let info = mints.get(mint);
  if (info === undefined) {
    info = {
      createdSlot: slot,
      buyers: new Set(),
      maxBuySol: 0,
      tier: -1,
      firstBuySlot: -1,
      entryPrice: 0,
      peakPrice: 0,
      exited: false,
    };
    mints.set(mint, info);
  }
  return info;
}

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  // Scale before converting so the ratio keeps precision in a double.
  return Number((virtualQuote * 1_000_000_000n) / virtualToken) / 1e9;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();

    // --- fold this batch's events into per-mint launch features ---
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const info = infoFor(e.mint, e.slot);
        info.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const info = infoFor(e.mint, e.slot);
        if (e.is_buy) {
          info.buyers.add(e.user);
          const buySol = Number(BigInt(e.quote_amount)) / SOL;
          if (buySol > info.maxBuySol) info.maxBuySol = buySol;
        }
        touched.add(e.mint);
      } else {
        const info = infoFor(e.mint, e.slot);
        info.exited = true;
      }
    }

    const pendingBuyByMint = new Map<string, bigint>();
    const pendingSellMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') {
        pendingBuyByMint.set(
          p.order.mint,
          (pendingBuyByMint.get(p.order.mint) ?? 0n) + BigInt(p.order.quote_lamports),
        );
      } else {
        pendingSellMints.add(p.order.mint);
      }
    }

    // --- exits first: free slots and cash before considering entries ---
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const info = mints.get(mint);
      if (curve === undefined || curve.complete || info === undefined) continue;
      if (pendingSellMints.has(mint)) continue;
      const tier = TIERS[Math.max(0, info.tier)];
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price > info.peakPrice) info.peakPrice = price;
      // Liquidation value against the recorded curve, net of the sell fee.
      const tokens = holding.token_amount;
      const gross =
        (curve.virtual_quote_reserves * tokens) / (curve.virtual_token_reserves + tokens);
      const value = Number(gross) * (1 - FEE_RATE);
      const cost = Number(holding.cost_lamports);
      const ret = cost > 0 ? value / cost - 1 : 0;
      const heldSlots = info.firstBuySlot >= 0 ? slot - info.firstBuySlot : 0;
      const realSol = Number(curve.real_quote_reserves) / SOL;

      const trailHit = info.peakPrice > 0 && price <= info.peakPrice * (1 - tier.trail);
      const stopHit = ret <= -STOP_LOSS;
      const timeHit = heldSlots > tier.maxHoldSlots;
      const staleHit = heldSlots > STALE_AFTER_SLOTS && ret < STALE_RETURN;
      const completeHit = realSol >= SELL_NEAR_COMPLETE_SOL;
      if (trailHit || stopHit || timeHit || staleHit || completeHit) {
        if (orders.length >= maxOrders) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: tokens,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        info.exited = true;
        pendingSellMints.add(mint);
      }
    }

    // --- entries and adds, best tier first, then deepest reserve ---
    interface Candidate {
      mint: string;
      tierIndex: number;
      targetLamports: bigint;
      realSol: number;
      isNew: boolean;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      const info = mints.get(mint);
      const curve = state.curves.get(mint);
      if (info === undefined || curve === undefined || curve.complete || info.exited) continue;
      if (pendingSellMints.has(mint)) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const age = slot - info.createdSlot;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);

      if (info.tier >= 0) {
        // Already entering/entered: only accumulate inside the add window
        // and only while price holds up versus first entry.
        if (info.firstBuySlot >= 0 && slot - info.firstBuySlot > ADD_WINDOW_SLOTS) continue;
        if (info.entryPrice > 0 && price < info.entryPrice * (1 - ADD_MAX_DROP)) continue;
        candidates.push({
          mint,
          tierIndex: info.tier,
          targetLamports: BigInt(Math.round(TIERS[info.tier].targetSol * SOL)),
          realSol,
          isNew: false,
        });
        continue;
      }

      for (let t = 0; t < TIERS.length; t++) {
        const tier = TIERS[t];
        if (realSol < tier.minRealSol) continue;
        if (age > tier.maxAgeSlots) continue;
        if (info.maxBuySol > tier.maxSingleBuySol) continue;
        if (info.buyers.size < tier.minBuyers) continue;
        if (tierEntered[t] >= tier.maxCoins) continue;
        candidates.push({
          mint,
          tierIndex: t,
          targetLamports: BigInt(Math.round(tier.targetSol * SOL)),
          realSol,
          isNew: true,
        });
        break; // best (lowest-index) tier it qualifies for
      }
    }
    candidates.sort((a, b) => a.tierIndex - b.tierIndex || b.realSol - a.realSol);

    let committed = state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    for (const cand of candidates) {
      if (orders.length >= maxOrders) break;
      const info = mints.get(cand.mint);
      const curve = state.curves.get(cand.mint);
      if (info === undefined || curve === undefined) continue;
      const tier = TIERS[cand.tierIndex];
      if (cand.isNew && committed >= Math.min(tier.maxConcurrent, state.hello.caps.max_open_positions)) {
        continue;
      }
      const alreadyIn =
        (state.positions.get(cand.mint)?.cost_lamports ?? 0n) +
        (pendingBuyByMint.get(cand.mint) ?? 0n);
      if (alreadyIn >= cand.targetLamports) continue;
      const cap = state.maxBuyLamports(cand.mint);
      let amount = cand.targetLamports - alreadyIn;
      if (amount > cap) amount = cap;
      if (amount < MIN_BUY) continue;
      if (freeCash - amount - txFee < CASH_FLOOR) continue;

      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeCash -= amount + txFee;
      if (cand.isNew) {
        committed += 1;
        tierEntered[cand.tierIndex] += 1;
        info.tier = cand.tierIndex;
        info.firstBuySlot = slot;
        info.entryPrice = curvePrice(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        info.peakPrice = info.entryPrice;
      }
    }

    return orders;
  },
});
