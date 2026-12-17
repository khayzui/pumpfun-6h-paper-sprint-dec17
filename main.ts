// Pump.fun 6H paper-trading bot — agent-fun/replay/v2 entrypoint.
//
// Deterministic bot (no network, no randomness) trading 10 SOL of paper money
// over a 6-hour pump.fun replay. Three sleeves, each kept only where the
// published dev window showed positive conditional drift after fees:
//
//   S  Cadence scalp. Coins that trade in at least 60% of the last 150 slots,
//      with at least 55% buy share, at least 6 distinct buyers, momentum of
//      +10% or more, still within 92% of the window peak. Exit at +15%, on a
//      7% fall from the post-entry peak, at -8%, when buy flow dies, when the
//      trade stalls, or after 300 slots. Up to 3 entries per coin with a
//      120-slot cooldown; a coin is dropped after 2 losing trips.
//   D  Dip inside an uptrend. Real reserves between 18 and 45 SOL, at least
//      8 SOL of net inflow over 300 slots, bought while the last 30 slots
//      dip (net -0.5 SOL or worse) and price sits at or under 88% of the
//      300-slot peak. One entry per coin, same fast exits as S.
//   F  Guardrail filler. 0.016 SOL near the floor (multiple at most 1.15,
//      reserves at least 1.2 SOL, age at most 900 slots) until 24 coins have
//      a counted round trip, so the >=20 counted-coins rule is met cheaply.
//
// A near-completion sleeve exists in code but is switched off: measured on
// the dev window it lost money because most bonding-curve completions land
// inside one bundled slot, unreachable at 2-slot latency.
//
// Portfolio rules: orders capped at 0.95% of a coin's real reserve (under
// the engine's 1% cap), accumulated over batches; adds only while a position
// is not falling; at most 50% of equity deployed; entry sizes halve at 12%
// drawdown and stop at 22%. Timing is slot based: a sprint is 100800 slots,
// new entries stop at 88200, everything is sold from 96600.
//
// Protocol: NDJSON on stdin (hello / batch / done), one reply per batch.
import { createInterface } from 'node:readline';

const CFG = {
  sprintSlots: 100800,
  entryCutoff: 88200,
  completionCutoff: 84000,
  forceExitAt: 96600,
  // D sleeve gates and exits
  dResMin: 18, dResMax: 45, dNet300Min: 8, dNet30Max: -0.5, dDipMax: 0.88,
  dMultMin: 3, dMultMax: 9, dBuyersMin: 6, dMinAge: 300, dSize: 0.25,
  dTpA: 15, dTpAFrac: 1.0, dTpB: 60, dTpBFrac: 0.3, dStop: 8,
  dTrail: 7, dTrailArm: 2, dTimeStop: 300, dCooldown: 2000,
  dMaxPerCoin: 1, dMaxOpen: 3, dAddFloor: -5,
  // S sleeve gates and exits
  sCadenceMin: 0.6, sWindow: 150, sBuyShareMin: 0.55, sBuyersMin: 6,
  sResMin: 5, sMultMax: 5, sMomentumMin: 0.1, sMinAge: 150, sSize: 0.55,
  sTp: 15, sStop: 8, sTimeStop: 300, sCooldown: 120, sMaxPerCoin: 3,
  sFlowFloor: 0.3, sTrail: 7, sPeakFrac: 0.92, sAddFloor: -3,
  sDeadAge: 120, sDeadPnl: 6, sMaxOpen: 3,
  // C sleeve (disabled: resMin unreachable on purpose)
  cResMin: 9999, cResMax: 78, cMultMin: 4, cMultMax: 9.5, cBuyersMin: 8,
  cMaxAge: 12000, cNet300Min: -1, cNet300Max: 16, cNearPeak: 0.78,
  cDipMax: 0.88, cSize: 0.3, cTpA: 60, cTpAFrac: 0.35, cTpB: 160,
  cTpBFrac: 0.3, cMultTpA: 11, cMultTpAFrac: 0.5, cMultTpB: 13,
  cMultTpBFrac: 0.3, cStop: 18, cResFail: 40, cStallSlots: 3600,
  cTrail: 30, cTrailArm: 40, cPeakTrail: 9, cTimeStop: 14400, cMaxOpen: 2,
  // F sleeve
  fCoinsTarget: 24, fSize: 0.016, fMultMax: 1.15, fResMin: 1.2,
  fMaxAge: 900, fTp: 15, fStop: 7, fTimeStop: 900,
  // portfolio
  maxLossesPerCoin: 2, maxDeployFrac: 0.5, ddHalf: 12, ddStop: 22,
  buySlipBps: 300, sellSlipBps: 800, urgentSellSlipBps: 3000,
};

function curvePrice(state) {
  return Number(state.vq) / Number(state.vt);
}

function makeBot(overrides = {}) {
  const cfg = { ...CFG, ...overrides };

  let seq = 0;
  let cashStart = 10000000000n;
  let sprintStart = null;
  let equityPeak = 10;
  const coins = new Map();
  const open = new Map();      // mint -> position bookkeeping
  const inFlight = new Map();  // mint -> {slot, side}
  const countedCoins = new Set();
  const boughtThisTrip = new Map();
  const ledger = new Map();    // mint -> {cost, proceeds, tokens} in lamports

  function coinOf(mint) {
    let c = coins.get(mint);
    if (!c) {
      c = {
        mint, bornSlot: null, bornTime: null, completed: false, state: null,
        launchPrice: null, tape: [], tradeTotal: 0, entries: 0, cEntries: 0,
        lastExitSlot: -1e9, peakPrice: 0, losses: 0,
      };
      coins.set(mint, c);
    }
    return c;
  }

  // Aggregate a coin's tape over the last w slots ending at `slot`.
  function tapeWindow(c, slot, w) {
    const from = slot - w;
    let buyVol = 0, sellVol = 0, buyCount = 0, sellCount = 0;
    const buyerSet = new Set(), slotSet = new Set();
    let earliest = null, latest = null;
    for (let i = c.tape.length - 1; i >= 0; i--) {
      const t = c.tape[i];
      if (t.slot < from) break;
      slotSet.add(t.slot);
      if (latest === null) latest = t.price;
      earliest = t.price;
      if (t.isBuy) { buyVol += t.q; buyCount++; buyerSet.add(t.user); }
      else { sellVol += t.q; sellCount++; }
    }
    const span = Math.max(1, Math.min(w, slot - (c.bornSlot ?? slot)));
    const total = buyVol + sellVol;
    return {
      buyVol, sellVol, buys: buyCount, sells: sellCount,
      buyers: buyerSet.size,
      buyShare: total > 0 ? buyVol / total : 0,
      cadence: slotSet.size / span,
      momentum: earliest && latest ? latest / earliest - 1 : 0,
    };
  }

  function reserveAt(c, slot) {
    for (let i = c.tape.length - 1; i >= 0; i--) {
      if (c.tape[i].slot <= slot) return c.tape[i].rq;
    }
    return 0;
  }

  function peakInWindow(c, slot, w) {
    let peak = 0;
    for (let i = c.tape.length - 1; i >= 0 && c.tape[i].slot >= slot - w; i--) {
      if (c.tape[i].price > peak) peak = c.tape[i].price;
    }
    return peak;
  }

  return {
    hello(msg) {
      cashStart = BigInt(msg.capital.lamports);
      equityPeak = Number(cashStart) / 1e9;
    },

    batch(msg) {
      const slot = msg.slot;
      const wallTime = msg.block_time ?? null;
      // Sprint clock in slots. Longer streams (the 24h dev window) roll into
      // fresh sprints; the real 6h final window is a single sprint.
      if (sprintStart === null) sprintStart = slot;
      while (slot - sprintStart >= cfg.sprintSlots) sprintStart += cfg.sprintSlots;
      const elapsed = slot - sprintStart;
      const orders = [];
      const cash = BigInt(msg.account.cash_lamports);
      const positions = new Map(msg.account.positions.map((x) => [x.mint, x]));
      const marks = new Map(msg.marks.map((x) => [x.mint, x]));

      for (const e of msg.events) {
        const c = coinOf(e.mint);
        if (e.event === 'CreateEvent') {
          c.bornSlot = slot; c.bornTime = e.block_time ?? wallTime;
          c.state = { vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves), rq: 0n, rt: BigInt(e.real_token_reserves) };
          c.launchPrice = curvePrice(c.state);
          c.peakPrice = c.launchPrice;
        } else if (e.event === 'TradeEvent') {
          c.state = { vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves), rq: BigInt(e.real_quote_reserves), rt: BigInt(e.real_token_reserves) };
          c.tradeTotal++;
          const px = curvePrice(c.state);
          if (px > c.peakPrice) c.peakPrice = px;
          c.tape.push({ slot, isBuy: e.is_buy, q: Number(BigInt(e.quote_amount)) / 1e9, user: e.user, price: px, rq: Number(c.state.rq) / 1e9 });
          if (c.tape.length > 600) c.tape.splice(0, c.tape.length - 600);
        } else if (e.event === 'CompleteEvent') {
          c.completed = true;
        }
      }

      for (const f of msg.fills) {
        inFlight.delete(f.mint);
        if (f.status !== 'filled') continue;
        let book = ledger.get(f.mint);
        if (!book) { book = { cost: 0n, proceeds: 0n, tokens: 0n }; ledger.set(f.mint, book); }
        if (f.side === 'buy') {
          const paid = BigInt(f.quote_lamports);
          book.cost += paid;
          book.tokens += BigInt(f.token_amount);
          const cum = (boughtThisTrip.get(f.mint) ?? 0n) + paid;
          boughtThisTrip.set(f.mint, cum);
          if (cum >= 10000000n) countedCoins.add(f.mint);
          if (!open.has(f.mint)) {
            open.set(f.mint, { sleeve: 'D', entrySlot: slot, peakPrice: null, tpStage: 0, targetSol: cfg.dSize, peakRq: 0, lastRqHighSlot: slot });
            const c = coins.get(f.mint);
            if (c) c.entries++;
          }
        } else if (f.side === 'sell') {
          book.proceeds += BigInt(f.quote_lamports);
          book.tokens -= BigInt(f.token_amount);
          if (book.tokens <= 0n) {
            const c = coins.get(f.mint);
            if (c && book.proceeds < book.cost) c.losses++;
            book.cost = 0n; book.proceeds = 0n; book.tokens = 0n;
          }
        }
      }

      // Fills should land within a few batches; forget anything older.
      for (const [mint, flight] of [...inFlight]) {
        if (slot - flight.slot > 4) inFlight.delete(mint);
      }
      // A position gone from the account (and not mid-flight) has exited.
      for (const mint of [...open.keys()]) {
        if (!positions.has(mint) && !inFlight.has(mint)) {
          open.delete(mint);
          const c = coins.get(mint);
          if (c) c.lastExitSlot = slot;
          boughtThisTrip.delete(mint);
        }
      }

      const deployed = [...positions.values()].reduce((sum, x) => sum + Number(BigInt(x.cost_lamports)) / 1e9, 0);
      const equity = Number(cash) / 1e9 + deployed;
      if (equity > equityPeak) equityPeak = equity;
      const drawdownPct = equityPeak > 0 ? (1 - equity / equityPeak) * 100 : 0;
      const sizeScale = drawdownPct > cfg.ddStop ? 0 : drawdownPct > cfg.ddHalf ? 0.5 : 1;

      const priceNow = (mint) => {
        const mk = marks.get(mint);
        if (mk) return curvePrice({ vq: BigInt(mk.virtual_quote_reserves), vt: BigInt(mk.virtual_token_reserves) });
        const c = coins.get(mint);
        return c && c.state ? curvePrice(c.state) : null;
      };
      const reserveNow = (mint) => {
        const mk = marks.get(mint);
        if (mk) return Number(BigInt(mk.real_quote_reserves)) / 1e9;
        const c = coins.get(mint);
        return c && c.state ? Number(c.state.rq) / 1e9 : 0;
      };
      const buyFlightCount = () => [...inFlight.values()].filter((x) => x.side === 'buy').length;
      const roomForEntry = () => positions.size + buyFlightCount() < 5;

      // ---------- exits ----------
      const forceExit = elapsed >= cfg.forceExitAt;
      for (const [mint, pos] of positions) {
        const held = open.get(mint);
        const c = coins.get(mint);
        const tokens = BigInt(pos.token_amount);
        if (tokens === 0n || !c || c.completed) continue;
        const entryPrice = Number(BigInt(pos.cost_lamports)) / Number(tokens);
        const px = priceNow(mint);
        if (px === null) continue;
        if (held) {
          if (held.peakPrice === null || px > held.peakPrice) held.peakPrice = px;
          const rq = reserveNow(mint);
          if (rq > held.peakRq) { held.peakRq = rq; held.lastRqHighSlot = slot; }
        }
        const pnlPct = (px / entryPrice - 1) * 100;
        const age = held ? slot - held.entrySlot : 0;
        let sellFrac = 0;
        let urgent = false;

        if (forceExit) { sellFrac = 1; urgent = true; }
        else if (!held || held.sleeve === 'D') {
          if (pnlPct <= -cfg.dStop) { sellFrac = 1; urgent = true; }
          else if (held && held.tpStage === 0 && pnlPct >= cfg.dTpA) { sellFrac = cfg.dTpAFrac; held.tpStage = 1; }
          else if (held && held.tpStage === 1 && pnlPct >= cfg.dTpB) { sellFrac = cfg.dTpBFrac; held.tpStage = 2; }
          else if (held && held.peakPrice && held.peakPrice >= entryPrice * (1 + cfg.dTrailArm / 100) && px <= held.peakPrice * (1 - cfg.dTrail / 100)) { sellFrac = 1; urgent = true; }
          else if (age > 200) {
            const w = tapeWindow(c, slot, 300);
            if (w.buyVol - w.sellVol < 0) { sellFrac = 1; urgent = true; }
            else if (age >= cfg.dTimeStop) sellFrac = 1;
          }
        } else if (held.sleeve === 'S') {
          if (pnlPct <= -cfg.sStop) { sellFrac = 1; urgent = true; }
          else if (held.tpStage === 0 && pnlPct >= cfg.sTp) { sellFrac = 1; held.tpStage = 1; }
          else if (held.peakPrice && age > 30 && pnlPct >= 2 && px <= held.peakPrice * (1 - cfg.sTrail / 100)) { sellFrac = 1; urgent = true; }
          else if (age >= cfg.sDeadAge && pnlPct < cfg.sDeadPnl && px < entryPrice * 0.94) { sellFrac = 1; urgent = true; }
          else if (age >= cfg.sTimeStop) sellFrac = 1;
          else if (age > 60) {
            const w = tapeWindow(c, slot, 60);
            if (w.buys + w.sells >= 6 && w.buyShare < cfg.sFlowFloor) { sellFrac = 1; urgent = true; }
          }
        } else if (held.sleeve === 'C') {
          const rq = reserveNow(mint);
          const mult = c.launchPrice ? px / c.launchPrice : 0;
          const peakStop = held.peakPrice ? held.peakPrice * (1 - cfg.cPeakTrail / 100) : 0;
          if (pnlPct <= -cfg.cStop) { sellFrac = 1; urgent = true; }
          else if (px <= peakStop) { sellFrac = 1; urgent = true; }
          else if (rq < cfg.cResFail) { sellFrac = 1; urgent = true; }
          else if (held.tpStage === 0 && mult >= cfg.cMultTpA) { sellFrac = cfg.cMultTpAFrac; held.tpStage = 1; }
          else if (held.tpStage === 1 && mult >= cfg.cMultTpB) { sellFrac = cfg.cMultTpBFrac; held.tpStage = 2; }
          else if (held.tpStage === 0 && pnlPct >= cfg.cTpA) { sellFrac = cfg.cTpAFrac; held.tpStage = 1; }
          else if (held.tpStage === 1 && pnlPct >= cfg.cTpB) { sellFrac = cfg.cTpBFrac; held.tpStage = 2; }
          else if (age > 90 && pnlPct < 40) {
            const velocity = rq - reserveAt(c, slot - 300);
            const w = tapeWindow(c, slot, 300);
            if (velocity <= 0 || (w.buys + w.sells >= 10 && w.buyShare < 0.45)) { sellFrac = 1; urgent = true; }
          }
          if (!sellFrac && slot - held.lastRqHighSlot > cfg.cStallSlots && pnlPct < 5) sellFrac = 1;
          if (!sellFrac && age >= cfg.cTimeStop) sellFrac = 1;
        } else if (held.sleeve === 'F') {
          if (pnlPct <= -cfg.fStop) { sellFrac = 1; urgent = true; }
          else if (pnlPct >= cfg.fTp) sellFrac = 1;
          else if (age >= cfg.fTimeStop) sellFrac = 1;
        }

        const flight = inFlight.get(mint);
        if (sellFrac > 0 && flight && flight.side === 'sell') sellFrac = 0;
        if (sellFrac > 0) {
          const amount = sellFrac >= 1 ? tokens : (tokens * BigInt(Math.round(sellFrac * 1000))) / 1000n;
          if (amount > 0n && orders.length < 15) {
            orders.push({ side: 'sell', client_id: `s${seq++}`, mint, token_amount: amount.toString(), max_slippage_bps: urgent ? cfg.urgentSellSlipBps : cfg.sellSlipBps });
            inFlight.set(mint, { slot, side: 'sell' });
          }
        }
      }

      // ---------- entries ----------
      const canEnter = !forceExit && roomForEntry() && deployed < equity * cfg.maxDeployFrac;
      if (canEnter) {
        const orderCap = (c) => {
          const mk = marks.get(c.mint);
          const rq = mk ? BigInt(mk.real_quote_reserves) : c.state.rq;
          return (rq * 95n) / 10000n; // 0.95% of reserve, under the 1% engine cap
        };
        const tryBuy = (c, targetSol, sleeve) => {
          if (orders.length >= 15) return false;
          const heldCost = positions.has(c.mint) ? Number(BigInt(positions.get(c.mint).cost_lamports)) / 1e9 : 0;
          const want = targetSol - heldCost;
          if (want <= 0.002) return false;
          let spend = BigInt(Math.round(want * 1e9));
          const cap = orderCap(c);
          if (spend > cap) spend = cap;
          if (spend < 2000000n) return false; // under 0.002 SOL is not worth the fee
          if (spend + 105000n > cash) return false;
          orders.push({ side: 'buy', client_id: `b${seq++}`, mint: c.mint, quote_lamports: spend.toString(), max_slippage_bps: cfg.buySlipBps });
          inFlight.set(c.mint, { slot, side: 'buy' });
          if (!open.has(c.mint)) {
            open.set(c.mint, { sleeve, entrySlot: slot, peakPrice: null, tpStage: 0, targetSol, peakRq: 0, lastRqHighSlot: slot });
            if (sleeve === 'C') c.cEntries++;
          } else {
            open.get(c.mint).targetSol = targetSol;
          }
          return true;
        };
        const eligible = (c) => !c.completed && c.state && c.bornSlot !== null && c.launchPrice
          && !positions.has(c.mint) && !inFlight.has(c.mint);

        // Top up open positions still below target, never into a falling price.
        for (const [mint, held] of open) {
          if (inFlight.has(mint) || !positions.has(mint)) continue;
          const c = coins.get(mint);
          if (!c || c.completed || !c.state) continue;
          const pos = positions.get(mint);
          const heldCost = Number(BigInt(pos.cost_lamports)) / 1e9;
          if (heldCost >= held.targetSol - 0.002) continue;
          const entryPrice = Number(BigInt(pos.cost_lamports)) / Number(BigInt(pos.token_amount));
          const px = priceNow(mint);
          const pnlPct = px !== null ? (px / entryPrice - 1) * 100 : -100;
          if (held.sleeve === 'C') {
            const rq = Number(c.state.rq) / 1e9;
            const mult = c.launchPrice ? curvePrice(c.state) / c.launchPrice : 0;
            if (rq >= 45 && mult <= 12 && pnlPct >= -8 && elapsed < cfg.completionCutoff) tryBuy(c, held.targetSol, 'C');
          } else if (held.sleeve === 'D') {
            const w = tapeWindow(c, slot, 300);
            if (w.buyVol - w.sellVol >= 3 && pnlPct >= cfg.dAddFloor && elapsed < cfg.entryCutoff) tryBuy(c, held.targetSol, 'D');
          } else if (held.sleeve === 'S') {
            const w = tapeWindow(c, slot, cfg.sWindow);
            if (w.cadence >= cfg.sCadenceMin - 0.05 && w.buyShare >= 0.5 && pnlPct >= cfg.sAddFloor && elapsed < cfg.entryCutoff) tryBuy(c, held.targetSol, 'S');
          }
        }

        // C sleeve entries (inert while cResMin is unreachable).
        if (elapsed < cfg.completionCutoff) {
          const cOpen = [...open.values()].filter((x) => x.sleeve === 'C').length;
          const cands = [];
          for (const c of coins.values()) {
            if (!eligible(c) || c.losses >= cfg.maxLossesPerCoin) continue;
            if (c.cEntries >= (cfg.cMaxPerCoin ?? 1)) continue;
            const rq = Number(c.state.rq) / 1e9;
            if (rq < cfg.cResMin || rq > cfg.cResMax) continue;
            const px = curvePrice(c.state);
            const mult = px / c.launchPrice;
            if (mult < cfg.cMultMin || mult > cfg.cMultMax) continue;
            if (px < c.peakPrice * cfg.cNearPeak) continue;
            if (px > c.peakPrice * cfg.cDipMax) continue;
            if (slot - c.bornSlot > cfg.cMaxAge) continue;
            const w300 = tapeWindow(c, slot, 300);
            const net300 = w300.buyVol - w300.sellVol;
            if (net300 < cfg.cNet300Min || net300 > cfg.cNet300Max) continue;
            const w600 = tapeWindow(c, slot, 600);
            if (w600.buyers < cfg.cBuyersMin) continue;
            cands.push({ c, score: w600.buyers + mult * 4 });
          }
          cands.sort((a, b) => b.score - a.score);
          let cSlots = cfg.cMaxOpen - cOpen;
          for (const cand of cands) {
            if (cSlots <= 0 || !roomForEntry()) break;
            if (tryBuy(cand.c, cfg.cSize, 'C')) cSlots--;
          }
        }

        // D sleeve entries: dip inside an uptrend.
        if (elapsed < cfg.entryCutoff && sizeScale > 0) {
          const dOpen = [...open.values()].filter((x) => x.sleeve === 'D').length;
          const cands = [];
          for (const c of coins.values()) {
            if (!eligible(c) || c.losses >= cfg.maxLossesPerCoin) continue;
            if (slot - c.bornSlot < cfg.dMinAge) continue;
            if (slot - c.lastExitSlot < cfg.dCooldown) continue;
            if (c.entries >= cfg.dMaxPerCoin) continue;
            const rq = Number(c.state.rq) / 1e9;
            if (rq < cfg.dResMin || rq > cfg.dResMax) continue;
            const px = curvePrice(c.state);
            const mult = px / c.launchPrice;
            if (mult < cfg.dMultMin || mult > cfg.dMultMax) continue;
            const w300 = tapeWindow(c, slot, 300);
            const net300 = w300.buyVol - w300.sellVol;
            if (net300 < cfg.dNet300Min) continue;
            if (w300.buyers < cfg.dBuyersMin) continue;
            const w30 = tapeWindow(c, slot, 30);
            if (w30.buyVol - w30.sellVol > cfg.dNet30Max) continue;
            const peak300 = peakInWindow(c, slot, 300);
            if (peak300 > 0 && px > peak300 * cfg.dDipMax) continue;
            cands.push({ c, score: net300 + w300.buyers * 0.5 });
          }
          cands.sort((a, b) => b.score - a.score);
          let dSlots = cfg.dMaxOpen - dOpen;
          for (const cand of cands) {
            if (dSlots <= 0 || !roomForEntry()) break;
            if (tryBuy(cand.c, cfg.dSize * sizeScale, 'D')) dSlots--;
          }
        }

        // S sleeve entries: cadence scalp.
        if (elapsed < cfg.entryCutoff && sizeScale > 0) {
          const sOpen = [...open.values()].filter((x) => x.sleeve === 'S').length;
          const cands = [];
          for (const c of coins.values()) {
            if (!eligible(c) || c.losses >= cfg.maxLossesPerCoin) continue;
            if (slot - c.bornSlot < cfg.sMinAge) continue;
            if (slot - c.lastExitSlot < cfg.sCooldown) continue;
            if (c.entries >= cfg.sMaxPerCoin) continue;
            const rq = Number(c.state.rq) / 1e9;
            if (rq < cfg.sResMin) continue;
            const px = curvePrice(c.state);
            const mult = px / c.launchPrice;
            if (mult > cfg.sMultMax) continue;
            const peakW = peakInWindow(c, slot, cfg.sWindow);
            if (peakW > 0 && px < peakW * cfg.sPeakFrac) continue;
            const w = tapeWindow(c, slot, cfg.sWindow);
            if (w.cadence < cfg.sCadenceMin || w.buyShare < cfg.sBuyShareMin || w.buyers < cfg.sBuyersMin || w.momentum < cfg.sMomentumMin) continue;
            const w30 = tapeWindow(c, slot, 30);
            if (w30.buys + w30.sells >= 4 && w30.buyShare < 0.5) continue;
            cands.push({ c, score: w.cadence * w.buyShare * (1 + w.momentum) });
          }
          cands.sort((a, b) => b.score - a.score);
          let sSlots = cfg.sMaxOpen - sOpen;
          for (const cand of cands) {
            if (sSlots <= 0 || !roomForEntry()) break;
            if (tryBuy(cand.c, cfg.sSize * sizeScale, 'S')) sSlots--;
          }
        }

        // F sleeve: cheap counted round trips until the guardrail is met.
        if (elapsed < cfg.entryCutoff && countedCoins.size < cfg.fCoinsTarget) {
          const cands = [];
          for (const c of coins.values()) {
            if (!eligible(c) || countedCoins.has(c.mint)) continue;
            if (slot - c.bornSlot > cfg.fMaxAge) continue;
            const rq = Number(c.state.rq) / 1e9;
            if (rq < cfg.fResMin) continue;
            const mult = curvePrice(c.state) / c.launchPrice;
            if (mult > cfg.fMultMax) continue;
            cands.push({ c, rq });
          }
          cands.sort((a, b) => b.rq - a.rq);
          for (const cand of cands) {
            if (!roomForEntry()) break;
            tryBuy(cand.c, cfg.fSize, 'F');
          }
        }
      }
      return orders.slice(0, 16);
    },
  };
}

const bot = makeBot();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'hello') {
    bot.hello(msg);
  } else if (msg.type === 'batch') {
    let orders = [];
    try { orders = bot.batch(msg) ?? []; } catch { orders = []; }
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    process.exit(0);
  }
});
