"use strict";

/** Mean reversion: z-score of mark against its rolling mean. Fade stretches, flatten near the mean, hold in between. */
const { sma, stdev, targetFor } = require("./common");

function decide({ params, market, budget, account }) {
  const p = Object.assign({ window: 20, entry_z: 1.5, exit_z: 0.3 }, params || {});
  const h = market.history || [];
  if (h.length < p.window) return { kind: "target", target: null, reason: `warming up (${h.length}/${p.window} samples)` };
  const m = sma(h, p.window); const sd = stdev(h, p.window);
  if (!(sd > 0)) return { kind: "target", target: 0, reason: "flat series (sd=0)", signal: { z: 0 } };
  const z = (market.mark - m) / sd;
  const held = account && account.netSize ? Math.sign(account.netSize) : 0;
  let dir;
  if (z >= p.entry_z) dir = -1;
  else if (z <= -p.entry_z) dir = 1;
  else if (Math.abs(z) <= p.exit_z) dir = 0;
  else dir = held; // keep what we have between exit and entry bands
  return { kind: "target", target: targetFor(dir, budget.notional, market.mark), reason: `z=${z.toFixed(2)} mean=${m.toFixed(5)} sd=${sd.toFixed(6)}`, signal: { z, dir } };
}

module.exports = { decide, name: "meanrev" };
