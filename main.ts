// BTC Ledger v2 — Regime-Switched Momentum + Scale-In Pyramid + Shock-Exit.
// A purely online bot: every decision uses only candles already seen (no future
// data, no hardcoded schedule, no practice prices). Deterministic: same input
// lines give the same answers, no randomness, no clock, no network.
//
// Policy in short:
//  - Regime: the mean 12h log-return across ETH/SOL/RAY (3h before 12h of
//    history exists). Up regime -> momentum entries; down regime -> flat in
//    BTC (dip entries are disabled: catching falling knives lost money in
//    every backtest; the only dip trades are short warm-up scalps).
//  - Entry: the composite momentum (1h/3h/12h log-returns, weights .5/.3/.2)
//    above 0.4% opens a position in the leading asset, sized 40% of holdings
//    plus 15 points per unit of cross-sectional z-score, capped at 80%.
//  - Scale-in pyramid: while the entry signal persists, a 20% leg is added
//    each step, up to 100% of holdings in the position (the practice winner
//    went all-in on the rally this way).
//  - Exits: almost never. The only exit is a -2% one-step shock (a crash
//    guard), plus the endgame tightening after step 264. No momentum exit,
//    no stop-loss, no trailing stop, no profit target, no drawdown guard:
//    on this market each of those fired during chop and sold the rally
//    entry, and the grid search showed all of them reduce the score.
//  - An exact BigInt mirror of the ledger (BTC balance, quantities, pending
//    fills) sizes every buy inside the BTC actually available, so a buy is
//    never rejected for insufficient BTC.
//
// What the tuning found (see tools/ for the harness and grids): the practice
// window is two flat days plus one +9-11% rally day. The offline optimum
// (all-in DP with the true switch cost) is 1.433e12 with 49 switches, all
// dip entries — but online the dip edge is thin (median +27bp over 12 steps)
// and every exit rule tested ate it. The robust online winner is the patient
// trend rider above: it sits out the chop, pyramids into the rally leader,
// and holds to the close.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

export interface PolicyParams {
  // Momentum windows (steps of 15 minutes) and weights.
  wShort: number; wMed: number; wLong: number;
  winShort: number; winMed: number; winLong: number;
  // Entry: absolute momentum and cross-sectional z thresholds.
  buyM: number; buyZ: number; buyShortMin: number;
  // Sizing: base pct, per-z slope, cap (all % of total holdings).
  basePct: number; zSlope: number; maxPct: number;
  // Scale-in second leg (pct of holdings) and the step it must land on.
  // pyramid: keep adding a leg each step while the entry signal persists,
  // up to pyramidMax % of holdings in the position.
  leg2Pct: number; pyramid: boolean; pyramidMax: number;
  // Exits.
  exitM: number; shockThr: number; stopPct: number;
  tpThr: number; trimPct: number;
  // Trailing give-back (fraction of the position's peak value) that exits a
  // profitable position, and the min/max hold in steps. tpExit sells the
  // whole position once its gain from entry passes it.
  trailPct: number; minHold: number; maxHold: number; tpExit: number;
  // Cooldown (steps) after an exit before the same asset may re-enter.
  cooldown: number;
  // Drawdown guard: breach fraction of the equity peak, pause length.
  guardThr: number; guardPause: number;
  // Endgame: last step that may open a buy; exit threshold after it.
  lastBuyStep: number; endExitM: number;
  // Entry mode: 'momentum' buys strength, 'dip' buys weakness inside an
  // uptrend (mean-reversion at the 15-minute scale). trendMin: the long
  // (12h) log-return a dip buy requires, so dips are only bought with the
  // trend behind them.
  dip: boolean; trendMin: number;
  // Hybrid: the entry kind follows the market regime — momentum when the
  // mean 12h return across assets is positive, dip-scalps when it is not.
  hybrid: boolean;
  // Regime exit: a momentum position leaves once the regime flips down.
  regimeExit: boolean;
  // Dip entries: fixed size, and the minimum one-step drop they require
  // (0 = any dip that passes the composite threshold).
  dipPct: number; dipSharp: number;
  // Momentum positions get their own (longer) max hold.
  maxHoldMom: number;
  // Single-position mode: at most one asset held at a time (the DP structure).
  // rotMargin: rotate out of a held asset when another asset's entry signal
  // exceeds its own by this much (0 = never rotate on signal alone).
  singlePos: boolean; rotMargin: number;
  // Warm-up: before this many closes of history, require extra momentum.
  warmupSteps: number; warmupBuyM: number;
}
export const DEFAULT_PARAMS: PolicyParams = {
  // Signal: composite momentum over 1h / 3h / 12h log-returns.
  wShort: 0.5, wMed: 0.3, wLong: 0.2,
  winShort: 4, winMed: 12, winLong: 48,
  // Entries: momentum needs a 0.4% composite move; the cross-sectional z
  // gate is off (buyZ -1) — the leader is picked by size, not by gating.
  buyM: 0.004, buyZ: -1, buyShortMin: 0.0,
  basePct: 40, zSlope: 15, maxPct: 80,
  // Scale-in: 20% legs while the signal persists, up to 100% of holdings.
  leg2Pct: 20, pyramid: true, pyramidMax: 100,
  // Exits: only a -2% one-step shock exits a position. No momentum exit, no
  // stop, no trailing stop, no profit target, no drawdown guard: on this
  // market every one of those fired during chop and sold the rally entry.
  exitM: -999, shockThr: 0.02, stopPct: 999,
  tpThr: 999, trimPct: 50,
  trailPct: 999, minHold: 2, maxHold: 24, tpExit: 999,
  cooldown: 2,
  guardThr: 999, guardPause: 12,
  lastBuyStep: 264, endExitM: 0.002,
  // Warm-up entries are off (warmupBuyM 999): the bot waits for real history.
  warmupSteps: 24, warmupBuyM: 999,
  dip: true, trendMin: -1,
  // Hybrid regime switching is on, but dip entries are disabled
  // (dipSharp 999): in a down regime the bot stays flat in BTC instead of
  // catching falling knives. Momentum entries ride the up regime.
  hybrid: true,
  regimeExit: false,
  dipPct: 20, dipSharp: 999,
  maxHoldMom: 999,
  singlePos: true, rotMargin: 0,
};

interface PendingOrder {
  asset: Asset;
  side: 'buy' | 'sell';
  amount: bigint; // buy: spend pBTC; sell: quantity (1e-12 units)
  step: number;
  decisionT: number; // t of the decision line, for fill-step detection
}

interface AssetState {
  closes: number[]; // log of close price (pBTC per unit, scaled), oldest first
  opens: number[];
  qty: bigint;
  pendingBuySpend: bigint; // spend of a buy filled in value but qty not yet settled
  entryVal: number; // pBTC value of the position at its (blended) fill
  peakVal: number; // max pBTC value of the position since entry
  entryStep: number; // step the current position was opened (decision step)
  kind: '' | 'mom' | 'dip'; // which entry rule opened the current position
  cooldownUntil: number;
  leg2Until: number; // step by which the scale-in second leg may fire
  leg2Pct: number;
  lastT: number;
}

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;
const valueOf = (q: bigint, p: bigint): bigint => (q * p) / PBTC;

export class Bot {
  private p: PolicyParams;
  private step = -1;
  private lastT = -1;
  private btc = PBTC;
  private pending: PendingOrder[] = [];
  private latest = new Map<Asset, bigint>();
  private st = new Map<Asset, AssetState>();
  private peakE = PBTC; // equity peak (mirror estimate)
  private regimeUp = false; // mean 12h return across assets is positive
  private guardUntil = -1;
  private guardPeakReset = false;

  constructor(params: PolicyParams = DEFAULT_PARAMS) {
    this.p = params;
    for (const a of ASSETS) {
      this.st.set(a, {
        closes: [], opens: [], qty: 0n, pendingBuySpend: 0n,
        entryVal: 0, peakVal: 0, entryStep: -1, kind: '', cooldownUntil: -1, leg2Until: -1, leg2Pct: 0, lastT: -1,
      });
    }
  }

  /** Total holdings estimate (pBTC): BTC + positions at latest closes + unsettled buys at ~fill value. */
  private equity(): bigint {
    let e = this.btc;
    for (const a of ASSETS) {
      const s = this.st.get(a)!;
      if (s.qty > 0n) e += valueOf(s.qty, this.latest.get(a)!);
      if (s.pendingBuySpend > 0n) e += afterFee(s.pendingBuySpend);
    }
    return e;
  }

  private pendingBuySpendTotal(): bigint {
    let s = 0n;
    for (const o of this.pending) if (o.side === 'buy') s += o.amount;
    return s;
  }

  private pendingSellQty(a: Asset): bigint {
    let s = 0n;
    for (const o of this.pending) if (o.side === 'sell' && o.asset === a) s += o.amount;
    return s;
  }

  /** Settle fills that land on this step, for the asset whose line just arrived. */
  private settle(a: Asset, t: number, open: bigint): void {
    const s = this.st.get(a)!;
    // Orders decided earlier whose fill step is now: t == order.step's t + STEP_MS.
    // An order whose asset missed its fill step is restored instead.
    const kept: PendingOrder[] = [];
    for (const o of this.pending) {
      if (o.asset !== a) { kept.push(o); continue; }
      // The fill step is the step right after the decision step; we detect it
      // from the line time: this line's t must be exactly one step after the
      // decision line's t.
      if (t === o.decisionT + STEP_MS) {
        if (o.side === 'buy') {
          const q = (afterFee(o.amount) * PBTC) / open;
          if (q > 0n) {
            const wasZero = s.qty === 0n;
            s.qty += q;
            this.btc -= o.amount;
            const fillVal = Number(valueOf(q, open));
            s.entryVal = wasZero ? fillVal : s.entryVal + fillVal;
            s.peakVal = Math.max(s.peakVal, Number(valueOf(s.qty, this.latest.get(a) ?? open)));
          }
          // A zero-qty buy takes no BTC (engine rejects it at the fill).
        } else {
          const gross = valueOf(o.amount, open);
          this.btc += afterFee(gross);
          const qBefore = s.qty;
          s.qty -= o.amount;
          if (s.qty === 0n) { s.entryVal = 0; s.peakVal = 0; s.entryStep = -1; s.kind = ''; }
          else if (qBefore > 0n) {
            // A partial sale scales the cost basis and the peak with the
            // remaining quantity, so gain/stop math stays per-unit.
            const frac = Number(s.qty) / Number(qBefore);
            s.entryVal *= frac;
            s.peakVal *= frac;
          }
        }
      } else if (t > o.decisionT + STEP_MS) {
        // Missed its fill step: rejected (no_candle). A buy's spend was never
        // deducted in this mirror (deduction happens only at the fill), so
        // nothing to restore; the position is untouched either way.
      } else {
        kept.push(o);
      }
    }
    this.pending = kept;
  }

  private logRet(a: Asset, win: number): number {
    const c = this.st.get(a)!.closes;
    if (c.length <= win) return 0;
    return c[c.length - 1] - c[c.length - 1 - win];
  }

  private momentum(a: Asset): number {
    const p = this.p;
    return p.wShort * this.logRet(a, p.winShort)
      + p.wMed * this.logRet(a, p.winMed)
      + p.wLong * this.logRet(a, p.winLong);
  }

  /** The entry kind a new position would take right now. */
  private entryKind(): 'mom' | 'dip' {
    if (this.p.hybrid) return this.regimeUp ? 'mom' : 'dip';
    return this.p.dip ? 'dip' : 'mom';
  }

  /** The entry signal of any asset from its stored closes (for rotation). */
  private entrySigOf(b: Asset): number {
    const p = this.p;
    const sb = this.st.get(b)!;
    if (sb.closes.length <= p.winLong) return -999;
    const mS = p.wShort * this.logRet(b, p.winShort) + p.wMed * this.logRet(b, p.winMed);
    return this.entryKind() === 'dip' ? -mS : this.momentum(b);
  }

  /** True when any asset other than `a` is currently held. */
  private otherHeld(a: Asset): boolean {
    for (const b of ASSETS) {
      if (b === a) continue;
      if (this.st.get(b)!.qty - this.pendingSellQty(b) > 0n) return true;
    }
    return false;
  }

  private decide(line: string): { action: 'hold' } | { action: 'buy' | 'sell'; pct: number } {
    const HOLD = { action: 'hold' } as const;
    let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
    try { c = JSON.parse(line); } catch { return HOLD; }
    if (c === null || typeof c !== 'object') return HOLD;
    const { asset, t, open, close } = c;
    if (typeof asset !== 'string' || !ASSETS.includes(asset as Asset)
      || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string'
      || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
    const a = asset as Asset;
    const s = this.st.get(a)!;
    const o = BigInt(open);
    const cl = BigInt(close);
    const p = this.p;

    // New step: the step index advances with t (steps are 15 minutes apart).
    if (this.lastT === -1) { this.step = 0; }
    else if (t !== this.lastT) { this.step += Math.max(1, Math.round((t - this.lastT) / STEP_MS)); }
    this.lastT = t;

    // Fill settlement for this asset's line (fills land at this candle's open).
    this.settle(a, t, o);
    this.latest.set(a, cl);
    s.closes.push(Math.log(Number(cl)));
    s.opens.push(Math.log(Number(o)));
    if (s.closes.length > 400) { s.closes.shift(); s.opens.shift(); }

    // Market regime: the mean 12h log-return across assets with history.
    // Before 12h of history exists, fall back to the mean 3h return, so the
    // bot can read the regime (and enter) early in the window instead of
    // sitting out the first 48 steps.
    {
      let sum = 0; let cnt = 0;
      for (const b of ASSETS) {
        const sb = this.st.get(b)!;
        if (sb.closes.length > p.winLong) { sum += this.logRet(b, p.winLong); cnt++; }
      }
      if (cnt >= 2) { this.regimeUp = sum / cnt > 0; }
      else {
        let s2 = 0; let c2 = 0;
        for (const b of ASSETS) {
          const sb = this.st.get(b)!;
          const w = Math.min(p.winMed, sb.closes.length - 1);
          if (w >= 4) { s2 += this.logRet(b, w); c2++; }
        }
        this.regimeUp = c2 >= 2 && s2 / c2 > 0;
      }
    }

    const E = this.equity();
    if (E > this.peakE) this.peakE = E;
    // A guard episode that has run its course resets the guard's peak to the
    // current equity, so the guard needs a fresh drop to fire again instead of
    // re-firing forever on an old peak the market never regains.
    if (this.guardPeakReset && this.step >= this.guardUntil) {
      this.peakE = E;
      this.guardPeakReset = false;
    }
    const guarded = this.step < this.guardUntil;
    const ddBreach = E < (this.peakE * BigInt(Math.round((1 - p.guardThr) * 1e6))) / 1000000n;
    if (ddBreach && !guarded) {
      this.guardUntil = this.step + p.guardPause;
      this.guardPeakReset = true;
    }
    const inGuard = this.step < this.guardUntil;

    const held = s.qty - this.pendingSellQty(a) > 0n;
    const posVal = held ? Number(valueOf(s.qty, cl)) : 0;
    if (held) s.peakVal = Math.max(s.peakVal, posVal);

    // --- Signals (only from history already seen) ---
    const n = s.closes.length;
    const m = n > p.winLong ? this.momentum(a) : 0;
    const rShort = n > p.winShort ? this.logRet(a, p.winShort) : 0;
    const rMed = n > p.winMed ? this.logRet(a, p.winMed) : 0;
    const rLong = n > p.winLong ? this.logRet(a, p.winLong) : 0;
    const r1 = n > 1 ? s.closes[n - 1] - s.closes[n - 2] : 0;
    // Short composite (1h+3h) and its cross-sectional z; the dip mode keys
    // entries and exits on this, the momentum mode on the full composite.
    const mS = p.wShort * rShort + p.wMed * rMed;
    const zOf = (fn: (x: Asset) => number): number => {
      const ms: number[] = [];
      for (const b of ASSETS) {
        const sb = this.st.get(b)!;
        if (sb.closes.length > p.winLong) ms.push(fn(b));
      }
      if (ms.length < 2) return 0;
      const mean = ms.reduce((x, y) => x + y, 0) / ms.length;
      const sd = Math.sqrt(ms.reduce((x, y) => x + (y - mean) * (y - mean), 0) / ms.length);
      return sd > 1e-9 ? (fn(a) - mean) / sd : 0;
    };
    const zs = zOf((b) => this.momentum(b));
    const zsS = zOf((b) => p.wShort * this.logRet(b, p.winShort) + p.wMed * this.logRet(b, p.winMed));
    // Entry/exit signals, sign-flipped in dip mode so the same thresholds
    // apply: entrySig > buyM and entryZ > buyZ open a position.
    const kind = this.entryKind();
    const entrySig = kind === 'dip' ? -mS : m;
    const entryZ = kind === 'dip' ? -zsS : zs;
    const entryShort = kind === 'dip' ? -rShort : rShort;
    const endgame = this.step > p.lastBuyStep;
    const exitM = endgame ? p.endExitM : p.exitM;
    // Exit signal follows the KIND THAT OPENED the position: a momentum
    // position exits when m falls under exitM; a dip position exits when
    // the short composite recovers above -exitM.
    const heldKind = s.kind === '' ? kind : s.kind;
    const exitHit = heldKind === 'dip' ? mS > -exitM : m < exitM;

    // --- Exits first: a held position leaves on any exit trigger ---
    if (held) {
      const posDD = s.peakVal > 0 ? 1 - posVal / s.peakVal : 0;
      const gain = s.entryVal > 0 ? posVal / s.entryVal - 1 : 0;
      const shock = r1 < -p.shockThr;
      const heldSteps = s.entryStep >= 0 ? this.step - s.entryStep : 999;
      const hardStop = s.entryVal > 0 && posVal < s.entryVal * (1 - p.stopPct);
      const trailHit = gain > 0 && posDD > p.trailPct;
      const tpHit = gain > p.tpExit;
      const timeExit = heldSteps >= (heldKind === 'dip' ? p.maxHold : p.maxHoldMom);
      const momExit = heldSteps >= p.minHold && exitHit;
      const regimeExitHit = p.regimeExit && heldKind === 'mom' && !this.regimeUp && heldSteps >= p.minHold;
      let rotHit = false;
      if (p.rotMargin > 0) {
        let best = -999;
        for (const b of ASSETS) if (b !== a) best = Math.max(best, this.entrySigOf(b));
        rotHit = best > entrySig + p.rotMargin;
      }
      if (inGuard || shock || hardStop || trailHit || tpHit || timeExit || momExit || rotHit || regimeExitHit) {
        const order: PendingOrder = { asset: a, side: 'sell', amount: s.qty - this.pendingSellQty(a), step: this.step, decisionT: t };
        // Sell pct: the whole remaining position (sell 100 always closes it).
        this.pending.push(order);
        s.cooldownUntil = this.step + p.cooldown;
        s.leg2Until = -1;
        return { action: 'sell', pct: 100 };
      }
      // Take profit into strength: momentum mode trims when the short move
      // turns down, dip mode trims when it turns up.
      if (gain > p.tpThr && (heldKind === 'dip' ? rShort > 0 : rShort < 0)) {
        const avail = s.qty - this.pendingSellQty(a);
        if (avail > 0n) {
          this.pending.push({ asset: a, side: 'sell', amount: avail, step: this.step, decisionT: t });
          // Trim pct: sell half the position's value -> pct of E; approximate
          // by half the position's share of E, floored, min 20.
          const posShare = Number((BigInt(Math.round(posVal)) * 100n) / E);
          const pct = Math.max(20, Math.min(100, Math.round(posShare / 2)));
          // Recompute the sell quantity from the pct the engine will use:
          // want = E*pct/100 worth at close; use it only if it is < the full
          // position, else fall back to a full exit next line. Here we keep the
          // pending amount as the full available qty only when pct >= share.
          if (pct >= posShare) {
            // pct covers the whole position: keep full-qty pending, sell 100.
            this.pending[this.pending.length - 1]!.amount = avail;
            return { action: 'sell', pct: 100 };
          }
          const wantQty = (E * BigInt(pct) / 100n * PBTC) / cl;
          this.pending[this.pending.length - 1]!.amount = wantQty > 0n && wantQty < avail ? wantQty : avail;
          return { action: 'sell', pct };
        }
      }
      // Scale-in second leg: the entry signal persists into the next step.
      // With pyramiding, keep adding a leg each step while the signal
      // persists, up to pyramidMax % of holdings in the position.
      if (s.leg2Until === this.step && !inGuard && !endgame && entrySig > p.buyM * 0.5 && entryShort >= 0) {
        const pct = this.sizeBuy(E, p.leg2Pct);
        if (pct !== null) {
          if (p.pyramid) {
            const share = Number((BigInt(Math.round(posVal)) * 100n) / E);
            s.leg2Until = share + pct <= p.pyramidMax ? this.step + 1 : -1;
          } else s.leg2Until = -1;
          if (s.entryStep < 0) s.entryStep = this.step;
          this.pending.push({ asset: a, side: 'buy', amount: (E * BigInt(pct)) / 100n, step: this.step, decisionT: t });
          return { action: 'buy', pct };
        }
      }
      return HOLD;
    }

    // --- Entries ---
    if (inGuard || endgame) return HOLD;
    if (this.step < s.cooldownUntil) return HOLD;
    if (p.singlePos && this.otherHeld(a)) return HOLD;
    const needM = this.step < p.warmupSteps ? p.warmupBuyM : p.buyM;
    if (n <= p.winLong) {
      // Warm-up: only the short/medium windows exist; require a strong move.
      const mWarm = p.wShort * this.logRet(a, Math.min(p.winShort, n - 1))
        + p.wMed * this.logRet(a, Math.min(p.winMed, n - 1));
      const warmKind = p.hybrid ? (this.regimeUp ? 'mom' : 'dip') : (p.dip ? 'dip' : 'mom');
      const warmSig = warmKind === 'dip' ? -mWarm : mWarm;
      const warmShort = warmKind === 'dip' ? -rShort : rShort;
      if (warmSig < needM || warmShort < p.buyShortMin) return HOLD;
      const pct = this.sizeBuy(E, p.basePct);
      if (pct === null) return HOLD;
      if (s.entryStep < 0) s.entryStep = this.step;
      s.kind = warmKind;
      this.pending.push({ asset: a, side: 'buy', amount: (E * BigInt(pct)) / 100n, step: this.step, decisionT: t });
      s.leg2Until = this.step + 1;
      s.leg2Pct = p.leg2Pct;
      return { action: 'buy', pct };
    }
    if (entrySig < needM || entryZ < p.buyZ || entryShort < p.buyShortMin) return HOLD;
    if (kind === 'dip' && p.dipSharp > 0 && r1 > -p.dipSharp) return HOLD;
    if (kind === 'dip' && rLong < p.trendMin) return HOLD;
    const pct = this.sizeBuy(E, kind === 'dip' ? p.dipPct : Math.round(p.basePct + p.zSlope * Math.max(0, entryZ)));
    if (pct === null) return HOLD;
    if (s.entryStep < 0) s.entryStep = this.step;
    s.kind = kind;
    this.pending.push({ asset: a, side: 'buy', amount: (E * BigInt(pct)) / 100n, step: this.step, decisionT: t });
    s.leg2Until = this.step + 1;
    s.leg2Pct = p.leg2Pct;
    return { action: 'buy', pct };
  }

  /** Clamp a wanted pct to [20, maxPct] and to the BTC actually available. */
  private sizeBuy(E: bigint, want: number): number | null {
    const p = this.p;
    let pct = Math.max(20, Math.min(p.maxPct, Math.round(want)));
    const avail = this.btc - this.pendingBuySpendTotal();
    if (avail <= 0n) return null;
    // spend = E*pct/100 must fit in avail; shrink pct until it does.
    while (pct > 20 && (E * BigInt(pct)) / 100n > avail) pct -= 5;
    if ((E * BigInt(pct)) / 100n > avail) return null;
    return pct;
  }

  /** One input line in, one decision object out. */
  onLine(line: string): { action: 'hold' } | { action: 'buy' | 'sell'; pct: number } {
    return this.decide(line);
  }
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

async function main(): Promise<void> {
  const bot = new Bot(DEFAULT_PARAMS);
  for await (const line of stdinLines()) {
    if (!process.stdout.write(`${JSON.stringify(bot.onLine(line))}\n`)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

const invoked = process.argv[1] !== undefined
  && (process.argv[1].endsWith('/main.ts') || process.argv[1].endsWith('/main.js')
    || process.argv[1].endsWith('\\main.ts') || process.argv[1].endsWith('\\main.js'));
if (invoked) void main();
