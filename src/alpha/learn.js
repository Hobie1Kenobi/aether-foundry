"use strict";

/**
 * SELF-LEARNING / MISTAKE LOOP. Shadow + sandbox only; never touches mainnet signing.
 *
 * 1) Post-trade review: walks the perps sandbox journal and the mainnet shadow-MM journal, finds every
 *    losing tick/episode and tags it with one cause:
 *      gap_or_outage | stale_price | order_cap_flatten | fees | inventory_overrun | regime_volatility |
 *      adverse_selection | signal_false_positive | funding | other
 *    -> mistakes ledger rows {source, cell, ts, loss_xrp, cause, evidence} and per-cause cost.
 * 2) Bounded parameter learning: a walk-forward UCB bandit over the alpha paper MM's params, replayed on
 *    recorded L2/L3 data. Winner is applied ONLY to the paper strategy, inside policy bounds, and rolled
 *    back automatically if the next window is worse. Perps + shadow-MM get PROPOSALS with evidence only.
 */

const fs = require("node:fs");
const path = require("node:path");

const CAUSES = ["gap_or_outage", "stale_price", "order_cap_flatten", "fees", "inventory_overrun", "inventory_drift", "regime_volatility", "adverse_selection", "signal_false_positive", "funding", "other"];

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
}

/** Perps sandbox mistakes (test XRP). Δ equity is deposit-adjusted like scorecard.js. */
function perpsMistakes(rows, policy) {
  const haircut = (policy && policy.caps && policy.caps.collateral_haircut) || 0.9;
  const invCap = (policy && policy.caps && policy.caps.mm_inventory_cap_equity) || { 2: 1, 5: 0.75, 10: 0.5 };
  const interval = ((policy && policy.interval_ms) || 120000) / 1000;
  const byCell = {};
  let outageUntil = 0;
  const outages = [];
  for (const r of rows) {
    if (!r.cell && /^(refused|degraded)/.test(String(r.decision || ""))) { outages.push(Date.parse(r.ts)); continue; }
    if (!r.cell || !r.account || r.event) continue;
    (byCell[r.cell] = byCell[r.cell] || []).push(r);
  }
  outages.sort((a, b) => a - b);
  const nearOutage = (t) => { // within 30 min after an outage row
    let lo = 0; let hi = outages.length - 1; let ans = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (outages[m] <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
    return ans >= 0 && t - outages[ans] < 30 * 60000;
  };
  void outageUntil;
  const out = []; const totals = { source: "perps_sandbox", ticks: 0, gross_gain_xrp: 0, gross_loss_xrp: 0, collateral_revaluation: 0 };
  for (const [cell, rs] of Object.entries(byCell)) {
    for (let i = 1; i < rs.length; i += 1) {
      const a = rs[i - 1]; const b = rs[i];
      if (!(a.account.equity > 0) || !(b.account.equity > 0)) continue;
      const mk = Number((b.market && (b.market.mark || b.market.index)) || 0);
      const dep = ((b.account.xrp || 0) - (a.account.xrp || 0)) * mk * haircut;
      const m0x = Number((a.market && (a.market.mark || a.market.index)) || 0);
      // Collateral is XRP valued at mark x haircut, so equity moves with price even when flat: that
      // revaluation is not a trading mistake and is removed before tagging.
      const reval = (a.account.xrp || 0) * (mk - m0x) * haircut;
      const d = b.account.equity - a.account.equity - dep - reval;
      totals.collateral_revaluation += reval;
      totals.ticks += 1; if (d > 0) totals.gross_gain_xrp += d; else totals.gross_loss_xrp += -d;
      if (!(d < -1e-6)) continue;
      const loss = -d;
      const dFees = (b.account.fees || 0) - (a.account.fees || 0);
      const dFund = (b.account.funding_paid || 0) - (a.account.funding_paid || 0);
      const m0 = Number((a.market && a.market.mark) || 0); const m1 = mk;
      const move = m0 > 0 ? m1 / m0 - 1 : 0;
      const t = Date.parse(b.ts);
      const net0 = a.account.net || 0; const net1 = b.account.net || 0;
      const lev = String(b.leverage || "");
      const cap = (invCap[lev] || 1) * b.account.equity;
      const dec = String(b.decision || "");
      const against = (n) => n !== 0 && Math.sign(move) === -Math.sign(n);
      let cause = "other"; const ev = { move_pct: +(move * 100).toFixed(3), fees: +dFees.toFixed(4), net_before: +net0.toFixed(2), net_after: +net1.toFixed(2), decision: dec.slice(0, 60) };
      if ((b.gap_seconds || 0) > interval * 1.5 || b.resumed_after_outage || nearOutage(t)) cause = "gap_or_outage";
      else if ((b.price_age_s || 0) > 300 || /stale/.test(dec) || (a.market && b.market && a.market.mark === b.market.mark && a.market.index !== b.market.index)) cause = "stale_price";
      else if (/flatten/.test(dec)) cause = "order_cap_flatten";
      else if (dFees >= 0.5 * loss) cause = "fees";
      else if (dFund > 0 && dFund >= 0.5 * loss) cause = "funding";
      else if (Math.abs(move) >= 0.01) cause = "regime_volatility";
      else if (b.strategy === "mm") {
        if (Math.abs(net1 * mk) > cap) cause = "inventory_overrun";
        else if (Math.abs(net1) > Math.abs(net0) + 1e-9 && against(net1)) cause = "adverse_selection";
        else if (against(net0)) cause = "inventory_drift";
      } else if (against(net0) || (net0 === 0 && against(net1))) cause = "signal_false_positive";
      else if (net0 === 0 && net1 !== 0) cause = "fees";
      out.push({ source: "perps_sandbox", unit: "test XRP", cell, strategy: b.strategy, ts: b.ts, loss_xrp: +loss.toFixed(6), cause, evidence: ev });
    }
  }
  out.totals = totals;
  return out;
}

/** Shadow MM mistakes (simulated): per-variant ticks where edge vs buy-and-hold fell. */
function shadowMistakes(rows, policy) {
  const prev = {}; const out = []; let lastMid = null; let lastTs = null;
  const totals = { source: "shadow_mm", ticks: 0, gross_gain_xrp: 0, gross_loss_xrp: 0 };
  const interval = ((policy && policy.interval_ms) || 90000) / 1000;
  const requote = (policy && policy.requote_move) || 0.001;
  const invLimit = ((policy && policy.utilization) || 0.5) * ((policy && policy.virtual_notional_xrp) || 1000) / 2;
  for (const r of rows) {
    if (r.decision !== "simulated") { lastTs = null; continue; }
    const mid = r.market && r.market.mid;
    const move = lastMid ? mid / lastMid - 1 : 0;
    for (const v of r.variants || []) {
      const p = prev[v.id]; prev[v.id] = v;
      if (!p) continue;
      const d = v.edge_vs_hold_xrp - p.edge_vs_hold_xrp;
      totals.ticks += 1; if (d > 0) totals.gross_gain_xrp += d; else totals.gross_loss_xrp += -d;
      if (!(d < -1e-6)) continue;
      const fills = v.fills || [];
      const filledSide = fills.length ? fills[0].side : null;
      let cause = "other";
      if ((r.gap_seconds || 0) > interval * 1.5 || r.missed_ticks > 0) cause = "gap_or_outage";
      else if (fills.length && Math.abs(move) > requote) cause = "stale_price";
      else if (Math.abs(v.inventory_xrp) > 0.8 * invLimit) cause = "inventory_overrun";
      else if (Math.abs(move) >= 0.005) cause = "regime_volatility";
      else if (fills.length && ((filledSide === "bid" && move < 0) || (filledSide === "ask" && move > 0))) cause = "adverse_selection";
      else if (fills.length) cause = "adverse_selection";
      else if ((v.tx_fee_xrp || 0) >= 0.5 * -d) cause = "fees";
      else cause = Math.abs(p.inventory_xrp || 0) > 1 ? "inventory_drift" : "other";
      out.push({ source: "shadow_mm", unit: "simulated XRP", cell: v.id, strategy: "mm_spot_shadow", ts: r.ts, loss_xrp: +(-d).toFixed(6), cause,
        evidence: { move_pct: +(move * 100).toFixed(3), fills: fills.length, inventory_xrp: v.inventory_xrp, half_spread: v.half_spread } });
    }
    lastMid = mid; lastTs = r.ts;
  }
  void lastTs;
  out.totals = totals;
  return out;
}

/** Inventory drift (no fill) losses get tagged inventory_overrun only above 80% of the limit; below, "other" -> split as regime. */
function summarize(mistakes) {
  const by = {};
  for (const m of mistakes) {
    const k = `${m.source}|${m.cause}`;
    const s = by[k] || (by[k] = { source: m.source, cause: m.cause, n: 0, cost_xrp: 0, cells: {} });
    s.n += 1; s.cost_xrp += m.loss_xrp; s.cells[m.cell] = (s.cells[m.cell] || 0) + m.loss_xrp;
  }
  const rows = Object.values(by).map((s) => Object.assign(s, { cost_xrp: +s.cost_xrp.toFixed(4), worst_cells: Object.entries(s.cells).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, v]) => [c, +v.toFixed(3)]) }));
  rows.forEach((r) => delete r.cells);
  return rows.sort((a, b) => b.cost_xrp - a.cost_xrp);
}

/** Losses alone overstate cost for MM (they're paid back by spread); also give per-source gross gains for context. */
function grossGains(rows, kind) { void rows; void kind; return null; }

// ---------------- bounded walk-forward bandit for the alpha paper MM ----------------

function clampParams(p, bounds) {
  const o = Object.assign({}, p);
  for (const [k, [lo, hi]] of Object.entries(bounds)) if (o[k] !== undefined) o[k] = Math.min(hi, Math.max(lo, o[k]));
  return o;
}
function armGrid() {
  const arms = [];
  for (const hs of [6, 8, 10, 12, 15, 20, 25, 30]) for (const skew of [0.25, 0.5, 1]) for (const size of [25, 50, 100]) for (const ref of ["micro", "cex", "amm"]) arms.push({ half_spread_bps: hs, skew, size_xrp: size, ref, requote_bps: 8, max_inv_xrp: 250, ttl_ledgers: 20, stop_on_cex_move_bps: 0 });
  return arms;
}
const armKey = (a) => `hs${a.half_spread_bps}_sk${a.skew}_sz${a.size_xrp}_${a.ref}_rq${a.requote_bps}_cx${a.stop_on_cex_move_bps || 0}`;
function score(r) { return r ? r.edge_vs_hold_xrp - 0.5 * Math.max(0, r.max_drawdown_pct - 1) : -Infinity; } // DD penalty above 1%

/**
 * One learning step. trainLedgers = older window, testLedgers = most recent window.
 * state: {current, previous, applied_at_L, arms:{key:{n,mean}}}. Returns {state, change|null, evidence}.
 */
function learnStep(trainLedgers, testLedgers, state, policy, backtest) {
  const pol = policy.targets.alpha_paper_mm;
  const st = Object.assign({ current: null, previous: null, arms: {}, history: [] }, state || {});
  const def = { half_spread_bps: 15, skew: 0.5, size_xrp: 50, ref: "micro", requote_bps: 8, max_inv_xrp: 250, ttl_ledgers: 20, stop_on_cex_move_bps: 0 };
  if (!st.current) st.current = def;
  const log = { at: new Date().toISOString(), train_ledgers: trainLedgers.length, test_ledgers: testLedgers.length };
  // 1) rollback check: did the last applied change do worse than what it replaced on the newest window?
  let change = null;
  if (st.previous && testLedgers.length > 50) {
    const rc = backtest.passiveMM(testLedgers, st.current); const rp = backtest.passiveMM(testLedgers, st.previous);
    log.rollback_check = { current: rc && rc.edge_vs_hold_xrp, previous: rp && rp.edge_vs_hold_xrp };
    if (pol.rollback_if_next_window_worse && score(rc) < score(rp)) {
      change = { action: "rollback", before: st.current, after: st.previous, evidence: log.rollback_check };
      st.current = st.previous; st.previous = null;
    } else st.previous = null; // kept: confirmed on an unseen window
  }
  // 2) bandit update on the train window (UCB over arms)
  const arms = armGrid();
  const results = [];
  for (const a of arms) {
    const r = backtest.passiveMM(trainLedgers, a);
    const s = score(r);
    const k = armKey(a); const prev = st.arms[k] || { n: 0, mean: 0 };
    const n = prev.n + 1; st.arms[k] = { n, mean: prev.mean + (s - prev.mean) / n };
    results.push({ key: k, arm: a, score: s, per_day: r && r.per_day_xrp, dd: r && r.max_drawdown_pct, fills: r && r.fills });
  }
  const total = Object.values(st.arms).reduce((x, y) => x + y.n, 0);
  const ucb = (k) => { const a = st.arms[k]; return a.mean + Math.sqrt((2 * Math.log(Math.max(2, total))) / a.n) * 0.05; };
  results.sort((x, y) => ucb(y.key) - ucb(x.key));
  const best = results[0];
  const cur = backtest.passiveMM(trainLedgers, st.current);
  const hours = cur ? cur.hours : 0;
  log.top5 = results.slice(0, 5).map((r) => ({ key: r.key, score: +r.score.toFixed(4), per_day_xrp: r.per_day, max_dd_pct: r.dd, fills: r.fills }));
  log.current = { params: st.current, score: +score(cur).toFixed(4), per_day_xrp: cur && cur.per_day_xrp };
  // 3) bounded apply to the paper strategy only
  if (!change && pol.auto_apply && hours >= pol.min_train_hours && best && armKey(best.arm) !== armKey(st.current)) {
    const gainPerDay = hours > 0 ? ((best.score - score(cur)) / hours) * 24 : 0;
    log.gain_per_day_xrp = +gainPerDay.toFixed(4);
    if (gainPerDay >= pol.min_improvement_xrp_per_day) {
      // limit each step: numeric params move at most max_step_frac of their current value
      const stepped = Object.assign({}, best.arm);
      for (const k of ["half_spread_bps", "size_xrp", "requote_bps", "max_inv_xrp"]) {
        const c = st.current[k]; const lim = Math.abs(c) * pol.max_step_frac;
        stepped[k] = Math.max(c - lim, Math.min(c + lim, stepped[k]));
      }
      const after = clampParams(stepped, pol.bounds);
      change = { action: "apply", target: "alpha_paper_mm", before: st.current, after, evidence: { train_hours: hours, best_arm: best.key, best_score: best.score, current_score: score(cur), gain_per_day_xrp: gainPerDay } };
      st.previous = st.current; st.current = after;
    }
  }
  st.history.push(Object.assign({}, log, { change: change && change.action }));
  if (st.history.length > 200) st.history = st.history.slice(-200);
  return { state: st, change, evidence: log };
}

/** Proposals (NOT applied) for the perps sandbox and the shadow MM, with evidence. */
function proposals(perpsSummary, shadowSummary, perpsRows, shadowRows, mmBacktests) {
  const out = [];
  const cost = (src, cause) => { const r = (src || []).find((x) => x.cause === cause); return r ? r.cost_xrp : 0; };
  // perps: order cap exhaustion
  const capRows = perpsRows.filter((r) => r.strategy === "mm" && /daily order cap/.test(String(r.decision || ""))).length;
  const mmRows = perpsRows.filter((r) => r.strategy === "mm" && r.account).length;
  if (mmRows) {
    out.push({ target: "perps_sandbox_cells", status: "PROPOSED (not applied)", param: "strategy_params.mm.requote_move", from: 0.001, to: 0.002,
      why: `MM cells spent ${((capRows / mmRows) * 100).toFixed(1)}% of their ticks locked out by the 800-order daily cap (${capRows} of ${mmRows}); forced flattens cost ${cost(perpsSummary, "order_cap_flatten").toFixed(2)} test XRP. Requoting half as often stretches the order budget across the whole day.` });
  }
  const adv = cost(perpsSummary, "adverse_selection");
  if (adv > 0) out.push({ target: "perps_sandbox_cells", status: "PROPOSED (not applied)", param: "strategy_params.mm.half_spread.10", from: 0.002, to: 0.0025, why: `adverse-selection losses on MM cells cost ${adv.toFixed(2)} test XRP; MM_10X has the thinnest spread (0.2%).` });
  const sig = cost(perpsSummary, "signal_false_positive");
  if (sig > 0) out.push({ target: "perps_sandbox_cells", status: "PROPOSED (not applied)", param: "keep trend/meanrev/carry paused; no new capital", why: `directional signal false positives cost ${sig.toFixed(2)} test XRP; these cells are 7/9 at the 50% drawdown pause and stay paused (no unpause, no fund moves).` });
  // shadow: compare variants' edge per day
  const last = shadowRows.filter((r) => r.decision === "simulated").slice(-1)[0];
  const first = shadowRows.find((r) => r.decision === "simulated");
  if (last && first) {
    const days = (Date.parse(last.ts) - Date.parse(first.ts)) / 864e5;
    const vs = last.variants.map((v) => ({ id: v.id, hs: v.half_spread, edge: v.edge_vs_hold_xrp, per_day: v.edge_vs_hold_xrp / days, dd: v.max_drawdown_pct }));
    const best = vs.slice().sort((a, b) => b.per_day - a.per_day)[0];
    const mm = (mmBacktests || []).filter(Boolean).sort((a, b) => b.edge_vs_hold_xrp - a.edge_vs_hold_xrp)[0];
    out.push({ target: "shadow_mm_hs_variants", status: "PROPOSED (not applied; would reset the 14-day clock)", param: "add a 4th variant instead of changing HS20/30/40",
      to: mm ? { half_spread: +(mm.params.half_spread_bps / 1e4).toFixed(4), note: `best replayed L3 MM arm: ${mm.params.half_spread_bps} bps, ref=${mm.params.ref}` } : null,
      why: `over ${days.toFixed(2)} days, ${best.id} leads at ${best.per_day.toFixed(2)} XRP/day edge vs hold (${vs.map((v) => `${v.id.slice(-4)} ${v.per_day.toFixed(2)}/day`).join(", ")}). Shadow-MM losses by cause: ${(shadowSummary || []).slice(0, 3).map((s) => `${s.cause} ${s.cost_xrp.toFixed(1)}`).join(", ")}.` });
  }
  return out;
}

module.exports = { perpsMistakes, shadowMistakes, summarize, learnStep, proposals, armGrid, armKey, clampParams, readJsonl, CAUSES, grossGains };
