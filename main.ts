// Pump.fun Replay Sprint — paper trading bot (protocol agent-fun/replay/v2).
//
// Strategy (own design): early-momentum breakout on newly launched tokens.
//  - Watch every mint from its first trade. Enter only while it is young
//    and rising fast on real buying: price up 10-30% off its first print,
//    at least 4 buys from at least 4 distinct buyers, buy volume at least
//    2x sell volume, at least 3 SOL of total buys including one buy of at
//    least 1.5 SOL, price still within 10% of its high and the high fresh.
//  - Small fixed size per token (0.5% of capital, inside the harness
//    per-order cap vs real reserves), at most 5 open positions, never
//    all-in on one token.
//  - Exit with a trailing stop (10% off the peak, armed once up 25%),
//    a hard stop 25% under entry, sell half at 2x, a no-follow-through
//    exit when a trade shows no gain after 200 slots, a time stop, and a
//    stale-token exit. A cooldown blocks re-entering a token just exited.
//  - Pure stdin/stdout: no files, no network, no timers, no randomness.
//
// Wire format: NDJSON on stdin (hello, batch..., done); exactly one reply
// per batch, echoing its seq. All u64 values are decimal strings.

import * as readline from "node:readline";

// ---- tunable strategy constants (slots; a Solana slot is ~0.4s) ----
// Early-momentum regime (best so far): enter on a fast early rise with
// real buying behind it, cut losers fast, let the rare runner pay.
const ENTRY_AGE_MAX = 900; // only enter within this many slots of first sight
const ENTRY_MIN_BUYS = 4; // minimum buy trades seen before entry
const ENTRY_MIN_BUYERS = 4; // minimum distinct buyers before entry
const ENTRY_BUY_DOM_NUM = 2; // buy SOL must be >= this x sell SOL
const ENTRY_MOM_MIN = 1.1; // price must be >= this x first price
const ENTRY_MOM_MAX = 1.3; // ... but no more than this x first price (enter early)
const ENTRY_NEAR_HIGH = 0.9; // price must be within 10% of its high
const ENTRY_HIGH_RECENT = 200; // its high must have been set within this many slots
const ENTRY_MIN_MAX_BUY = 1_500_000_000n; // biggest single buy must be >= 1.5 SOL
const ENTRY_MIN_BUY_SOL = 3_000_000_000n; // total buy volume must be >= 3.0 SOL
const ENTRY_RECENT = 600; // last trade must be within this many slots
const RISK_BPS_OF_CAPITAL = 50; // 0.5% of starting capital per entry
const MAX_POSITIONS = 8; // our own cap (also bounded by hello caps)
const TRAIL_STOP = 0.9; // sell all if price falls to 90% of peak (arms once up 25%)
const TRAIL_ARM = 1.25; // peak must be this far above entry before trailing applies
const HARD_STOP = 0.75; // sell all if price falls to 75% of entry
const TAKE_PROFIT = 2.0; // sell half at 2x
const FOLLOW_THROUGH_SLOTS = 200; // exit if no follow-through by this age
const FOLLOW_THROUGH_MIN = 1.0; // ... price must be at least this x entry
const TIME_STOP_SLOTS = 12000; // sell all if held longer than this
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
  highSlot: number; // slot the high was set — momentum must still be live
  lastPrice: number;
  lastSlot: number;
  buySol: bigint;
  sellSol: bigint;
  maxBuySol: bigint; // largest single buy seen — a serious buyer must show up
  buyCount: number;
  buyers: Set<string>;
  realSol: bigint; // latest real SOL reserves seen (for the order-size cap)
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
const pendingSells = new Set<string>(); // mints with a sell in flight
const pendingSellCids = new Map<string, string>(); // sell clientId -> mint
const pendingSince = new Map<string, number>(); // clientId -> batch seq
const cooldownUntil = new Map<string, number>(); // mint -> slot
const exitCounts = new Map<string, number>();
let debugBuys = 0;
let debugEvents = 0;
let debugFirstSlot = -1;
let debugLastSlot = -1;
function noteExit(why: string): void {
  exitCounts.set(why, (exitCounts.get(why) ?? 0) + 1);
}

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
      highSlot: slot,
      lastPrice: price,
      lastSlot: slot,
      buySol: 0n,
      sellSol: 0n,
      maxBuySol: 0n,
      buyCount: 0,
      buyers: new Set<string>(),
      realSol: 0n,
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
    if (price > st.high) {
      st.high = price;
      st.highSlot = slot;
    }
  }
  st.lastSlot = slot;
  const amt = BigInt(solAmount);
  if (isBuy) {
    st.buySol += amt;
    if (amt > st.maxBuySol) st.maxBuySol = amt;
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

function onFills(fills: any[], slot: number): void {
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
          enteredSlot: cur?.enteredSlot ?? slot,
          soldHalf: cur?.soldHalf ?? false,
        });
      }
    }
    if (pendingSellCids.has(cid)) {
      const mint = pendingSellCids.get(cid)!;
      pendingSellCids.delete(cid);
      pendingSells.delete(mint);
      pendingSince.delete(cid);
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
  debugEvents += events.length;
  if (debugFirstSlot < 0) debugFirstSlot = slot;
  debugLastSlot = slot;
  for (const ev of events) {
    const mint: string = ev.mint ?? "";
    if (!mint) continue;
    const evSlot: number = Number(ev.slot ?? slot);
    if (ev.event === "TradeEvent") {
      const px = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      const st = getMint(mint, evSlot, px);
      noteTrade(st, evSlot, px, ev.is_buy === true, ev.sol_amount ?? "0", ev.user ?? "");
      const rs = BigInt(ev.real_sol_reserves ?? "0");
      if (rs > 0n) st.realSol = rs;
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
        if (px > st.high) {
          st.high = px;
          st.highSlot = slot;
        }
      }
      // NOTE: marks do NOT refresh lastSlot — that stays the last trade,
      // so the stale-exit and entry-recency gates keep meaning "traded".
    }
  }

  // 3. Fills + account sync (source of truth for what we hold).
  onFills(msg.fills ?? [], slot);
  cashLamports = BigInt(msg.account?.cash_lamports ?? "0");
  const held = syncPositions(msg.account ?? {}, slot);
  // Expire stale pending buys/sells (never filled: assume lost after 200 batches).
  for (const [cid, s] of [...pendingSince.entries()]) {
    if (seq - s > 200) {
      const mint = pendingBuys.get(cid);
      if (mint) pendingMints.delete(mint);
      const smint = pendingSellCids.get(cid);
      if (smint) pendingSells.delete(smint);
      pendingBuys.delete(cid);
      pendingSellCids.delete(cid);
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
    if (pendingSells.has(mint)) continue; // a sell is already in flight
    const info = positions.get(mint)!;
    const st = mints.get(mint);
    const px = st && st.lastPrice > 0 ? st.lastPrice : markPrice.get(mint) ?? 0;
    if (px <= 0) continue;
    if (px > info.peak) info.peak = px;
    const entry = info.entryPrice > 0 ? info.entryPrice : px;
    let sellAmt: bigint | null = null;
    let why = "";
    if (px <= info.peak * TRAIL_STOP && info.peak >= entry * TRAIL_ARM) {
      sellAmt = amt;
      why = "trail";
    } else if (px <= entry * HARD_STOP) {
      sellAmt = amt;
      why = "stop";
    } else if (
      slot - info.enteredSlot > FOLLOW_THROUGH_SLOTS &&
      px < entry * FOLLOW_THROUGH_MIN
    ) {
      sellAmt = amt;
      why = "no-follow";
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
        noteExit(why);
        pendingSells.add(mint);
        pendingSellCids.set(cid, mint);
        pendingSince.set(cid, seq);
        process.stderr.write(
          `[exit] ${mint} why=${why} px/entry=${(px / entry).toFixed(3)} peak/entry=${(info.peak / entry).toFixed(3)} hold=${slot - info.enteredSlot}\n`,
        );
        if (why === "take-half") info.soldHalf = true;
        else cooldownUntil.set(mint, slot + REBUY_COOLDOWN);
      }
    }
  }

  // 5. Entries: spiked, retraced deep, recovering off the low.
  const openCount = held.size + pendingBuys.size;
  if (openCount < maxOpenPositions) {
    const baseSize =
      (capitalLamports * BigInt(RISK_BPS_OF_CAPITAL)) / 10000n;
    // Fee drag guard: skip orders so small that the round-trip fees
    // (bps each way + two tx fees) eat more than ~5% of the order.
    // Round-trip cost ~= quote * 2 * feeBps / 10000 + 2 * txFee, so we need
    // quote > 2 * txFee / (0.05 - 2 * feeBps / 10000); with the dev fees
    // (125 bps, 105k lamports/tx) that is ~8.4M lamports, rounded up.
    const minViable = (txFeeLamports * 2n * 10000n) / 250n;
    const size = baseSize > minViable ? baseSize : minViable;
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
      if (slot - st.highSlot > ENTRY_HIGH_RECENT) continue;
      if (st.sellSol > 0n && st.buySol < BigInt(ENTRY_BUY_DOM_NUM) * st.sellSol) continue;
      if (st.buySol <= 0n) continue;
      if (st.maxBuySol < ENTRY_MIN_MAX_BUY) continue;
      if (st.buySol < ENTRY_MIN_BUY_SOL) continue;
      candidates.push({ mint, mom, st });
    }
    // Strongest momentum first, but cap how many we open per batch.
    candidates.sort((a, b) => b.mom - a.mom);
    for (const c of candidates) {
      if (held.size + pendingBuys.size >= maxOpenPositions) break;
      if (orders.length >= maxOrders) break;
      // Respect the per-order cap vs real reserves (use half the allowed
      // bps: reserves move between decision and execution). Prefer the
      // mark's reserves, fall back to the last trade's.
      let quote = size;
      const realSol = markRealSol.get(c.mint) ?? c.st.realSol;
      if (maxOrderBpsOfRealReserve > 0 && realSol > 0n) {
        const cap =
          (realSol * BigInt(maxOrderBpsOfRealReserve) * 8n) / 10000n / 10n;
        if (cap < quote) quote = cap;
      }
      if (quote < minViable) continue;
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
        debugBuys += 1;
        process.stderr.write(
          `[buy] ${c.mint} mom=${c.mom.toFixed(3)} age=${slot - c.st.firstSlot} buys=${c.st.buyCount} buyers=${c.st.buyers.size} buySol=${(Number(c.st.buySol) / 1e9).toFixed(2)} maxBuy=${(Number(c.st.maxBuySol) / 1e9).toFixed(2)} quote=${(Number(quote) / 1e9).toFixed(3)}\n`,
        );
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
      process.stderr.write(
        `[summary] buys=${debugBuys} exits=${JSON.stringify(
          Object.fromEntries(exitCounts),
        )} events=${debugEvents} slots=${debugFirstSlot}..${debugLastSlot} mints=${mints.size}\n`,
      );
      break;
    }
  }
  process.exit(0);
}

main().catch(() => process.exit(1));
