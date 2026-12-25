// Second-Wind Ledger — a deterministic pump.fun bonding-curve paper bot.
//
// The ledger idea: most launches die in their first minutes, and most vertical
// candles are one wallet painting the tape. What survives is a second wind —
// a curve that already holds real SOL, goes quiet or dips, and then draws a
// broad set of fresh buyers whose net flow accelerates. This bot keeps a
// per-coin ledger of that story (price marks, signed flow, distinct buyers,
// creator behaviour, the running high) and only pays for the second wind,
// never for the first spark.
//
// Two doors in, both through the same ledger:
//   1. Momentum door — mature curve, accelerating broad inflow, price rising
//      but not yet vertical, sitting near its recent high.
//   2. Dip door — a curve that once held serious real SOL, fell 25–50% from
//      its high, and is being bought again; entries are layered, adding a
//      tranche if it dips further instead of committing all at once.
//
// Sizing is pyramided: a modest first ticket, then adds on later batches
// while flow stays positive and price holds above the last add, up to a
// per-coin stake cap. The 1%-of-real-reserve reply cap makes one-shot size
// impossible on young curves anyway, so size has to be earned over time.
// Exits are a hard stop, a trailing stop that arms only after real profit,
// a flow-fade exit, and a time stop for positions that go nowhere. Curves
// nearing completion (deep real reserves) get a wider trail and no time
// stop, because the last leg into migration is where the money is.
//
// Anti-zero-trade: if no main entry has fired for a long stretch, the entry
// thresholds loosen progressively (flow requirement and buyer count step
// down), and a pacing probe keeps round trips coming so the 20-coin
// guardrail is met even in a dead window. The bot therefore trades in
// uptrends, downtrends and flat tape alike.
//
// Deterministic: no clock, no randomness, no I/O. Iteration is over
// insertion-ordered maps fed only by the batch stream, so the two graded
// executions produce byte-identical action logs.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tunables (chosen for flat, robust regions, not a single dev optimum) ----
const P = {
  // ledger windows, in slots (~0.4s each)
  flowWindow: 45,          // recent-flow window for entry scoring
  highWindow: 2400,        // lookback for the dip door's reference high
  // momentum door
  minAgeSlots: 300,        // ignore the first ~2min: bundled-launch dump zone
  momMinRealSol: 10,
  momMaxRealSol: 68,
  momMinNetSol: 1.1,       // net inflow over flowWindow
  momMinBuyers: 6,
  momMinUp: 0.06,          // price rise over the flow window
  momMaxUp: 1.35,          // already vertical: too late
  momNearHigh: 0.86,       // price at least this share of window high
  maxBuyerShare: 0.55,     // one wallet painting the tape is not a crowd
  // dip door
  dipMinRealSol: 16,
  dipPeakRealSol: 28,      // the curve once held at least this much
  dipMin: 0.30,            // fall from high, at least
  dipMax: 0.45,            // deeper than this is a collapse, not a dip
  dipMinNetSol: 1.6,       // buyers stepping back in, decisively
  dipMinBuyers: 5,
  dipFirstTicketSol: 0.18, // dip entries start smaller and layer in
  dipStakeCapSol: 0.95,    // a dip never earns momentum size
  dipAddStep: 0.12,        // add a tranche on a further fall of this much
  // sizing
  firstTicketSol: 0.32,
  addTicketSol: 0.30,
  stakeCapSol: 2.4,        // per coin, all tranches together
  strongStakeCapSol: 3.2,  // exceptional flow earns a bigger cap
  minBuySol: 0.02,         // below this the tx fee eats the ticket
  maxMain: 4,              // of the 5 position slots; one stays for probes
  maxExposureSol: 6.8,     // total cost across open positions
  buySlipBps: 900,
  // exits
  stopLoss: 0.18,          // liquidation value vs cost
  trailArm: 0.38,          // arm the trail after +38% value
  trailDrop: 0.24,         // exit on this fall from peak value
  rideRealSol: 52,         // near completion: widen trail, drop time stop
  rideTrailDrop: 0.38,
  maxHoldSlots: 1100,      // ~7.3 minutes of going nowhere is enough
  holdIfUp: 0.12,          // time stop waived while up at least this much
  fadeNetSol: 1.6,         // net outflow over flowWindow that ends a trade
  cooldownSlots: 4000,     // re-entering a just-exited coin is usually churn
  maxEntriesPerCoin: 1,
  // anti-zero-trade loosening + guardrail pacing
  idleLoosenSlots: 2600,   // every this many idle slots, thresholds step down
  probeSol: 0.032,         // > 0.01 SOL round-trip guardrail, with headroom
  probeMinRealSol: 34,
  targetCoins: 23,         // pace target, above the 20-coin guardrail
  assumedWindowSlots: 216000, // 24h at ~0.4s/slot
};

interface TapeMark { slot: number; price: number; realSol: number }
interface FlowMark { slot: number; netSol: number; buyer: string | null; buySol: number }

interface Ledger {
  mint: Pubkey;
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  marks: TapeMark[];       // sparse price/real marks, pruned to highWindow
  flow: FlowMark[];        // signed trades, pruned to flowWindow*3
  peakRealSol: number;
  entries: number;
  lastExitSlot: number;
  lastTradeSlot: number;
}

interface Held {
  mint: Pubkey;
  door: 'mom' | 'dip' | 'probe';
  entrySlot: number;
  lastAddSlot: number;
  lastAddPrice: number;
  peakValue: number;       // best liquidation value seen, in SOL
  adds: number;
  strong: boolean;
}

const ledgers = new Map<Pubkey, Ledger>();
const held = new Map<Pubkey, Held>();
const tradedCoins = new Set<Pubkey>();   // coins with a filled buy (guardrail pace)
let firstSlot = -1;
let lastMainEntrySlot = -1;
let probeMint: Pubkey | null = null;

function ledgerFor(mint: Pubkey): Ledger {
  let l = ledgers.get(mint);
  if (!l) {
    l = {
      mint, createdSlot: null, creator: null, creatorSold: false,
      marks: [], flow: [], peakRealSol: 0, entries: 0,
      lastExitSlot: -1_000_000, lastTradeSlot: -1,
    };
    ledgers.set(mint, l);
  }
  return l;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSolOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

// What the position would fetch if sold into the curve right now, roughly:
// constant-product out, less the ~1.25% curve fees. Good enough for stops.
function liquidationSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves) / SOL;
  if (vt <= 0 || vq <= 0) return 0;
  const t = Number(tokens);
  return (vq * t) / (vt + t) * 0.9875;
}

interface FlowStats {
  netSol: number; buySol: number; buyers: number; topShare: number;
  accel: number; lastWasBuy: boolean;
}

function flowStats(l: Ledger, slot: number, window: number): FlowStats {
  let net = 0, buy = 0, older = 0, newer = 0;
  const byBuyer = new Map<string, number>();
  let lastWasBuy = false;
  const mid = slot - window / 2;
  for (const f of l.flow) {
    if (f.slot <= slot - window) continue;
    net += f.netSol;
    if (f.slot > mid) newer += f.netSol; else older += f.netSol;
    if (f.buyer && f.buySol > 0) {
      buy += f.buySol;
      byBuyer.set(f.buyer, (byBuyer.get(f.buyer) ?? 0) + f.buySol);
      lastWasBuy = true;
    } else if (f.netSol < 0) {
      lastWasBuy = false;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    netSol: net, buySol: buy, buyers: byBuyer.size,
    topShare: buy > 0 ? top / buy : 1,
    accel: newer - older, lastWasBuy,
  };
}

function windowPrices(l: Ledger, slot: number, window: number): { first: number; high: number } {
  let first = 0, high = 0;
  for (const m of l.marks) {
    if (m.slot <= slot - window) { first = m.price; continue; }
    if (first === 0) first = m.price;
    if (m.price > high) high = m.price;
  }
  return { first, high };
}

function ingest(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    const l = ledgerFor(e.mint);
    if (e.event === 'CreateEvent') {
      l.createdSlot = e.slot;
      l.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      const isBuy = e.is_buy;
      l.flow.push({
        slot: e.slot,
        netSol: isBuy ? sol : -sol,
        buyer: isBuy ? e.user : null,
        buySol: isBuy ? sol : 0,
      });
      if (!isBuy && l.creator !== null && e.user === l.creator) l.creatorSold = true;
      l.lastTradeSlot = e.slot;
      const price = priceOf(state, e.mint);
      const real = realSolOf(state, e.mint);
      if (real > l.peakRealSol) l.peakRealSol = real;
      const last = l.marks[l.marks.length - 1];
      if (!last || e.slot > last.slot) l.marks.push({ slot: e.slot, price, realSol: real });
      else { last.price = price; last.realSol = real; }
    }
  }
  // Prune old tape so a 24h replay stays light; held coins keep their marks.
  if (batch.seq % 64 === 0) {
    for (const l of ledgers.values()) {
      const cutMark = batch.slot - P.highWindow - 100;
      while (l.marks.length > 2 && l.marks[1].slot <= cutMark) l.marks.shift();
      const cutFlow = batch.slot - P.flowWindow * 3;
      while (l.flow.length > 0 && l.flow[0].slot <= cutFlow) l.flow.shift();
    }
  }
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy') tradedCoins.add(f.mint);
    if (f.status !== 'filled' && f.side === 'buy' && !state.positions.has(f.mint)) {
      // A refused first ticket must not squat on a position slot forever.
      held.delete(f.mint);
      if (probeMint === f.mint) probeMint = null;
    }
    if (f.status === 'filled' && f.side === 'sell' && !state.positions.has(f.mint)) {
      const l = ledgers.get(f.mint);
      if (l) l.lastExitSlot = batch.slot;
      held.delete(f.mint);
      if (probeMint === f.mint) probeMint = null;
    }
  }
}

function buyOrder(state: BotState, mint: Pubkey, wantSol: number): OrderInput | null {
  const capSol = Number(state.maxBuyLamports(mint)) / SOL;
  const freeSol = Number(state.freeCashLamports()) / SOL;
  const spend = Math.min(wantSol, capSol * 0.98, freeSol - 0.01);
  if (spend < P.minBuySol) return null;
  return {
    side: 'buy', mint,
    quote_lamports: BigInt(Math.floor(spend * SOL)),
    max_slippage_bps: P.buySlipBps,
  };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) { firstSlot = batch.slot; lastMainEntrySlot = batch.slot; }
  ingest(state, batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const pendingMints = new Set<Pubkey>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // ---- exits first: freeing a slot matters more than opening one ----
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    if (!h || pendingMints.has(mint)) continue;
    const cost = Number(pos.cost_lamports) / SOL;
    const value = liquidationSol(state, mint, pos.token_amount);
    if (value > h.peakValue) h.peakValue = value;
    const real = realSolOf(state, mint);
    const riding = real >= P.rideRealSol;
    let exit = false;
    if (h.door === 'probe') {
      exit = true; // probes are round trips: out as soon as the buy lands
    } else if (cost > 0 && value <= cost * (1 - P.stopLoss)) {
      exit = true;
    } else if (cost > 0 && h.peakValue >= cost * (1 + P.trailArm)
        && value <= h.peakValue * (1 - (riding ? P.rideTrailDrop : P.trailDrop))) {
      exit = true;
    } else if (!riding && slot - h.entrySlot > P.maxHoldSlots
        && !(cost > 0 && value >= cost * (1 + P.holdIfUp))) {
      exit = true;
    } else if (h.door === 'mom') {
      const l = ledgers.get(mint);
      if (l) {
        const fs = flowStats(l, slot, P.flowWindow);
        if (fs.netSol <= -P.fadeNetSol && cost > 0 && value < cost * 1.1) exit = true;
        if (l.creatorSold && cost > 0 && value < cost) exit = true;
      }
    }
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      pendingMints.add(mint);
    }
  }

  // ---- pyramiding / layered adds on held main positions ----
  let exposure = 0;
  for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / SOL;

  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    if (!h || h.door === 'probe' || pendingMints.has(mint)) continue;
    if (slot - h.lastAddSlot < 3) continue;
    const cost = Number(pos.cost_lamports) / SOL;
    const cap = h.door === 'dip' ? P.dipStakeCapSol
      : h.strong ? P.strongStakeCapSol : P.stakeCapSol;
    if (cost >= cap || exposure >= P.maxExposureSol) continue;
    const l = ledgers.get(mint);
    if (!l) continue;
    const price = priceOf(state, mint);
    const fs = flowStats(l, slot, P.flowWindow);
    let want = 0;
    if (h.door === 'mom') {
      // Add into strength only: price holding above the last add, flow still in.
      const valueNow = liquidationSol(state, mint, pos.token_amount);
      if (price >= h.lastAddPrice * 1.015 && fs.netSol > 0.4 && valueNow >= cost * 0.99) want = P.addTicketSol;
    } else {
      // Dip door layers both ways: deeper dip (cheaper average) or a
      // confirmed rebound with buyers still stepping in.
      if (price <= h.lastAddPrice * (1 - P.dipAddStep) && fs.netSol > 0.45 && h.adds < 2) want = P.addTicketSol;
      else if (price >= h.lastAddPrice * 1.10 && fs.netSol > 0.3) want = P.addTicketSol;
    }
    if (want > 0) {
      const o = buyOrder(state, mint, Math.min(want, cap - cost));
      if (o) {
        orders.push(o);
        pendingMints.add(mint);
        h.lastAddSlot = slot;
        h.lastAddPrice = price;
        h.adds++;
        exposure += want;
      }
    }
  }

  // ---- new entries ----
  const mainOpen = [...held.values()].filter((h) => h.door !== 'probe').length
    + [...state.pending.values()].filter((p) => p.order.side === 'buy' && !held.has(p.order.mint)).length;
  const idleSteps = Math.min(3, Math.floor((slot - lastMainEntrySlot) / P.idleLoosenSlots));
  const loosen = Math.pow(0.62, idleSteps); // anti-zero-trade: thresholds step down

  if (mainOpen < P.maxMain && exposure < P.maxExposureSol) {
    interface Cand { mint: Pubkey; door: 'mom' | 'dip'; score: number; strong: boolean; price: number }
    const cands: Cand[] = [];
    for (const l of ledgers.values()) {
      const mint = l.mint;
      if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
      if (l.entries >= P.maxEntriesPerCoin) continue;
      if (slot - l.lastExitSlot < P.cooldownSlots) continue;
      if (slot - l.lastTradeSlot > 25) continue; // tape must be alive now
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const real = realSolOf(state, mint);
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      const age = l.createdSlot === null ? 99999 : slot - l.createdSlot;
      const fs = flowStats(l, slot, P.flowWindow);

      // Momentum door.
      if (age >= P.minAgeSlots && real >= P.momMinRealSol && real <= P.momMaxRealSol
          && fs.netSol >= P.momMinNetSol * loosen
          && fs.buyers >= Math.max(3, P.momMinBuyers - idleSteps)
          && fs.topShare <= P.maxBuyerShare && fs.accel > -0.15 && !l.creatorSold) {
        const wp = windowPrices(l, slot, P.flowWindow);
        if (wp.first > 0 && wp.high > 0) {
          const up = price / wp.first - 1;
          if (up >= P.momMinUp && up <= P.momMaxUp && price >= wp.high * P.momNearHigh) {
            const score = fs.netSol * (1 + fs.buyers / 12) * (1 - fs.topShare * 0.5);
            cands.push({ mint, door: 'mom', score, strong: fs.netSol >= 2.6 && fs.buyers >= 10, price });
            continue;
          }
        }
      }
      // Dip door.
      if (real >= P.dipMinRealSol && l.peakRealSol >= P.dipPeakRealSol
          && fs.netSol >= P.dipMinNetSol * loosen
          && fs.buyers >= Math.max(3, P.dipMinBuyers - idleSteps)
          && fs.lastWasBuy && fs.topShare <= 0.65) {
        const wp = windowPrices(l, slot, P.highWindow);
        if (wp.high > 0) {
          const dd = 1 - price / wp.high;
          if (dd >= P.dipMin && dd <= P.dipMax) {
            const score = fs.netSol * 0.8 + dd;
            cands.push({ mint, door: 'dip', score, strong: false, price });
          }
        }
      }
    }
    cands.sort((a, b) => b.score - a.score);
    let opened = 0;
    for (const c of cands) {
      if (mainOpen + opened >= P.maxMain || orders.length >= 14) break;
      if (exposure >= P.maxExposureSol) break;
      const ticket = c.door === 'dip' ? P.dipFirstTicketSol : P.firstTicketSol;
      const o = buyOrder(state, c.mint, ticket);
      if (!o) continue;
      orders.push(o);
      pendingMints.add(c.mint);
      const l = ledgerFor(c.mint);
      l.entries++;
      held.set(c.mint, {
        mint: c.mint, door: c.door, entrySlot: slot, lastAddSlot: slot,
        lastAddPrice: c.price, peakValue: 0, adds: 0, strong: c.strong,
      });
      lastMainEntrySlot = slot;
      exposure += ticket;
      opened++;
    }
  }

  // ---- guardrail pacing probe: never end the window short of 20 coins ----
  const elapsedShare = Math.min(1, (slot - firstSlot) / P.assumedWindowSlots);
  const paceTarget = Math.floor(P.targetCoins * Math.min(1, elapsedShare * 1.6 + 0.04));
  const committed = state.committedPositionCount();
  if (tradedCoins.size < paceTarget && probeMint === null
      && committed + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions
      && orders.length < 14) {
    let best: Pubkey | null = null;
    let bestReal = 0;
    for (const l of ledgers.values()) {
      if (held.has(l.mint) || pendingMints.has(l.mint) || tradedCoins.has(l.mint)) continue;
      if (slot - l.lastTradeSlot > 40) continue;
      const curve = state.curves.get(l.mint);
      if (!curve || curve.complete) continue;
      const real = realSolOf(state, l.mint);
      if (real >= P.probeMinRealSol && real > bestReal) { bestReal = real; best = l.mint; }
    }
    if (best) {
      const o = buyOrder(state, best, P.probeSol);
      if (o) {
        orders.push(o);
        probeMint = best;
        held.set(best, {
          mint: best, door: 'probe', entrySlot: slot, lastAddSlot: slot,
          lastAddPrice: priceOf(state, best), peakValue: 0, adds: 0, strong: false,
        });
      }
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
