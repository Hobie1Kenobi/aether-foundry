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
  if (c.mm_reduce_margin_buffer !== undefined && !(c.mm_reduce_margin_buffer >= 0.01 && c.mm_reduce_margin_buffer <= (c.mm_free_margin_buffer || 0.9))) errs.push("mm_reduce_margin_buffer must be in [0.01, mm_free_margin_buffer]");
  if (c.taker_free_margin_buffer !== undefined && !(c.taker_free_margin_buffer >= 0.05 && c.taker_free_margin_buffer <= 0.9)) errs.push("taker_free_margin_buffer must be in [0.05, 0.9]");
  if (c.fee_rate !== undefined && !(c.fee_rate >= 0 && c.fee_rate <= 0.01)) errs.push("fee_rate must be in [0, 0.01]");
  if (c.collateral_haircut !== undefined && !(c.collateral_haircut > 0 && c.collateral_haircut <= 1)) errs.push("collateral_haircut must be in (0, 1]");
  if (c.mm_stale_price_seconds !== undefined && !(c.mm_stale_price_seconds >= 30)) errs.push("mm_stale_price_seconds must be >= 30");
  if (c.mm_resume_max_dislocation !== undefined && !(c.mm_resume_max_dislocation > 0 && c.mm_resume_max_dislocation <= 0.05)) errs.push("mm_resume_max_dislocation must be in (0, 0.05]");
  if (c.mm_pause_dislocation !== undefined && !(c.mm_pause_dislocation >= (c.mm_resume_max_dislocation || 0) && c.mm_pause_dislocation <= 0.1)) errs.push("mm_pause_dislocation must be in [mm_resume_max_dislocation, 0.1]");
  if (c.mm_widen_multiplier !== undefined && !(c.mm_widen_multiplier >= 1 && c.mm_widen_multiplier <= 10)) errs.push("mm_widen_multiplier must be in [1, 10]");
  if (c.mm_inventory_cap_equity !== undefined) for (const l of ["2", "5", "10"]) if (!(c.mm_inventory_cap_equity[l] > 0 && c.mm_inventory_cap_equity[l] <= Number(l))) errs.push(`mm_inventory_cap_equity[${l}] must be in (0, ${l}]`);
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
 * them. Reducing quotes (sent at the reduce leverage) are funded first against free x (1 - reduceBuffer):
 * they shrink inventory and free margin when they fill, so a margin-starved cell can still unwind.
 * Opening quotes then share free x (1 - buffer) minus what the reduces reserved. Within a group sizes
 * scale pro rata; a quote scaled below the minimum is bumped to the minimum if that is affordable, else
 * dropped (never sent to be rejected). Pure.
 */
function fitQuotesToMargin(quotes, { free, buffer, reduceBuffer, minSize, cellLeverage, reduceLeverage }) {
  const clampBuf = (b, d) => Math.max(0, Math.min(0.9, Number.isFinite(Number(b)) ? Number(b) : d));
  const buf = clampBuf(buffer, 0.2);
  const rbuf = Math.min(buf, clampBuf(reduceBuffer, 0.02));
  const f = Math.max(0, Number(free) || 0);
  const levOf = (q) => (q.reduces ? reduceLeverage : cellLeverage);
  const reqOf = (q, size) => (size * q.price) / levOf(q);
  const out = []; const dropped = [];
  let used = 0;
  const fitGroup = (group, budget) => {
    let left = Math.max(0, budget - used);
    const want = group.reduce((a, q) => a + reqOf(q, q.size), 0);
    const scale = want > 0 ? Math.min(1, left / want) : 0;
    for (const q of group) {
      const affordable = q.price > 0 ? Math.floor(((left * levOf(q)) / q.price) * 1e4) / 1e4 : 0;
      let size = Math.floor(q.size * scale * 1e4) / 1e4;
      if (size < minSize) size = Math.min(q.size, minSize);
      size = Math.min(size, affordable);
      if (size < minSize || !(q.price > 0)) { dropped.push(Object.assign({}, q, { fitted_size: size })); continue; }
      out.push(Object.assign({}, q, { size, scaled: size < q.size }));
      left -= reqOf(q, size); used += reqOf(q, size);
    }
  };
  fitGroup(quotes.filter((q) => q.reduces), f * (1 - rbuf));
  fitGroup(quotes.filter((q) => !q.reduces), f * (1 - buf));
  return { quotes: out, dropped, free: +f.toFixed(8), budget: +(f * (1 - buf)).toFixed(8), reduce_budget: +(f * (1 - rbuf)).toFixed(8), required: +used.toFixed(8), buffer: buf, reduce_buffer: rbuf };
}

/**
 * Fit taker (IOC) orders from planTakerOrders to FREE margin, same rule as the MM guard: the
 * orchestrator pre-checks size x price / order leverage against available margin (and the engine adds
 * the fee when a leg opens). A reduce leg is sized against free x (1 - reduceBuffer); the open leg
 * against free x (1 - buffer) including the fee. IOC orders do not rest, so the two budgets are
 * independent. If the reduce leg had to be cut or dropped, the open leg is dropped too (it would net
 * against the remaining position instead of opening). Legs below the minimum size are dropped. Pure.
 */
function fitTakerOrdersToMargin(orders, { free, buffer, reduceBuffer, minSize, feeRate }) {
  const clampBuf = (b, d) => Math.max(0, Math.min(0.9, Number.isFinite(Number(b)) ? Number(b) : d));
  const buf = clampBuf(buffer, 0.2);
  const rbuf = Math.min(buf, clampBuf(reduceBuffer, 0.02));
  const fee = Math.max(0, Number(feeRate) || 0.0005);
  const f = Math.max(0, Number(free) || 0);
  const out = []; const dropped = [];
  let reduceCut = false; let required = 0;
  for (const o of orders) {
    const isReduce = o.leg === "reduce" || o.leg === "flatten";
    if (!isReduce && reduceCut) { dropped.push(Object.assign({}, o, { why: "reduce leg was cut" })); continue; }
    const budget = f * (1 - (isReduce ? rbuf : buf));
    const perXrp = o.price / o.leverage + (isReduce ? 0 : o.price * fee);
    const affordable = perXrp > 0 ? Math.floor((budget / perXrp) * 1e6) / 1e6 : 0;
    const size = Math.min(o.size, affordable);
    if (size < o.size && isReduce) reduceCut = true;
    if (size < minSize) { dropped.push(Object.assign({}, o, { fitted_size: size, why: "below minimum after margin fit" })); continue; }
    out.push(Object.assign({}, o, { size: +size.toFixed(6), scaled: size < o.size }));
    required = Math.max(required, (size * o.price) / o.leverage);
  }
  return { orders: out, dropped, free: +f.toFixed(8), budget: +(f * (1 - buf)).toFixed(8), reduce_budget: +(f * (1 - rbuf)).toFixed(8), required: +required.toFixed(8), buffer: buf, reduce_buffer: rbuf };
}

/** Max |net inventory| notional for an MM cell: equity x policy.caps.mm_inventory_cap_equity[leverage] (null = no cap configured). Pure. */
function mmInventoryCap(cell, equity, policy) {
  const m = policy.caps && policy.caps.mm_inventory_cap_equity;
  const frac = m ? Number(m[String(cell.leverage)]) : NaN;
  if (!(frac > 0)) return null;
  return Math.max(0, Number(equity) || 0) * frac;
}

/**
 * MM dislocation / volatility gate (pure). Inputs: this tick's mark and index, recent index and mark histories
 * (oldest first, EXCLUDING this tick), the previous gate (hysteresis) and policy.caps. Output:
 *   paused  - MM must cancel quotes and not quote (dislocation > pause level; stays paused until back under the
 *             resume level; or the index moved >= vol level over the lookback while the mark did not follow)
 *   widen   - spread multiplier (1 = normal; caps.mm_widen_multiplier while 1% < dislocation <= 2% or index moving >= half the vol level)
 *   mark    - mark to use for the supervisor's own decisions: the index while dislocated (the engine's mark is a
 *             stale/crossed book mid then), else the engine mark
 */
function mmGate({ mark, index, indexHist, markHist, prev, caps }) {
  const c = caps || {};
  const resumeMax = c.mm_resume_max_dislocation === undefined ? 0.01 : c.mm_resume_max_dislocation;
  const pauseAt = c.mm_pause_dislocation === undefined ? 0.02 : c.mm_pause_dislocation;
  const widenMult = c.mm_widen_multiplier === undefined ? 2 : c.mm_widen_multiplier;
  const look = c.mm_vol_lookback_ticks === undefined ? 5 : c.mm_vol_lookback_ticks;
  const volMove = c.mm_vol_index_move === undefined ? 0.03 : c.mm_vol_index_move;
  const follow = c.mm_vol_mark_follow === undefined ? 0.5 : c.mm_vol_mark_follow;
  const out = { paused: false, widen: 1, reason: null, dislocation: null, index_move: null, mark_move: null, mark };
  if (!(index > 0) || !(mark > 0)) return out; // no reference pair: nothing to compare
  const dis = Math.abs(mark - index) / index;
  out.dislocation = +dis.toFixed(5);
  const ih = (indexHist || []).slice(-look); const mh = (markHist || []).slice(-look);
  let idxMove = 0; let mkMove = 0;
  if (ih.length >= look && ih[0] > 0) idxMove = (index - ih[0]) / ih[0];
  if (mh.length >= look && mh[0] > 0) mkMove = (mark - mh[0]) / mh[0];
  out.index_move = +idxMove.toFixed(5); out.mark_move = +mkMove.toFixed(5);
  const wasPaused = !!(prev && prev.paused);
  if (dis > pauseAt || (wasPaused && dis > resumeMax)) { out.paused = true; out.reason = `|mark-index| ${(dis * 100).toFixed(2)}% > ${((wasPaused && dis <= pauseAt ? resumeMax : pauseAt) * 100).toFixed(2)}%`; }
  const notFollowing = Math.abs(idxMove) >= volMove && Math.abs(mkMove) < follow * Math.abs(idxMove);
  if (notFollowing) { out.paused = true; out.reason = `${out.reason ? `${out.reason}; ` : ""}index moved ${(idxMove * 100).toFixed(2)}% in ${look} ticks, mark ${(mkMove * 100).toFixed(2)}%`; }
  if (!out.paused && (dis > resumeMax || Math.abs(idxMove) >= volMove / 2)) out.widen = widenMult;
  if (dis > resumeMax) out.mark = index; // stale / crossed book mid: use the index for our own decisions
  return out;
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

module.exports = { loadPolicy, validatePolicy, budgetFor, clampTarget, planTakerOrders, planFlatten, fitQuotesToMargin, fitTakerOrdersToMargin, mmInventoryCap, mmGate, drawdown, netSize, ctDay };
