// Pump.fun Replay Sprint — paper trading bot (protocol agent-fun/replay/v2).
//
// Strategy (own design): early-momentum breakout on newly launched tokens.
//  - Watch every mint from its first trade. Enter only while it is young,
//    several distinct buyers are pushing it up, buy volume dominates sell
//    volume, price has risen clearly off its first print but has not yet
//    gone parabolic, and price is still near its high (momentum alive).
//  - Small fixed size per token, few open positions, never all-in.
//  - Exit with a trailing stop off the peak, a hard stop under entry, a
//    half take-profit at 2x, a time stop, and an immediate exit when the
//    bonding curve completes or the token goes stale.
//  - Pure stdin/stdout: no files, no network, no timers, no randomness.
//
// Wire format: NDJSON on stdin (hello, batch..., done); exactly one reply
// per batch, echoing its seq. All u64 values are decimal strings.

import * as readline from "node:readline";

// ---- tunable strategy constants (slots; a Solana slot is ~0.4s) ----
const ENTRY_AGE_MAX = 3600; // only enter within this many slots of first sight
const ENTRY_MIN_BUYS = 6; // minimum buy trades seen before entry
const ENTRY_MIN_BUYERS = 5; // minimum distinct buyers before entry
const ENTRY_BUY_DOM_NUM = 2; // buy SOL must be >= this x sell SOL
const ENTRY_MOM_MIN = 1.25; // price must be >= this x first price
const ENTRY_MOM_MAX = 4.0; // ... but no more than this x first price (no chasing tops)
const ENTRY_NEAR_HIGH = 0.9; // price must be within 10% of its high
const ENTRY_RECENT = 600; // last trade must be within this many slots
const RISK_BPS_OF_CAPITAL = 200; // 2% of starting capital per entry
const MAX_POSITIONS = 8; // our own cap (also bounded by hello caps)
const TRAIL_STOP = 0.8; // sell all if price falls to 80% of peak
const HARD_STOP = 0.7; // sell all if price falls to 70% of entry
const TAKE_PROFIT = 2.0; // sell half at 2x entry
const TIME_STOP_SLOTS = 9000; // sell all if held longer than this
const STALE_SLOTS = 2400; // sell all if no trade for this long
const REBUY_COOLDOWN = 1200; // slots after an exit before re-entering a mint
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 300;
const PRUNE_AGE_SLOTS = 20000; // drop state for long-dead unheld mints

// ---- per-mint market state ----
interface MintState {
  firstSlot: number;
  firstPrice: number;
  high: number;
  lastPrice: number;
  lastSlot: number;
  buySol: bigint;
  sellSol: bigint;
  buyCount: number;
  buyers: Set<string>;
  complete: boolean;
}

// ---- our position bookkeeping (amounts come from the account each batch) ----
interface PosInfo {
  entryPrice: number;
  peak: number;
  enteredSlot: number;
  soldHalf: boolean;
}

const mints = new Map<string, MintState>();
const positions = new Map<string, PosInfo>();
const pendingBuys = new Map<string, string>(); // clientId -> mint
const pendingMints = new Set<string>(); // mints with a buy in flight
const pendingSince = new Map<string, number>(); // clientId -> batch seq
const cooldownUntil = new Map<string, number>(); // mint -> slot
let orderCounter = 0;
let batchSeq = 0;

let capitalLamports = 0n;
let cashLamports = 0n;
let maxOpenPositions = 8;
let maxOrderBpsOfRealReserve = 0;
let maxOrdersPerBatch = 10;
let latencySlots = 0;
let feeBps = 0; // protocol + creator fallback, bps
let txFeeLamports = 0n; // base + priority, per order
let haveHello = false;

function priceOf(vSol: string, vTok: string): number {
  const s = Number(BigInt(vSol));
  const t = Number(BigInt(vTok));
  if (t <= 0 || s <= 0) return 0;
  return s / t;
}

function getMint(mint: string, slot: number, price: number): MintState {
  let st = mints.get(mint);
  if (!st) {
    st = {
      firstSlot: slot,
      firstPrice: price > 0 ? price : 0,
      high: price,
      lastPrice: price,
      lastSlot: slot,
      buySol: 0n,
      sellSol: 0n,
      buyCount: 0,
      buyers: new Set<string>(),
      complete: false,
    };
    mints.set(mint, st);
  }
  return st;
}

function noteTrade(
  st: MintState,
  slot: number,
  price: number,
  isBuy: boolean,
  solAmount: string,
  user: string,
): void {
  if (price > 0) {
    if (st.firstPrice === 0) st.firstPrice = price;
    st.lastPrice = price;
    if (price > st.high) st.high = price;
  }
  st.lastSlot = slot;
  const amt = BigInt(solAmount);
  if (isBuy) {
    st.buySol += amt;
    st.buyCount += 1;
    if (user) st.buyers.add(user);
  } else {
    st.sellSol += amt;
  }
}

function nextClientId(prefix: string): string {
  orderCounter += 1;
  return `${prefix}${orderCounter.toString(36)}`;
}

function onHello(msg: any): void {
  capitalLamports = BigInt(msg.capital?.lamports ?? "0");
  cashLamports = capitalLamports;
  const caps = msg.caps ?? {};
  maxOpenPositions = Math.min(
    MAX_POSITIONS,
    Number(caps.max_open_positions ?? MAX_POSITIONS),
  );
  maxOrderBpsOfRealReserve = Number(caps.max_order_bps_of_real_reserve ?? 0);
  maxOrdersPerBatch = Number(caps.max_orders_per_batch ?? 10);
  latencySlots = Number(msg.latency_slots ?? 0);
  const fees = msg.fees ?? {};
  feeBps =
    Number(fees.protocol_bps_fallback ?? 0) +
    Number(fees.creator_bps_fallback ?? 0);
  txFeeLamports =
    BigInt(fees.base_fee_lamports ?? "0") +
    BigInt(fees.priority_fee_lamports ?? "0");
  haveHello = true;
}

function onFills(fills: any[]): void {
  if (!Array.isArray(fills)) return;
  for (const f of fills) {
    const cid: string = f.client_id ?? "";
    if (pendingBuys.has(cid)) {
      const mint = pendingBuys.get(cid)!;
      pendingBuys.delete(cid);
      pendingMints.delete(mint);
      pendingSince.delete(cid);
      if (f.status === "filled" && f.side === "buy") {
        const quote = BigInt(f.quote_lamports ?? "0");
        const toks = BigInt(f.token_amount ?? "0");
        const entry =
          toks > 0n ? Number(quote) / Number(toks) : 0;
        const cur = positions.get(mint);
        positions.set(mint, {
          entryPrice: entry > 0 ? entry : cur?.entryPrice ?? 0,
          peak: cur?.peak ?? entry,
          enteredSlot: cur?.enteredSlot ?? 0,
          soldHalf: cur?.soldHalf ?? false,
        });
      }
    }
  }
}

function syncPositions(account: any, slot: number): Map<string, bigint> {
  const held = new Map<string, bigint>();
  const list: any[] = account?.positions ?? [];
  for (const p of list) {
    const mint: string = p.mint;
    const amt = BigInt(p.token_amount ?? "0");
    if (amt > 0n) {
      held.set(mint, amt);
      let info = positions.get(mint);
      if (!info) {
        const st = mints.get(mint);
        const px = st && st.lastPrice > 0 ? st.lastPrice : 0;
        info = { entryPrice: px, peak: px, enteredSlot: slot, soldHalf: false };
        positions.set(mint, info);
      }
      const st = mints.get(mint);
      if (st && st.lastPrice > 0 && st.lastPrice > info.peak) {
        info.peak = st.lastPrice;
      }
    }
  }
  // Drop bookkeeping for positions we no longer hold.
  for (const mint of [...positions.keys()]) {
    if (!held.has(mint)) positions.delete(mint);
  }
  return held;
}

// ---- decision logic: one reply per batch ----
function decideBatch(msg: any): any[] {
  const slot: number = Number(msg.slot ?? 0);
  const seq: number = Number(msg.seq ?? 0);
  batchSeq = seq;
  const orders: any[] = [];
  const maxOrders = Math.max(0, maxOrdersPerBatch);

  // 1. Ingest events.
  const events: any[] = msg.events ?? [];
  for (const ev of events) {
    const mint: string = ev.mint ?? "";
    if (!mint) continue;
    const evSlot: number = Number(ev.slot ?? slot);
    if (ev.event === "TradeEvent") {
      const px = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      const st = getMint(mint, evSlot, px);
      noteTrade(st, evSlot, px, ev.is_buy === true, ev.sol_amount ?? "0", ev.user ?? "");
    } else if (ev.event === "CreateEvent") {
      const px = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      getMint(mint, evSlot, px);
    } else if (ev.event === "CompleteEvent") {
      const st = mints.get(mint);
      if (st) st.complete = true;
      else {
        const fresh = getMint(mint, evSlot, 0);
        fresh.complete = true;
      }
    }
  }

  // 2. Marks refresh prices (covers held mints with no trades this batch).
  const marks: any[] = msg.marks ?? [];
  const markPrice = new Map<string, number>();
  const markRealSol = new Map<string, bigint>();
  for (const m of marks) {
    const mint: string = m.mint ?? "";
    if (!mint) continue;
    const px = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    markPrice.set(mint, px);
    markRealSol.set(mint, BigInt(m.real_quote_reserves ?? "0"));
    const st = mints.get(mint);
    if (st) {
      if (px > 0) {
        st.lastPrice = px;
        if (px > st.high) st.high = px;
      }
      st.lastSlot = slot;
    }
  }

  // 3. Fills + account sync (source of truth for what we hold).
  onFills(msg.fills ?? []);
  cashLamports = BigInt(msg.account?.cash_lamports ?? "0");
  const held = syncPositions(msg.account ?? {}, slot);
  // Expire stale pending buys (never filled: assume lost after 200 batches).
  for (const [cid, s] of [...pendingSince.entries()]) {
    if (seq - s > 200) {
      const mint = pendingBuys.get(cid);
      if (mint) pendingMints.delete(mint);
      pendingBuys.delete(cid);
      pendingSince.delete(cid);
    }
  }

  if (!haveHello || maxOrders === 0) return orders;

  const pushOrder = (o: any): boolean => {
    if (orders.length >= maxOrders) return false;
    orders.push(o);
    return true;
  };

  // 4. Exits first: protect capital before opening anything new.
  for (const [mint, amt] of held) {
    const info = positions.get(mint)!;
    const st = mints.get(mint);
    const px = st && st.lastPrice > 0 ? st.lastPrice : markPrice.get(mint) ?? 0;
    if (px <= 0) continue;
    if (px > info.peak) info.peak = px;
    const entry = info.entryPrice > 0 ? info.entryPrice : px;
    let sellAmt: bigint | null = null;
    let why = "";
    if (st?.complete) {
      sellAmt = amt;
      why = "complete";
    } else if (px <= info.peak * TRAIL_STOP) {
      sellAmt = amt;
      why = "trail";
    } else if (px <= entry * HARD_STOP) {
      sellAmt = amt;
      why = "stop";
    } else if (slot - info.enteredSlot > TIME_STOP_SLOTS) {
      sellAmt = amt;
      why = "time";
    } else if (st && slot - st.lastSlot > STALE_SLOTS) {
      sellAmt = amt;
      why = "stale";
    } else if (!info.soldHalf && px >= entry * TAKE_PROFIT) {
      sellAmt = amt / 2n;
      why = "take-half";
    }
    if (sellAmt !== null && sellAmt > 0n) {
      const cid = nextClientId("s");
      if (
        pushOrder({
          side: "sell",
          client_id: cid,
          mint,
          token_amount: sellAmt.toString(),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        })
      ) {
        if (why === "take-half") info.soldHalf = true;
        else cooldownUntil.set(mint, slot + REBUY_COOLDOWN);
      }
    }
  }

  // 5. Entries: young, buyer-led momentum, not extended, near its high.
  const openCount = held.size + pendingBuys.size;
  if (openCount < maxOpenPositions) {
    const baseSize =
      (capitalLamports * BigInt(RISK_BPS_OF_CAPITAL)) / 10000n;
    // Round-trip fee estimate: bps on the quote each way + two tx fees.
    // Skip entries whose expected fee drag alone eats a small win.
    const minSize = (txFeeLamports * 2n * 10000n) / BigInt(Math.max(1, 200 - feeBps * 2));
    const size = baseSize > minSize ? baseSize : minSize;
    const candidates: { mint: string; mom: number; st: MintState }[] = [];
    for (const [mint, st] of mints) {
      if (held.has(mint) || pendingMints.has(mint)) continue;
      if (st.complete) continue;
      if (slot - st.firstSlot > ENTRY_AGE_MAX) continue;
      if (slot - st.lastSlot > ENTRY_RECENT) continue;
      const cd = cooldownUntil.get(mint) ?? 0;
      if (slot < cd) continue;
      if (st.buyCount < ENTRY_MIN_BUYS) continue;
      if (st.buyers.size < ENTRY_MIN_BUYERS) continue;
      if (st.firstPrice <= 0 || st.lastPrice <= 0) continue;
      const mom = st.lastPrice / st.firstPrice;
      if (mom < ENTRY_MOM_MIN || mom > ENTRY_MOM_MAX) continue;
      if (st.lastPrice < st.high * ENTRY_NEAR_HIGH) continue;
      if (st.sellSol > 0n && st.buySol < BigInt(ENTRY_BUY_DOM_NUM) * st.sellSol) continue;
      if (st.buySol <= 0n) continue;
      candidates.push({ mint, mom, st });
    }
    // Strongest momentum first, but cap how many we open per batch.
    candidates.sort((a, b) => b.mom - a.mom);
    for (const c of candidates) {
      if (held.size + pendingBuys.size >= maxOpenPositions) break;
      if (orders.length >= maxOrders) break;
      // Respect the per-order cap vs real reserves.
      let quote = size;
      const realSol = markRealSol.get(c.mint);
      if (maxOrderBpsOfRealReserve > 0 && realSol !== undefined && realSol > 0n) {
        const cap =
          (realSol * BigInt(maxOrderBpsOfRealReserve) * 9n) / 10000n / 10n;
        if (cap < quote) quote = cap;
      }
      if (quote <= 0n) continue;
      // Keep a cash buffer: never spend the last of our cash on entries.
      const need = quote + txFeeLamports + (quote * BigInt(feeBps)) / 10000n;
      if (cashLamports < need * 2n) continue;
      const cid = nextClientId("b");
      if (
        pushOrder({
          side: "buy",
          client_id: cid,
          mint: c.mint,
          quote_lamports: quote.toString(),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        })
      ) {
        pendingBuys.set(cid, c.mint);
        pendingMints.add(c.mint);
        pendingSince.set(cid, seq);
        cashLamports -= need;
      }
    }
  }

  // 6. Occasional prune of dead mint state (bounded memory, no file I/O).
  if (seq % 500 === 0) {
    for (const [mint, st] of [...mints.entries()]) {
      if (!held.has(mint) && slot - st.lastSlot > PRUNE_AGE_SLOTS) {
        mints.delete(mint);
        cooldownUntil.delete(mint);
      }
    }
  }

  return orders;
}

// ---- main loop ----
async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const text = line.trim();
    if (!text) continue;
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      continue;
    }
    if (msg?.type === "hello") {
      onHello(msg);
    } else if (msg?.type === "batch") {
      const orders = decideBatch(msg);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
      );
    } else if (msg?.type === "done") {
      break;
    }
  }
  process.exit(0);
}

main().catch(() => process.exit(1));
