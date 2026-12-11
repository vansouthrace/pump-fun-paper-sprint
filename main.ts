// Pump.fun Paper Sprint — a disciplined early-momentum paper trader.
//
// The idea, in one line: buy a coin only while it is still early, only when
// buyers are clearly winning the tape, take profits in stages, and never let
// one loser eat the book. Everything is deterministic — no randomness, no
// clock, no network — so two runs of the same replay produce the same orders.
//
// Entry (decided once per coin, on its first ~30 trades):
//   - the curve has real SOL behind it (its 1%-of-reserve buy cap covers the
//     0.01 SOL minimum round trip with room to spare),
//   - the price has risen 20%-120% off its launch price: real momentum, but
//     not a pump already chased to the moon,
//   - buys dominate the tape (>= 65% of SOL volume, and >= 2 SOL of buys),
//   - at most 5 open positions, cash covers the stake plus fees,
//   - the book is not in a deep drawdown (see below).
// One buy per coin, 0.05 SOL a time, so the 10 SOL of paper capital turns
// over across many coins instead of dying on one.
//
// Exits (checked every batch against the live mark price):
//   - +25%: sell half, bank the win early and let the rest run,
//   - +100%: sell the rest outright,
//   - trailing stop: once a coin has been +25%, a 15% fall from its peak
//     sells everything left,
//   - hard stop: -10% from entry sells everything, no second chances,
//   - dead money: a coin that is still under +10% after ~1500 slots gets
//     sold so its capital can work on a fresher coin.
//
// Drawdown guard: equity (cash + marked positions) is tracked against its
// peak; past a 35% drawdown the bot stops opening new positions and only
// manages exits until the book recovers under 20%.

import { pathToFileURL } from 'node:url';
import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL per coin
const MIN_REAL_SOL = LAMPORTS_PER_SOL; // need >= 1 SOL real reserve to enter
const MIN_TRADES = 6; // let a little tape form before judging a coin
const MAX_TRADES_TO_DECIDE = 30; // after this the coin is no longer "early"
const MIN_RISE = 1.2; // price must be +20% off launch to count as momentum
const MAX_RISE = 2.2; // past +120% it is a chase, not an entry
const MIN_BUY_SHARE = 0.65; // buys must be >= 65% of SOL volume
const MIN_BUY_VOL_LAMPORTS = 2n * LAMPORTS_PER_SOL; // ...and >= 2 SOL of buys: real interest, not three tiny buys
const BUY_SLIPPAGE_BPS = 1000;
const TP1_MULT = 1.25; // +25%: sell half, bank the win early
const TP2_MULT = 2.0; // +100%: sell all
const TRAIL_DROP = 0.85; // 15% off the peak, after TP1, sells all
const STOP_MULT = 0.9; // -10%: hard stop
const DEAD_SLOTS = 1500; // dead-money horizon
const DEAD_MULT = 1.1; // still under +10% after DEAD_SLOTS: exit
const MAX_DRAWDOWN = 0.35; // stop opening new trades past this drawdown
const RECOVER_DRAWDOWN = 0.2; // resume opening trades under this drawdown
const TP_SELL_SLIPPAGE_BPS = 1000;
const STOP_SELL_SLIPPAGE_BPS = 10000;

interface CoinTape {
  firstPrice: number; // SOL per token at launch (virtual reserves ratio)
  trades: number;
  buyVol: bigint; // SOL volume from buys (lamports)
  sellVol: bigint; // SOL volume from sells (lamports)
  decided: boolean; // entry decision already made (bought or passed)
  bought: boolean;
}

interface PositionTrack {
  entryPrice: number; // SOL per token, from cost / tokens held
  entrySlot: number;
  peakPrice: number; // best mark since entry
  tp1Done: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createSprintBot(): Bot {
  const tapes = new Map<string, CoinTape>();
  const tracks = new Map<string, PositionTrack>();
  let peakEquity = 0n;
  let buyingPaused = false;

  function markPrice(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (!curve) return 0;
    return priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }

  function equity(state: BotState): bigint {
    let total = state.cash;
    for (const [mint, holding] of state.positions) {
      const price = markPrice(state, mint);
      if (price <= 0) continue;
      // tokens * price: price is SOL per token as a float; convert via
      // lamports with a fixed scale to stay in integers.
      const scaled = BigInt(Math.floor(price * 1e12));
      total += (holding.token_amount * scaled) / 1_000_000_000_000n;
    }
    return total;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const { caps } = state.hello;
      const tx = state.txFeeLamports();

      // ---- fold this batch's events into the per-coin tapes ------------
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const curve = state.curves.get(e.mint);
          const first = curve
            ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)
            : 0;
          tapes.set(e.mint, {
            firstPrice: first,
            trades: 0,
            buyVol: 0n,
            sellVol: 0n,
            decided: false,
            bought: false,
          });
        } else if (e.event === 'TradeEvent') {
          const tape = tapes.get(e.mint);
          if (tape === undefined) continue;
          tape.trades += 1;
          const vol = BigInt(e.sol_amount);
          if (e.is_buy) tape.buyVol += vol;
          else tape.sellVol += vol;
        } else {
          // CompleteEvent: the curve is done; forget the tape.
          tapes.delete(e.mint);
        }
      }

      // ---- drawdown guard: pause / resume new entries ------------------
      const eq = equity(state);
      if (eq > peakEquity) peakEquity = eq;
      if (peakEquity > 0n) {
        const drawdown = Number(peakEquity - eq) / Number(peakEquity);
        if (drawdown >= MAX_DRAWDOWN) buyingPaused = true;
        else if (drawdown <= RECOVER_DRAWDOWN) buyingPaused = false;
      }

      // ---- exits first: manage every open position ---------------------
      let free = state.freeCashLamports();
      // A sell already in flight still holds its tokens until its fill
      // lands (latency 2 slots): never sell the same tokens twice.
      const sellPending = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') sellPending.add(p.order.mint);
      }
      for (const [mint, holding] of state.positions) {
        if (sellPending.has(mint)) continue;
        const track = tracks.get(mint);
        const price = markPrice(state, mint);
        if (price <= 0) continue;
        // Average cost of the tokens still held, from the account itself:
        // it already includes the fees paid, so it is the honest break-even.
        const costPrice =
          holding.cost_lamports > 0n && holding.token_amount > 0n
            ? Number(holding.cost_lamports) / Number(holding.token_amount)
            : 0;
        if (track === undefined) {
          // A position we hold without a track (e.g. a fill that landed
          // before its tape updated): seed the track from the account.
          tracks.set(mint, {
            entryPrice: costPrice > 0 ? costPrice : price,
            entrySlot: state.slot,
            peakPrice: price,
            tp1Done: false,
          });
          continue;
        }
        // Refresh the break-even from the account each batch; it stays
        // steady across partial sells because cost scales with tokens held.
        if (costPrice > 0) track.entryPrice = costPrice;
        if (price > track.peakPrice) track.peakPrice = price;
        const mult = price / track.entryPrice;
        const tokens = holding.token_amount;
        if (tokens <= 0n) continue;

        let sell: bigint | null = null;
        let slippage = TP_SELL_SLIPPAGE_BPS;
        if (mult >= TP2_MULT) {
          sell = tokens; // +150%: take it all
        } else if (mult >= TP1_MULT && !track.tp1Done) {
          sell = tokens / 2n; // +50%: bank half
          track.tp1Done = true;
        } else if (track.tp1Done && price <= track.peakPrice * TRAIL_DROP) {
          sell = tokens; // gave back 20% from the peak: out
          slippage = STOP_SELL_SLIPPAGE_BPS;
        } else if (mult <= STOP_MULT) {
          sell = tokens; // -30%: hard stop, no debate
          slippage = STOP_SELL_SLIPPAGE_BPS;
        } else if (state.slot - track.entrySlot >= DEAD_SLOTS && mult < DEAD_MULT) {
          sell = tokens; // dead money: recycle the capital
        }
        if (sell !== null && sell > 0n) {
          if (orders.length >= caps.max_orders_per_batch) break;
          orders.push({ side: 'sell', mint, token_amount: sell, max_slippage_bps: slippage });
          free -= tx;
        }
      }

      // ---- entries: one early-momentum buy per undecided coin ----------
      if (!buyingPaused) {
        let slots = caps.max_open_positions - state.committedPositionCount();
        for (const e of batch.events) {
          if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
          if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
          const tape = tapes.get(e.mint);
          if (tape === undefined || tape.decided) continue;
          const curve = state.curves.get(e.mint);
          if (curve === undefined || curve.complete) {
            tape.decided = true;
            continue;
          }
          if (tape.trades < MIN_TRADES) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (tape.firstPrice <= 0 || price <= 0) continue;
          const rise = price / tape.firstPrice;
          if (rise > MAX_RISE || tape.trades > MAX_TRADES_TO_DECIDE) {
            tape.decided = true; // pumped already, or too late: pass for good
            continue;
          }
          if (rise < MIN_RISE) continue; // no momentum yet: keep watching
          const totalVol = tape.buyVol + tape.sellVol;
          if (totalVol <= 0n) continue;
          const buyShare = Number(tape.buyVol) / Number(totalVol);
          if (buyShare < MIN_BUY_SHARE) {
            tape.decided = true; // sellers own the tape: pass for good
            continue;
          }
          if (tape.buyVol < MIN_BUY_VOL_LAMPORTS) continue; // thin tape: keep watching
          if (curve.real_quote_reserves < MIN_REAL_SOL) continue; // too thin
          const cap = state.maxBuyLamports(e.mint);
          if (cap < LAMPORTS_PER_SOL / 100n) continue; // cap under 0.01 SOL
          const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
          if (free < amount + tx) continue;
          tape.decided = true;
          tape.bought = true;
          tracks.set(e.mint, { entryPrice: price, entrySlot: state.slot, peakPrice: price, tp1Done: false });
          orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          free -= amount + tx;
          slots -= 1;
        }
      }

      // ---- housekeeping: drop tracks for positions that are gone -------
      for (const mint of [...tracks.keys()]) {
        if (!state.positions.has(mint)) {
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) tracks.delete(mint);
          else if (state.slot - (tracks.get(mint)?.entrySlot ?? state.slot) > DEAD_SLOTS * 4) {
            tracks.delete(mint);
          }
        }
      }

      return orders;
    },
  };
}

// Only speak the replay protocol when this file is the program being run
// (the grader runs `node /bot/main.ts`); importing it — for a local
// backtest, say — just gives you createSprintBot() without starting a run.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runBot(createSprintBot());
}
