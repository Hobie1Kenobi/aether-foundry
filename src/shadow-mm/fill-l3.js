"use strict";

/**
 * L3 fill model for the per-ledger shadow MM (HS08CB). Pure; no I/O, no keys, no orders.
 *
 * A quote placed on the closed state of ledger N can first be filled in ledger N+1 (XRPL batches
 * transactions; we do not control ordering). The landing ledger is counted at `landing_weight`
 * (default 0.5). At an equal price we sit behind every offer already resting there when we arrived
 * (queue ahead shrinks only as that level is eaten). A taker that consumed real offers priced
 * THROUGH our quote (worse for them) would have hit us first, up to our remaining size. AMM pool
 * moves past our price count as additional flow (constant-product, fee-adjusted). Partial fills
 * carry over. A gap in the ledger stream cancels quotes (we cannot see the missed fills).
 */

function flowThrough(events, side, price, prevAmm, currAmm) {
  let better = 0; let equal = 0;
  const oSide = side === "ask" ? "a" : "b";
  for (const e of events || []) {
    if (e.s !== oSide || (e.op !== "part" && e.op !== "fill") || !(e.d > 0)) continue;
    const rel = (e.px - price) / price;
    if (Math.abs(rel) < 1e-7) equal += e.d;
    else if ((side === "ask" && e.px > price) || (side === "bid" && e.px < price)) better += e.d;
  }
  if (prevAmm && currAmm && prevAmm[0] > 0 && currAmm[0] > 0) {
    const f = (currAmm[2] || 0) / 100000; const k = prevAmm[0] * prevAmm[1];
    const b0 = prevAmm[0]; const b1 = currAmm[0];
    if (side === "ask" && b1 < b0) { const bs = Math.sqrt(k / (price * (1 - f))); better += Math.max(0, Math.min(b0, bs) - b1); }
    if (side === "bid" && b1 > b0) { const bs = Math.sqrt(k * (1 - f) / price); better += Math.max(0, b1 - Math.max(b0, bs)); }
  }
  return { better, equal };
}

/**
 * Apply one ledger of real taker flow to live virtual quotes. Mutates quotes (rem, ahead).
 * Returns fills [{side, price, size, via, clob, amm}].
 */
function fillQuotes(quotes, ledger, events, prevAmm, currAmm, landingWeight) {
  const wDefault = landingWeight === undefined ? 0.5 : landingWeight;
  const fills = [];
  for (const q of quotes || []) {
    if (ledger <= q.placed_ledger || !(q.rem > 0)) continue;
    const fl = flowThrough(events, q.side, q.price, prevAmm, currAmm);
    const weight = ledger === q.placed_ledger + 1 ? wDefault : 1;
    let avail = fl.better * weight;
    const eqEat = fl.equal * weight;
    if (eqEat > (q.ahead || 0)) { avail += eqEat - (q.ahead || 0); q.ahead = 0; }
    else q.ahead = (q.ahead || 0) - eqEat;
    const size = Math.min(q.rem, avail);
    if (size > 1e-9) {
      q.rem = +(q.rem - size).toFixed(6);
      fills.push({ side: q.side, price: q.price, size: +size.toFixed(6), via: fl.better >= fl.equal ? "clob" : "amm", clob: +fl.better.toFixed(6), amm: 0 });
    }
  }
  return fills;
}

/** Size already resting at `price` on `side` ('b' or 'a') in aggregated levels [[px, sz, n], ...]. */
function queueAhead(levels, price) {
  if (!levels) return 0;
  for (const lv of levels) if (Math.abs(lv[0] / price - 1) < 1e-7) return lv[1];
  return 0;
}

module.exports = { flowThrough, fillQuotes, queueAhead };
