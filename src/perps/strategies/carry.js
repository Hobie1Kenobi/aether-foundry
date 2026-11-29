"use strict";

/**
 * Funding-rate carry: take the side that RECEIVES funding. Premium = (mark - index) / index.
 * Premium > +threshold -> longs pay -> go short (with XRP collateral a short is roughly delta-neutral).
 * Premium < -threshold -> shorts pay -> go long. Otherwise flat.
 */
const { targetFor } = require("./common");

function decide({ params, market, budget }) {
  const p = Object.assign({ premium_threshold: 0.0002 }, params || {});
  if (!(market.index > 0) || !(market.mark > 0)) return { kind: "target", target: null, reason: "no index/mark" };
  const premium = (market.mark - market.index) / market.index;
  const dir = premium > p.premium_threshold ? -1 : premium < -p.premium_threshold ? 1 : 0;
  return { kind: "target", target: targetFor(dir, budget.notional, market.mark), reason: `premium=${(premium * 100).toFixed(4)}%`, signal: { premium, dir } };
}

module.exports = { decide, name: "carry" };
