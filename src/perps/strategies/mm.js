"use strict";

/**
 * Market making: two-sided quotes around the index (fallback mark) with a leverage-dependent half
 * spread, `levels` per side, and inventory skew. At the inventory cap only the reducing side quotes.
 */
function decide({ cell, params, market, budget, account }) {
  const p = Object.assign({ half_spread: { 2: 0.004, 5: 0.003, 10: 0.002 }, levels: 2, requote_move: 0.001, inventory_skew: 0.5 }, params || {});
  const ref = market.index > 0 ? market.index : market.mark;
  if (!(ref > 0)) return { kind: "quotes", quotes: [], reason: "no reference price" };
  const hs = Number(p.half_spread[String(cell.leverage)] || 0.003);
  const cap = budget.notional; // gross inventory cap (notional) == equity x leverage x utilization
  const inv = (account.netSize || 0) * ref; // signed notional
  const fill = cap > 0 ? Math.max(-1, Math.min(1, inv / cap)) : 0;
  const perLevel = Math.max(0, cap / (2 * p.levels));
  const quotes = [];
  for (let l = 0; l < p.levels; l += 1) {
    const step = hs * (1 + l);
    // long inventory -> shade both quotes down, shrink bids; short inventory -> the mirror
    const shade = -fill * p.inventory_skew * hs;
    const bidSize = (perLevel * (1 - Math.max(0, fill))) / ref;
    const askSize = (perLevel * (1 + Math.min(0, fill))) / ref;
    if (fill < 1 && bidSize > 0) quotes.push({ side: "long", price: +(ref * (1 - step + shade)).toFixed(4), size: bidSize, reduces: inv < 0 });
    if (fill > -1 && askSize > 0) quotes.push({ side: "short", price: +(ref * (1 + step + shade)).toFixed(4), size: askSize, reduces: inv > 0 });
  }
  return { kind: "quotes", quotes, reason: `ref=${ref} hs=${hs} inventory=${inv.toFixed(2)} fill=${fill.toFixed(2)}`, requote_move: p.requote_move };
}

module.exports = { decide, name: "mm" };
