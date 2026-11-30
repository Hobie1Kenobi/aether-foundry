"use strict";

/** Pure risk + order-planning rules for the perps practice sandbox (policy/perps-sandbox.json). */

function loadPolicy(file) {
  const fs = require("node:fs");
  const p = JSON.parse(fs.readFileSync(file, "utf8"));
  validatePolicy(p);
  return p;
}

function validatePolicy(p) {
  const errs = [];
  if (p.network_id_required !== 1) errs.push("network_id_required must be 1 (XRPL Testnet)");
  if (!/testnet|altnet|127\.0\.0\.1|localhost/i.test(String(p.xrpl_rpc || ""))) errs.push("xrpl_rpc must be a testnet endpoint");
  if (!p.kill_file) errs.push("kill_file required");
  const c = p.caps || {};
  if (!(c.max_deposit_xrp_per_cell > 0 && c.max_deposit_xrp_per_cell <= 50)) errs.push("max_deposit_xrp_per_cell must be in (0, 50]");
  if (c.notional_le_equity_times_leverage !== true) errs.push("notional_le_equity_times_leverage must be true");
  if (!(c.max_utilization > 0 && c.max_utilization <= 1)) errs.push("max_utilization must be in (0, 1]");
  if (c.drawdown_flatten_pause !== 0.5) errs.push("drawdown_flatten_pause must be 0.5");
  if (!(Number.isInteger(c.daily_order_cap_per_cell) && c.daily_order_cap_per_cell > 0)) errs.push("daily_order_cap_per_cell must be a positive integer");
  if (c.mm_free_margin_buffer !== undefined && !(c.mm_free_margin_buffer >= 0.05 && c.mm_free_margin_buffer <= 0.9)) errs.push("mm_free_margin_buffer must be in [0.05, 0.9]");
  if (c.reduce_order_leverage !== 20) errs.push("reduce_order_leverage must be 20 (upstream margin pre-check quirk)");
  for (const cell of p.cells || []) {
    if (![2, 5, 10].includes(cell.leverage)) errs.push(`${cell.id}: leverage must be 2, 5 or 10`);
    if (!["trend", "meanrev", "carry", "mm"].includes(cell.strategy)) errs.push(`${cell.id}: unknown strategy`);
  }
  if ((p.cells || []).length !== 12) errs.push("expected 12 cells");
  if (errs.length) {
    const e = new Error(`invalid perps policy: ${errs.join("; ")}`);
    e.code = "POLICY";
    throw e;
  }
  return true;
}

/** Notional budget: equity x leverage x utilization x bandit weight (never above equity x leverage). */
function budgetFor(cell, account, policy, weight) {
  const eq = Math.max(0, Number(account.equity) || 0);
  const w = Math.max(0, Math.min(1, weight === undefined ? 1 : weight));
  const util = Math.min(1, policy.caps.max_utilization);
  return { notional: eq * cell.leverage * util * w, hardCap: eq * cell.leverage };
}

/** Clamp a signed target size so |target| x mark <= equity x leverage (the hard policy cap). */
function clampTarget(target, mark, hardCapNotional) {
  if (target === null || target === undefined || !(mark > 0)) return target;
  const maxSize = hardCapNotional / mark;
  return Math.max(-maxSize, Math.min(maxSize, target));
}

/**
 * Turn a signed target (XRP) into IOC orders against the book. A reducing leg is sent at the
 * policy reduce leverage (20x) because the upstream pre-check reserves margin even for a reduce;
 * an opening leg uses the cell's fixed leverage.
 */
function planTakerOrders({ net, target, mark, book, cell, policy }) {
  const caps = policy.caps;
  if (target === null || target === undefined) return { orders: [], note: "no target" };
  const delta = target - net;
  if (Math.abs(delta) < caps.min_order_size_xrp) return { orders: [], note: "within min size" };
  const side = delta > 0 ? "long" : "short";
  const best = side === "long" ? book.bestAsk : book.bestBid;
  if (!(best > 0)) return { orders: [], note: "no liquidity on the needed side" };
  if (Math.abs(best - mark) / mark > caps.max_price_deviation_from_mark) return { orders: [], note: `best ${best} too far from mark ${mark}` };
  const orders = [];
  let remaining = Math.abs(delta);
  const reducing = net !== 0 && Math.sign(delta) !== Math.sign(net);
  if (reducing) {
    const r = Math.min(remaining, Math.abs(net));
    orders.push({ side, size: +r.toFixed(6), price: best, leverage: caps.reduce_order_leverage, tif: "ioc", leg: "reduce" });
    remaining -= r;
  }
  if (remaining >= caps.min_order_size_xrp) orders.push({ side, size: +remaining.toFixed(6), price: best, leverage: cell.leverage, tif: "ioc", leg: "open" });
  return { orders, note: reducing ? "reduce first" : "open" };
}

/** Flatten everything with reduce orders at 20x, crossing up to the policy deviation from mark. */
function planFlatten({ net, mark, book, policy }) {
  if (Math.abs(net) < 1e-8) return [];
  const side = net > 0 ? "short" : "long";
  const best = side === "long" ? book.bestAsk : book.bestBid;
  const dev = policy.caps.max_price_deviation_from_mark;
  const limit = side === "long" ? mark * (1 + dev) : mark * (1 - dev);
  const price = best > 0 ? (side === "long" ? Math.min(best, limit) : Math.max(best, limit)) : limit;
  return [{ side, size: +Math.abs(net).toFixed(6), price: +price.toFixed(4), leverage: policy.caps.reduce_order_leverage, tif: "ioc", leg: "flatten" }];
}

/**
 * Fit market-maker quotes to the cell's FREE margin so the orchestrator's reserve-at-placement check
 * (required = size x price / order leverage, summed over this user's resting orders) does not reject
 * them. Budget = free x (1 - buffer). Reducing quotes (sent at the reduce leverage, cheap to reserve)
 * are funded first; opening quotes share what is left pro rata. Quotes that end up below the minimum
 * order size are dropped rather than sent to be rejected. Pure.
 */
function fitQuotesToMargin(quotes, { free, buffer, minSize, cellLeverage, reduceLeverage }) {
  const buf = Math.max(0, Math.min(0.9, Number.isFinite(Number(buffer)) ? Number(buffer) : 0.2));
  const budget = Math.max(0, Number(free) || 0) * (1 - buf);
  const levOf = (q) => (q.reduces ? reduceLeverage : cellLeverage);
  const reqOf = (q, size) => (size * q.price) / levOf(q);
  const out = []; const dropped = [];
  let left = budget;
  const fitGroup = (group) => {
    const want = group.reduce((a, q) => a + reqOf(q, q.size), 0);
    const scale = want > 0 ? Math.min(1, left / want) : 0;
    for (const q of group) {
      const size = Math.floor(q.size * scale * 1e4) / 1e4;
      if (size < minSize || !(q.price > 0)) { dropped.push(Object.assign({}, q, { fitted_size: size })); continue; }
      out.push(Object.assign({}, q, { size, scaled: scale < 1 }));
      left -= reqOf(q, size);
    }
  };
  fitGroup(quotes.filter((q) => q.reduces));
  fitGroup(quotes.filter((q) => !q.reduces));
  const required = out.reduce((a, q) => a + reqOf(q, q.size), 0);
  return { quotes: out, dropped, free: +(Number(free) || 0).toFixed(8), budget: +budget.toFixed(8), required: +required.toFixed(8), buffer: buf };
}

function drawdown(peak, equity) {
  if (!(peak > 0)) return 0;
  return Math.max(0, 1 - equity / peak);
}

function netSize(positions) {
  return (positions || []).reduce((a, p) => a + (p.side === "long" ? 1 : -1) * Number(p.size || 0), 0);
}

function ctDay(date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(date || new Date());
}

module.exports = { loadPolicy, validatePolicy, budgetFor, clampTarget, planTakerOrders, planFlatten, fitQuotesToMargin, drawdown, netSize, ctDay };
