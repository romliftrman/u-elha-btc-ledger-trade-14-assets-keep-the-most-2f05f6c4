# STRATEGY.md — BTC Ledger v2

## Idea in one paragraph

The practice window is two flat days plus one +9–11% rally day, and the
offline optimum (an all-in DP that pays the true one-step-in-BTC switch cost)
is 1.433e12 with 49 switches, almost all of them dip entries. Online, though,
the dip edge is thin (median +27bp over 12 steps after a deep dip) and every
exit rule we tested — momentum exit, stop-loss, trailing stop, profit target,
drawdown guard, regime exit — fired during chop and sold the rally entry.
So v2 is a **patient trend rider**: it sits flat in BTC while the market
regime is down, pyramids into the rally leader once momentum confirms, and
then holds to the close, exiting only on a genuine crash signal.

## Rules (all online — only candles already seen)

- **Regime.** The mean 12h log-return across ETH/SOL/RAY (3h before 12h of
  history exists). Up regime → momentum entries; down regime → no entries
  (dip entries are disabled: catching falling knives lost money in every
  backtest; the only dip trades are short warm-up scalps in the first 48
  steps).
- **Entry.** Composite momentum = 0.5·(1h log-return) + 0.3·(3h) + 0.2·(12h).
  Above +0.4% opens a position in the leading asset, sized 40% of total
  holdings plus 15 points per unit of cross-sectional z-score, capped at 80%.
  At most one asset is held at a time (a second line in the same step can
  still fill before the first asset's fill is mirrored — see the mirror note
  in main.ts — so the book can briefly hold two).
- **Scale-in pyramid.** While the entry signal persists, a 20% leg is added
  each step, up to 100% of holdings in the position. On practice this went
  all-in on the rally and is worth ~+0.5% of score versus a single leg.
- **Exits.** Only a −2% one-step drop (shock-exit, a crash guard). No
  momentum exit, no stop-loss, no trailing stop, no profit target, no
  drawdown guard, no regime exit — the grid search showed each of them
  reduces the practice score. After step 264 no new buys open and exits
  tighten slightly (momentum under +0.2% exits), so the book is protected
  into the closing sale.
- **Ledger mirror.** An exact BigInt mirror of the engine (BTC balance,
  quantities, pending fills, fill-at-next-open) sizes every buy inside the
  BTC actually available, so a buy is never rejected for insufficient BTC.
  Sells always close the whole remaining position.

## What it does on practice (kit grade-local)

- Score **1,074,203,479,205 pBTC** (v1: 1,068,692,794,135), final BTC
  1,100,757,662,749, worst drawdown 24,123 ppm, **7 trades**, 0 rejected.
- Behaviour: one warm-up RAY dip scalp (+0.8% net, sold after 24 steps),
  then RAY + ETH bought at steps 52–53, pyramided to ~100%, held to the
  close through the day-3 rally.

## Robustness (offline, same policy, no re-tuning)

- 96-step sub-windows (cold start each): 0.973 / 0.975 / 1.050.
- Rolling 96-step stretches inside the full run: 0.976 / 0.979 / 1.082.
- Circularly shifted series (per-asset offsets): 0.892 / 0.881 / 0.982.
- Time-reversed series: 0.878 (buy-and-hold ETH: 0.815 on the same test).
- Block-shuffled 24-step blocks, seeds 1/7/42/123: 0.828 / 0.786 / 0.871 /
  0.850 — the weak spot: in shuffled (trend-less) data the no-exit rule
  rides gradual declines, drawdown up to 12.4%. A 2% drawdown guard fixes
  the shuffled worst case (0.854) but costs 12 points on practice
  (0.953), so it is deliberately left OFF: the final window is the same
  market one week on, not a shuffled one.
- Deterministic: the kit grader's two runs reproduce byte for byte.

## What it does not do

- No hardcoded schedule, prices, or practice-window facts. No future data:
  every signal uses closes at or before the line being answered.
- No network, no randomness, no clock. Node 22 stdlib only, one file.
