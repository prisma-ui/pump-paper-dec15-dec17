// Floodgate Momentum — pump.fun 6h paper sprint bot.
// Protocol: NDJSON on stdin. A hello line opens the run, then one batch
// per slot window carrying events, marks, fills and the account; we answer
// every batch with exactly one reply echoing its seq, holding our orders.
// Strategy in one breath: buy early, broad-based momentum (many distinct
// buyers pushing price up on real volume), size by pool depth, then let a
// take-profit ladder plus a trailing stop harvest the right tail while a
// hard stop and a time stop cut the many coins that simply die.

type AnyObj = Record<string, any>;

const LAMPORTS = 1_000_000_000;
const MAX_POSITIONS = 5;
const TARGET_DISTINCT = 24;          // guardrail asks 20 round trips
const BASE_TICKET_SOL = 0.22;        // per-coin ticket before depth cap
const MIN_TICKET_SOL = 0.03;         // round-trip minimum is 0.01 SOL
const HARD_STOP = -0.34;             // exit if down 34% from entry mark
const TRAIL_ARM = 0.45;              // trailing stop arms after +45%
const TRAIL_GAP = 0.32;              // ...and exits 32% below the peak
const LADDER: Array<[number, number]> = [
  [0.7, 0.35],                       // +70%: bank 35% of the position
  [1.8, 0.4],                        // +180%: bank 40% of what remains
  [4.0, 0.5],                        // +400%: bank half of what remains
];
const STALE_SLOTS = 1100;            // ~7 min with no real progress: leave
const MAX_HOLD_SLOTS = 5200;         // ~35 min absolute cap per coin
const COOLDOWN_SLOTS = 40;           // min slots between buys of new coins

interface Coin {
  mint: string;
  creator: string;
  bornSlot: number;
  firstPrice: number;
  price: number;
  realSol: number;                   // real quote reserves, in SOL
  trades: Array<{ slot: number; buy: boolean; sol: number; user: string }>;
  creatorSold: boolean;
  completed: boolean;                // bonding curve completed
  lastTradeSlot: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  ladderStep: number;
  pendingSince: number;              // slot of last order we sent, -1 none
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
let firstSlot = -1;
let lastBuySlot = -10000;
let orderCounter = 0;
let cashLamports = 10 * LAMPORTS;

function num(v: any): number {
  const n = typeof v === "string" ? Number(v) : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function priceOf(virtualQuote: any, virtualToken: any): number {
  const q = num(virtualQuote);
  const t = num(virtualToken);
  return t > 0 ? q / t : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, creator: "", bornSlot: slot, firstPrice: 0, price: 0,
      realSol: 0, trades: [], creatorSold: false, completed: false,
      lastTradeSlot: slot,
    };
    coins.set(mint, c);
  }
  return c;
}

function ingestEvent(ev: AnyObj, batchSlot: number): void {
  const slot = typeof ev.slot === "number" ? ev.slot : batchSlot;
  if (ev.event === "CreateEvent" && ev.mint) {
    const c = getCoin(ev.mint, slot);
    c.creator = String(ev.creator ?? ev.user ?? "");
    c.bornSlot = slot;
    const p = priceOf(ev.virtual_sol_reserves ?? ev.virtual_quote_reserves,
      ev.virtual_token_reserves);
    if (p > 0) { c.price = p; c.firstPrice = p; }
    return;
  }
  if (ev.event === "CompleteEvent" && ev.mint) {
    getCoin(ev.mint, slot).completed = true;
    return;
  }
  if (ev.event !== "TradeEvent" || !ev.mint) return;
  const c = getCoin(ev.mint, slot);
  if (!c.creator && ev.creator) c.creator = String(ev.creator);
  const p = priceOf(
    ev.virtual_quote_reserves ?? ev.virtual_sol_reserves,
    ev.virtual_token_reserves);
  if (p > 0) {
    c.price = p;
    if (c.firstPrice === 0) c.firstPrice = p;
  }
  const real = num(ev.real_quote_reserves ?? ev.real_sol_reserves);
  if (real > 0) c.realSol = real / LAMPORTS;
  const sol = num(ev.quote_amount ?? ev.sol_amount) / LAMPORTS;
  const user = String(ev.user ?? "");
  c.trades.push({ slot, buy: ev.is_buy === true, sol, user });
  if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
  c.lastTradeSlot = slot;
  if (ev.is_buy !== true && user && user === c.creator) c.creatorSold = true;
}

function ingestMark(m: AnyObj, batchSlot: number): void {
  if (!m.mint) return;
  const c = getCoin(m.mint, batchSlot);
  const p = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
  if (p > 0) {
    c.price = p;
    if (c.firstPrice === 0) c.firstPrice = p;
  }
  const real = num(m.real_quote_reserves);
  if (real > 0) c.realSol = real / LAMPORTS;
}

// Momentum quality of a coin we do not hold. Higher is better; -1 rejects.
function scoreCoin(c: Coin, slot: number, relax: number): number {
  if (c.completed || c.creatorSold || c.price <= 0) return -1;
  if (everBought.has(c.mint) || held.has(c.mint)) return -1;
  const age = slot - c.bornSlot;
  if (age < 6 || age > 2600 + relax * 2600) return -1;
  if (c.realSol < 0.8 || c.realSol > 72) return -1;
  const windowSlots = 150;
  let buySol = 0, sellSol = 0, buys = 0;
  const buyers = new Map<string, number>();
  for (const t of c.trades) {
    if (slot - t.slot > windowSlots) continue;
    if (t.buy) {
      buySol += t.sol; buys++;
      buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  const minBuySol = 0.85 - relax * 0.45;
  const minBuyers = Math.max(3, 5 - Math.floor(relax * 3));
  if (buySol < minBuySol || buys < 5 || buyers.size < minBuyers) return -1;
  const flow = buySol + sellSol;
  if (flow <= 0 || buySol / flow < 0.66 - relax * 0.08) return -1;
  let biggest = 0;
  for (const v of buyers.values()) biggest = Math.max(biggest, v);
  if (biggest / buySol > 0.52) return -1;      // one wallet painting it
  const lift = c.firstPrice > 0 ? c.price / c.firstPrice - 1 : 0;
  if (lift < 0.12 - relax * 0.1 || lift > 3.2) return -1;
  if (slot - c.lastTradeSlot > 60) return -1;  // momentum already cold
  const breadth = Math.min(buyers.size, 14) / 14;
  const pressure = buySol / flow;
  const depthBonus = Math.min(c.realSol, 30) / 30;
  const youthBonus = 1 - Math.min(age, 2600) / 2600;
  return breadth * 2.2 + pressure * 1.6 + Math.min(buySol, 6) / 6 * 1.8
    + depthBonus * 0.9 + youthBonus * 0.7 + Math.min(lift, 1.5) * 0.5;
}

function ticketLamports(c: Coin): number {
  // Order cap is 100 bps of real reserves; stay at 88 bps for headroom
  // against the two latency slots moving the pool before we fill.
  const depthCap = c.realSol * 0.0088 * LAMPORTS;
  const cashCap = cashLamports * 0.16;
  const want = Math.min(BASE_TICKET_SOL * LAMPORTS, depthCap, cashCap);
  return Math.floor(want);
}

function decide(batch: AnyObj): AnyObj[] {
  const slot: number = batch.slot ?? 0;
  if (firstSlot < 0) firstSlot = slot;
  const orders: AnyObj[] = [];
  const account = batch.account ?? {};
  cashLamports = num(account.cash_lamports) || cashLamports;
  const positions: AnyObj[] = Array.isArray(account.positions)
    ? account.positions : [];
  const posByMint = new Map<string, AnyObj>();
  for (const p of positions) posByMint.set(p.mint, p);

  // Reconcile our book with the account truth.
  for (const mint of [...held.keys()]) {
    if (!posByMint.has(mint)) held.delete(mint);
  }
  for (const p of positions) {
    if (!held.has(p.mint)) {
      const c = coins.get(p.mint);
      held.set(p.mint, {
        entrySlot: slot,
        entryPrice: c && c.price > 0 ? c.price : 0,
        peakPrice: c ? c.price : 0,
        ladderStep: 0,
        pendingSince: -1,
      });
      everBought.add(p.mint);
    }
  }
  for (const f of batch.fills ?? []) {
    const h = held.get(f.mint);
    if (h) h.pendingSince = -1;
    if (f.side === "buy" && f.status === "filled") everBought.add(f.mint);
  }

  // --- exits first: they free slots and cash for the next candidate ---
  for (const p of positions) {
    const c = coins.get(p.mint);
    const h = held.get(p.mint);
    if (!c || !h || c.price <= 0) continue;
    if (h.entryPrice <= 0) h.entryPrice = c.price;
    h.peakPrice = Math.max(h.peakPrice, c.price);
    if (h.pendingSince >= 0 && slot - h.pendingSince < 14) continue;
    const gain = c.price / h.entryPrice - 1;
    const age = slot - h.entrySlot;
    // Fresh distribution: heavy recent selling into a fading price is
    // the classic pump.fun top, so leave before the stop is reached.
    let recentBuy = 0, recentSell = 0;
    for (const t of c.trades) {
      if (slot - t.slot > 90) continue;
      if (t.buy) recentBuy += t.sol; else recentSell += t.sol;
    }
    const distributing = recentSell > 0.9 && recentSell > recentBuy * 2.1
      && c.price < h.peakPrice * 0.86;
    let sellFraction = 0;
    if (c.completed || c.creatorSold || distributing) sellFraction = 1;
    else if (gain <= HARD_STOP) sellFraction = 1;
    else if (gain >= TRAIL_ARM && c.price <= h.peakPrice * (1 - TRAIL_GAP)) {
      sellFraction = 1;
    } else if (age > MAX_HOLD_SLOTS) sellFraction = 1;
    else if (age > STALE_SLOTS && gain < 0.18) sellFraction = 1;
    else if (h.ladderStep < LADDER.length && gain >= LADDER[h.ladderStep][0]) {
      sellFraction = LADDER[h.ladderStep][1];
      h.ladderStep++;
    }
    if (sellFraction <= 0) continue;
    const total = BigInt(p.token_amount ?? "0");
    if (total <= 0n) continue;
    const amount = sellFraction >= 1
      ? total
      : (total * BigInt(Math.round(sellFraction * 1000))) / 1000n;
    if (amount <= 0n) continue;
    orders.push({
      side: "sell",
      client_id: `x${++orderCounter}`,
      mint: p.mint,
      token_amount: amount.toString(),
      max_slippage_bps: 2800,
    });
    h.pendingSince = slot;
  }

  // --- entries: fill free slots with the best fresh momentum ---
  const elapsed = slot - firstSlot;
  const progress = Math.min(1, elapsed / 54000);   // ~6h of slots
  const paceNeeded = TARGET_DISTINCT * progress;
  const behind = Math.max(0, paceNeeded - everBought.size);
  const relax = Math.min(1, behind / 8 + Math.max(0, progress - 0.72) * 1.6);
  let freeSlots = MAX_POSITIONS - positions.length
    + orders.filter((o) => o.side === "sell").length;
  if (freeSlots > 0 && slot - lastBuySlot >= COOLDOWN_SLOTS
      && cashLamports > MIN_TICKET_SOL * LAMPORTS) {
    const ranked: Array<[number, Coin]> = [];
    for (const c of coins.values()) {
      const s = scoreCoin(c, slot, relax);
      if (s > 0) ranked.push([s, c]);
    }
    ranked.sort((a, b) => b[0] - a[0] || (a[1].mint < b[1].mint ? -1 : 1));
    for (const [, c] of ranked) {
      if (freeSlots <= 0 || orders.length >= 12) break;
      const ticket = ticketLamports(c);
      if (ticket < MIN_TICKET_SOL * LAMPORTS) continue;
      orders.push({
        side: "buy",
        client_id: `b${++orderCounter}`,
        mint: c.mint,
        quote_lamports: String(ticket),
        max_slippage_bps: 2200,
      });
      everBought.add(c.mint);
      held.set(c.mint, {
        entrySlot: slot, entryPrice: c.price, peakPrice: c.price,
        ladderStep: 0, pendingSince: slot,
      });
      cashLamports -= ticket;
      lastBuySlot = slot;
      freeSlots--;
      // One fresh buy per batch keeps entries staggered across slots,
      // unless we are badly behind the distinct-mint pace late on.
      if (relax < 0.85) break;
    }
  }
  return orders.slice(0, 16);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf("\n");
    if (!line) continue;
    let msg: AnyObj;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === "hello") {
      cashLamports = num(msg.capital?.lamports) || cashLamports;
      continue;
    }
    if (msg.type !== "batch") continue;
    const slot: number = msg.slot ?? 0;
    for (const ev of msg.events ?? []) ingestEvent(ev, slot);
    for (const m of msg.marks ?? []) ingestMark(m, slot);
    let orders: AnyObj[] = [];
    try { orders = decide(msg); } catch { orders = []; }
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    // Prune dead coins so the map stays small over six hours.
    if (coins.size > 6000) {
      for (const [mint, c] of coins) {
        if (!held.has(mint) && slot - c.lastTradeSlot > 4000) {
          coins.delete(mint);
        }
      }
    }
  }
});
