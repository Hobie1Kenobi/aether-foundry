"use strict";

/**
 * Pure simulation core for the mainnet shadow market maker. No I/O, no keys, no orders.
 *
 * Quoting reuses the sandbox MM strategy (src/perps/strategies/mm.js decide()) unchanged, adapted to
 * unleveraged spot: the "position" is the XRP held above/below a 50/50 split, the inventory cap is
 * utilization x equity/2, and every quote is then clipped to what the virtual wallet actually holds
 * (RLUSD for bids, XRP above reserve for asks) and to post-only (never crosses the live book).
 *
 * Conservative fill model (see fillFor): a resting virtual quote fills only when the real market
 * trades THROUGH its price (strictly better for the counterparty) while the quote is still live:
 *   - CLOB: the next snapshot shows real resting offers priced through our level (they would have
 *     crossed us), filled up to their size; equal-price offers never fill us (no queue priority).
 *   - AMM: the AMM's post-trade price path (account_tx metadata) moved past our level; we fill at most
 *     the XRP the AMM traded beyond our price on its constant-product curve.
 * Fill size = min(our size, max(clob volume, amm volume)) -- overlapping flow is never summed.
 * Fills happen at our quote price (no price improvement, no rebate). Every quote placement costs one
 * OfferCreate and every refresh of a live quote one OfferCancel + one OfferCreate, at the real fee.
 */

const mm = require("../perps/strategies/mm");

function fillFor(quote, obs) {
  const P = quote.price;
  // Evidence only counts while the quote was live: after the ledger it was placed in, up to its expiry.
  const liveNow = obs.now_ripple === undefined || quote.expires_ripple === undefined || obs.now_ripple <= quote.expires_ripple;
  const pts = (obs.amm_points || []).filter((p) => (quote.placed_ledger === undefined || p.ledger > quote.placed_ledger)
    && (quote.expires_ripple === undefined || p.date <= quote.expires_ripple));
  let clob = 0;
  let amm = 0;
  if (quote.side === "bid") {
    if (liveNow) for (const [p, q] of obs.asks || []) if (p < P) clob += q;
    for (const pt of pts) if (pt.price < P && pt.k > 0) amm = Math.max(amm, Math.sqrt(pt.k / pt.price) - Math.sqrt(pt.k / P));
  } else {
    if (liveNow) for (const [p, q] of obs.bids || []) if (p > P) clob += q;
    for (const pt of pts) if (pt.price > P && pt.k > 0) amm = Math.max(amm, Math.sqrt(pt.k / P) - Math.sqrt(pt.k / pt.price));
  }
  const size = Math.min(quote.size, Math.max(clob, amm));
  return { size: size > 1e-6 ? size : 0, via: clob >= amm ? "clob" : "amm", clob_volume: +clob.toFixed(6), amm_volume: +amm.toFixed(6) };
}

function newVariant(v, mid, policy, nowIso) {
  const n = policy.virtual_notional_xrp;
  const xrp = n * policy.start_split_xrp;
  const rlusd = (n - xrp) * mid;
  return { id: v.id, half_spread: v.half_spread, xrp, rlusd, start: { xrp, rlusd, mid, ts: nowIso, equity: n },
    pos: 0, avg: 0, realized_rlusd: 0, fees_xrp: 0, txs: 0, fills: 0, fill_xrp: 0, peak: n, max_dd_pct: 0, quotes: [], quote_ref: null };
}

/** Average-cost accounting of the XRP traded since start (pos, signed). Realized in RLUSD. */
function applyFill(st, side, price, size) {
  const dq = side === "bid" ? size : -size;
  if (side === "bid") { st.xrp += size; st.rlusd -= size * price; } else { st.xrp -= size; st.rlusd += size * price; }
  if (st.pos === 0 || Math.sign(st.pos) === Math.sign(dq)) {
    st.avg = (st.avg * Math.abs(st.pos) + price * Math.abs(dq)) / (Math.abs(st.pos) + Math.abs(dq));
    st.pos += dq;
  } else {
    const closed = Math.min(Math.abs(dq), Math.abs(st.pos));
    st.realized_rlusd += closed * (side === "ask" ? price - st.avg : st.avg - price);
    st.pos += dq;
    if (Math.abs(st.pos) < 1e-12) { st.pos = 0; st.avg = 0; } else if (Math.abs(dq) > closed) st.avg = price;
  }
  st.fills += 1;
  st.fill_xrp += size;
}

function marks(st, mid) {
  const equity = st.xrp + st.rlusd / mid;
  const hold = st.start.xrp + st.start.rlusd / mid;
  const unrealized = st.pos * (mid - st.avg);
  st.peak = Math.max(st.peak, equity);
  const dd = st.peak > 0 ? ((st.peak - equity) / st.peak) * 100 : 0;
  st.max_dd_pct = Math.max(st.max_dd_pct, dd);
  const r = (x, d) => +x.toFixed(d === undefined ? 6 : d);
  return { equity_xrp: r(equity), hold_xrp: r(hold), pnl_xrp: r(equity - st.start.equity), edge_vs_hold_xrp: r(equity - hold),
    realized_xrp: r(st.realized_rlusd / mid), unrealized_xrp: r(unrealized / mid), fees_xrp_total: r(st.fees_xrp, 8),
    drawdown_pct: r(dd, 4), max_drawdown_pct: r(st.max_dd_pct, 4), xrp: r(st.xrp), rlusd: r(st.rlusd), inventory_xrp: r(st.xrp - equity / 2) };
}

/** Quotes for one variant from the sandbox MM decide(), clipped to spot balances, reserve and post-only. */
function planQuotes(st, market, policy, refMid) {
  const mid = market.mid;
  const ref = refMid > 0 ? refMid : mid; // quoting anchor (the Coinbase-anchored variant passes its own); equity/marks still use the real mid
  const equity = st.xrp + st.rlusd / mid;
  const lev = "1";
  const d = mm.decide({
    cell: { leverage: lev },
    params: { half_spread: { [lev]: st.half_spread }, levels: policy.levels, requote_move: policy.requote_move, inventory_skew: policy.inventory_skew },
    market: { index: ref, mark: ref },
    budget: { notional: policy.utilization * (equity / 2) * mid },
    account: { netSize: st.xrp - equity / 2 },
  });
  const res = policy.reserve_xrp;
  let xrpFree = st.xrp - res.base - res.trustline - res.per_offer * (d.quotes.length || 0);
  let rlusdFree = st.rlusd;
  const out = [];
  for (const q of d.quotes) {
    const side = q.side === "long" ? "bid" : "ask";
    let size = q.size;
    if (side === "bid") {
      if (market.best_ask && q.price >= market.best_ask) continue; // post-only
      size = Math.min(size, Math.max(0, rlusdFree / q.price));
      rlusdFree -= size * q.price;
    } else {
      if (market.best_bid && q.price <= market.best_bid) continue;
      size = Math.min(size, Math.max(0, xrpFree));
      xrpFree -= size;
    }
    if (size >= 1) out.push({ side, price: q.price, size: +size.toFixed(6) });
  }
  return { quotes: out, reason: d.reason };
}

/**
 * One tick for one variant. `obs` describes what happened since the last tick (fill evidence).
 * Returns the journal fragment; mutates `st`.
 */
function stepVariant(st, market, obs, policy, ctx) {
  const fills = [];
  for (const q of st.quotes) {
    const f = fillFor(q, obs);
    if (f.size > 0) {
      applyFill(st, q.side, q.price, f.size);
      q.size = +(q.size - f.size).toFixed(6);
      fills.push({ side: q.side, price: q.price, size: +f.size.toFixed(6), via: f.via, clob_volume: f.clob_volume, amm_volume: f.amm_volume });
    }
  }
  const live = st.quotes.filter((q) => q.size >= 1e-6 && q.expires_ripple > market.ripple_time);
  const refMid = ctx.ref_mid > 0 ? ctx.ref_mid : market.mid;
  const moved = st.quote_ref ? Math.abs(refMid - st.quote_ref) / st.quote_ref : Infinity;
  const needRequote = !live.length || fills.length > 0 || moved > policy.requote_move || live.length !== st.quotes.length;
  let txs = 0;
  let reason = "resting";
  if (needRequote) {
    const plan = planQuotes(st, market, policy, refMid);
    const perRefresh = policy.count_cancel_and_create_per_refresh ? 2 : 1;
    txs = live.length * perRefresh + Math.max(0, plan.quotes.length - live.length);
    if (!plan.quotes.length) txs = live.length; // cancel only
    st.quotes = plan.quotes.map((q) => Object.assign(q, { placed_ledger: market.ledger, placed_ripple: market.ripple_time, expires_ripple: market.ripple_time + policy.quote_expiry_seconds }));
    st.quote_ref = refMid;
    reason = plan.reason;
  }
  const fee = txs * ctx.fee_drops / 1e6;
  st.fees_xrp += fee;
  st.xrp -= fee;
  st.txs += txs;
  return Object.assign({ id: st.id, half_spread: st.half_spread, fills, requoted: needRequote, txs, tx_fee_xrp: +fee.toFixed(8),
    fill_count_total: st.fills, fill_xrp_total: +st.fill_xrp.toFixed(6), tx_count_total: st.txs,
    quotes: st.quotes.map((q) => ({ side: q.side, price: q.price, size: q.size })), reason }, marks(st, market.mid));
}

module.exports = { fillFor, newVariant, applyFill, marks, planQuotes, stepVariant };
