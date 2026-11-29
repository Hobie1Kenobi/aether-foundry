"use strict";

/** Trend-following: fast/slow EMA crossover on the mark series. Long above, short below, flat in the deadband. */
const { ema, targetFor } = require("./common");

function decide({ params, market, budget }) {
  const p = Object.assign({ fast: 5, slow: 20, deadband: 0.0005 }, params || {});
  const h = market.history || [];
  if (h.length < p.slow) return { kind: "target", target: null, reason: `warming up (${h.length}/${p.slow} samples)` };
  const f = ema(h, p.fast); const s = ema(h, p.slow);
  const gap = (f - s) / s;
  const dir = gap > p.deadband ? 1 : gap < -p.deadband ? -1 : 0;
  return { kind: "target", target: targetFor(dir, budget.notional, market.mark), reason: `ema${p.fast}=${f.toFixed(5)} ema${p.slow}=${s.toFixed(5)} gap=${(gap * 100).toFixed(3)}%`, signal: { gap, dir } };
}

module.exports = { decide, name: "trend" };
