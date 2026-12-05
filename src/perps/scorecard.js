"use strict";

/**
 * Window scorecard for the PERPS PRACTICE SANDBOX (stand-in margin engine, XRPL Testnet, test XRP).
 *
 *   npm run perps:scorecard -- --from 2026-11-29T19:00-06:00 [--to now] [--out DIR] [--json]
 *              [--realloc-cap 10] [--realloc-per-cell 5] [--realloc-k 3] [--donor-floor 25]
 *
 * Reads the supervisor journal (+ the stand-in engine fill events, which also see maker fills on
 * resting quotes) and prints markdown (or JSON) per cell: start/end equity, profit after fees
 * (equity change net of collateral deposits/withdrawals), realized, unrealized, fees, funding, fills,
 * orders, rejected orders, max drawdown; ranks; per-strategy totals; tick-gap stats; and a CAPPED
 * PROPOSED reallocation. It never moves funds. Every output carries LABEL.
 */

const fs = require("node:fs");
const path = require("node:path");
const { readJsonl } = require("./scorer");

const LABEL = "sandbox, test XRP, house practice, not revenue";
const GAP_REPORT_S = 360;

const r4 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? null : +x.toFixed(4));
const ct = (ms) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(ms));

function parseWhen(s, nowMs) {
  if (!s || s === "now") return nowMs;
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new Error(`bad time: ${s}`);
  return t;
}

/** Max drawdown of an equity series: relative to the running peak and in absolute XRP. */
function drawdowns(series) {
  let peak = -Infinity; let rel = 0; let abs = 0;
  for (const v of series) { if (v > peak) peak = v; if (peak > 0) { rel = Math.max(rel, 1 - v / peak); abs = Math.max(abs, peak - v); } }
  return { rel, abs };
}

/**
 * Tick gaps AND coverage over the WHOLE requested window. Coverage = healthy cell ticks x interval / window
 * length (capped at 1), so leading/trailing gaps and refused/degraded ticks (an outage writes rows with no cell)
 * count against it. The older number measured only first-tick..last-tick, which reported 98% for a window
 * that was ~86% outage (Dec 2 7:00 PM - Dec 3 7:31 AM: 51 ticks of ~375). `coverage_span` keeps that old measure.
 */
function gapStats(tickTimes, fromMs, toMs, intervalMs, refusedTimes) {
  const ts = [...new Set(tickTimes)].sort((a, b) => a - b);
  const gaps = [];
  for (let i = 1; i < ts.length; i += 1) gaps.push({ at: ts[i - 1], s: (ts[i] - ts[i - 1]) / 1000 });
  const sorted = gaps.map((g) => g.s).sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
  const big = gaps.filter((g) => g.s > GAP_REPORT_S);
  const longest = gaps.reduce((m, g) => (!m || g.s > m.s ? g : m), null);
  const missedS = gaps.reduce((a, g) => a + Math.max(0, g.s - (intervalMs / 1000) * 1.5), 0);
  const span = ts.length > 1 ? (ts[ts.length - 1] - ts[0]) / 1000 : 0;
  const windowS = Math.max(0, (toMs - fromMs) / 1000);
  const healthyS = Math.min(windowS, ts.length * (intervalMs / 1000));
  const refused = refusedTimes ? [...new Set(refusedTimes)].length : 0;
  const lead = ts.length ? Math.max(0, (ts[0] - fromMs) / 1000) : windowS;
  const trail = ts.length ? Math.max(0, (toMs - ts[ts.length - 1]) / 1000) : 0;
  return {
    window_h: r4(windowS / 3600), refused_ticks: refused,
    leading_gap_h: r4(lead / 3600), trailing_gap_h: r4(trail / 3600),
    coverage_span: span > 0 ? r4(1 - missedS / span) : null,
    ticks: ts.length, interval_s: intervalMs / 1000, median_gap_s: r4(median),
    gaps_over_6min: big.length,
    longest_gap: longest ? { seconds: r4(longest.s), from_ct: ct(longest.at), to_ct: ct(longest.at + longest.s * 1000) } : null,
    time_without_ticks_h: r4((windowS - healthyS) / 3600), span_h: r4(span / 3600),
    coverage: windowS > 0 ? r4(healthyS / windowS) : null,
    expected_ticks: Math.floor((toMs - fromMs) / intervalMs),
  };
}

/**
 * Capped PROPOSAL only: move test XRP collateral from the worst losers to the best earners.
 * Donors keep at least donorFloor XRP; recipients stay at or under the per-cell deposit cap.
 */
function proposeReallocation(cells, opts) {
  const o = Object.assign({ cap: 10, perCell: 5, k: 3, donorFloor: 25, depositCap: 50 }, opts || {});
  const scored = cells.filter((c) => c.samples && c.profit_after_fees !== null);
  const winners = scored.filter((c) => c.profit_after_fees > 0).sort((a, b) => b.profit_after_fees - a.profit_after_fees).slice(0, o.k);
  const losers = scored.filter((c) => c.profit_after_fees < 0).sort((a, b) => a.profit_after_fees - b.profit_after_fees).slice(0, o.k);
  const give = losers.map((c) => ({ cell: c.cell, avail: Math.max(0, Math.min(o.perCell, (c.collateral_end || 0) - o.donorFloor)) }));
  const take = winners.map((c) => ({ cell: c.cell, room: Math.max(0, Math.min(o.perCell, o.depositCap - (c.collateral_end || 0))) }));
  const moves = []; let left = o.cap; let gi = 0; let ti = 0;
  while (left > 0 && gi < give.length && ti < take.length) {
    const amt = Math.floor(Math.min(left, give[gi].avail, take[ti].room) * 100) / 100;
    if (amt > 0) { moves.push({ from: give[gi].cell, to: take[ti].cell, xrp: amt }); left -= amt; give[gi].avail -= amt; take[ti].room -= amt; }
    if (give[gi].avail <= 0.009) gi += 1;
    if (take[ti] && take[ti].room <= 0.009) ti += 1;
    if (amt <= 0 && gi < give.length && ti < take.length) { gi += 1; }
  }
  return {
    status: "PROPOSED ONLY - no funds moved; needs owner approval",
    rules: { total_cap_xrp: o.cap, per_cell_cap_xrp: o.perCell, k: o.k, donor_floor_xrp: o.donorFloor, recipient_deposit_cap_xrp: o.depositCap },
    moves, total_xrp: r4(moves.reduce((a, m) => a + m.xrp, 0)), label: LABEL,
  };
}

/** Build the scorecard for [fromMs, toMs]. Pure given its inputs. */
function buildScorecard(policy, journalRows, engineEvents, fromMs, toMs, opts) {
  const options = opts || {};
  const cells = {};
  for (const cell of policy.cells) cells[cell.id] = { cell: cell.id, strategy: cell.strategy, leverage: cell.leverage, address: null, rows: [], orders: 0, rejected: 0, journal_fills: 0, unfunded_rows: 0 };
  const tickTimes = [];
  const refusedTimes = [];
  const injections = [];
  const transfers = [];
  const haircut = Number((policy.caps && policy.caps.collateral_haircut) || 0.9);
  for (const row of journalRows) {
    const t = Date.parse(row.ts);
    if (!(t >= fromMs && t <= toMs)) continue;
    if (row.event === "capital_injection") { if (cells[row.cell]) injections.push(row); continue; }
    if (row.event === "transfer") { if (cells[row.from_cell] || cells[row.to_cell]) transfers.push(row); continue; } // cell-to-cell: not profit, not a tick
    if (row.cell) tickTimes.push(t);
    else if (/^(refused|degraded)/.test(String(row.decision || ""))) refusedTimes.push(t);
    const c = row.cell && cells[row.cell];
    if (!c || !row.account) continue;
    c.address = row.address || c.address;
    if (!(row.account.equity > 0)) { c.unfunded_rows += 1; continue; }
    c.rows.push(row);
    for (const o of row.orders || []) {
      if (o.status === "skipped") continue;
      c.orders += 1;
      if (o.status === "rejected") c.rejected += 1;
      c.journal_fills += (o.trades || []).length;
    }
  }
  const byAddr = {};
  for (const c of Object.values(cells)) if (c.address) byAddr[c.address] = c;
  const engineFills = {}; const liq = {};
  for (const ev of engineEvents) {
    const t = Number(ev.ts) * 1000;
    if (!(t >= fromMs && t <= toMs) || !byAddr[ev.user_id]) continue;
    if (ev.event === "fill") engineFills[ev.user_id] = (engineFills[ev.user_id] || 0) + 1;
    if (ev.event === "liquidation") liq[ev.user_id] = (liq[ev.user_id] || 0) + 1;
  }
  const out = [];
  for (const c of Object.values(cells)) {
    if (!c.rows.length) { out.push({ cell: c.cell, strategy: c.strategy, leverage: c.leverage, samples: 0, unfunded_rows: c.unfunded_rows }); continue; }
    const a0 = c.rows[0].account; const a1 = c.rows[c.rows.length - 1].account;
    // Collateral deposits (capital injections) raise equity by xrp x mark x haircut (stand-in engine
    // valuation). Value each collateral change at the mark of the row where it first appears, so a
    // deposit is never counted as profit, and measure drawdown on deposit-adjusted equity.
    let depositValue = 0; const adjusted = [];
    for (let i = 0; i < c.rows.length; i += 1) {
      if (i > 0) {
        const dx = (c.rows[i].account.xrp || 0) - (c.rows[i - 1].account.xrp || 0);
        const mk = Number((c.rows[i].market && (c.rows[i].market.mark || c.rows[i].market.index)) || 0);
        if (dx) depositValue += dx * mk * haircut;
      }
      adjusted.push(c.rows[i].account.equity - depositValue);
    }
    const dd = drawdowns(adjusted);
    const deposits = (a1.xrp || 0) - (a0.xrp || 0);
    const change = a1.equity - a0.equity;
    out.push({
      cell: c.cell, strategy: c.strategy, leverage: c.leverage, samples: c.rows.length,
      first_ct: ct(Date.parse(c.rows[0].ts)), last_ct: ct(Date.parse(c.rows[c.rows.length - 1].ts)),
      equity_start: r4(a0.equity), equity_end: r4(a1.equity), equity_change: r4(change),
      net_deposits: r4(deposits), deposit_equity_value: r4(depositValue), profit_after_fees: r4(change - depositValue),
      realized: r4(a1.realized - a0.realized), unrealized_end: r4(a1.upnl), unrealized_change: r4(a1.upnl - a0.upnl),
      fees: r4(a1.fees - a0.fees), funding_received: r4(-((a1.funding_paid || 0) - (a0.funding_paid || 0))),
      fills: engineFills[c.address] !== undefined ? engineFills[c.address] : c.journal_fills,
      fills_source: engineFills[c.address] !== undefined ? "engine (maker + taker)" : "journal (taker only)",
      journal_fills: c.journal_fills, orders: c.orders, rejected_orders: c.rejected,
      max_drawdown: r4(dd.rel), max_drawdown_xrp: r4(dd.abs), liquidations: liq[c.address] || 0,
      collateral_end: r4(a1.xrp), unfunded_rows: c.unfunded_rows,
    });
  }
  const scored = out.filter((c) => c.samples);
  const byProfit = scored.slice().sort((a, b) => b.profit_after_fees - a.profit_after_fees);
  const byDd = scored.slice().sort((a, b) => b.max_drawdown - a.max_drawdown);
  byProfit.forEach((c, i) => { c.rank_profit = i + 1; });
  byDd.forEach((c, i) => { c.rank_worst_drawdown = i + 1; });
  const strategies = {};
  for (const c of scored) {
    const s = strategies[c.strategy] || (strategies[c.strategy] = { strategy: c.strategy, cells: 0, profit_after_fees: 0, realized: 0, fees: 0, funding_received: 0, fills: 0, rejected_orders: 0 });
    s.cells += 1;
    for (const k of ["profit_after_fees", "realized", "fees", "funding_received", "fills", "rejected_orders"]) s[k] += c[k] || 0;
  }
  for (const s of Object.values(strategies)) for (const k of ["profit_after_fees", "realized", "fees", "funding_received"]) s[k] = r4(s[k]);
  const interval = Number(policy.interval_ms) || 120000;
  return {
    label: LABEL,
    collateral_haircut: haircut,
    window: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), from_ct: ct(fromMs), to_ct: ct(toMs) },
    generated_at: new Date(options.nowMs || Date.now()).toISOString(),
    totals: { profit_after_fees: r4(scored.reduce((a, c) => a + c.profit_after_fees, 0)), cells_scored: scored.length },
    cells: out,
    ranking: { by_profit_after_fees: byProfit.map((c) => c.cell), by_worst_drawdown: byDd.map((c) => c.cell) },
    strategies: Object.values(strategies).sort((a, b) => b.profit_after_fees - a.profit_after_fees),
    gaps: gapStats(tickTimes, fromMs, toMs, interval, refusedTimes),
    transfers: transfers.map((r) => ({ ts: r.ts, key: r.key, from: r.from_cell, to: r.to_cell, xrp: r.xrp, collateral_value: r.collateral_value, mark: r.mark, note: r.note || "cell-to-cell transfer, not profit" })),
    capital_injections: injections.map((r) => ({ ts: r.ts, cell: r.cell, xrp: r.xrp, tx: r.tx_hash, note: r.note || "capital injection, not profit" })),
    proposed_reallocation: proposeReallocation(out, Object.assign({ depositCap: policy.caps && policy.caps.max_deposit_xrp_per_cell }, options.realloc || {})),
  };
}

function toMarkdown(card) {
  const haircutNote = `${card.collateral_haircut || 0.9}`;
  const f = (x, d = 2) => (x === null || x === undefined ? "—" : (x > 0 ? "+" : "") + x.toFixed(d));
  const n = (x, d = 2) => (x === null || x === undefined ? "—" : x.toFixed(d));
  const L = [`# Perps practice scorecard — ${card.window.from_ct} to ${card.window.to_ct} CT`, "", `> **${card.label}.** Stand-in margin engine; the 12 cells mostly trade with each other.`, "",
    `Total profit after fees, all scored cells: **${f(card.totals.profit_after_fees)} test XRP** (${card.totals.cells_scored} cells).`, "",
    "## Cells (ranked by profit after fees)", "",
    "| # | cell | start eq | end eq | profit after fees | realized | unrealized (end) | fees | funding rcvd | fills | rejected | max DD | DD rank |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|"];
  const scored = card.cells.filter((c) => c.samples).sort((a, b) => a.rank_profit - b.rank_profit);
  for (const c of scored) {
    L.push(`| ${c.rank_profit} | ${c.cell} | ${n(c.equity_start)} | ${n(c.equity_end)} | ${f(c.profit_after_fees)}${c.net_deposits ? ` (excl. ${f(c.net_deposits)} XRP deposited)` : ""} | ${f(c.realized)} | ${f(c.unrealized_end)} | ${n(c.fees)} | ${f(c.funding_received, 3)} | ${c.fills} | ${c.rejected_orders} | ${(c.max_drawdown * 100).toFixed(1)}% (${n(c.max_drawdown_xrp)}) | ${c.rank_worst_drawdown} |`);
  }
  for (const c of card.cells.filter((x) => !x.samples)) L.push(`| — | ${c.cell} | no funded rows in window | | | | | | | | | | |`);
  L.push("", "Profit after fees = equity change minus the equity value of collateral deposits (deposit XRP x mark x haircut " + haircutNote + "); capital injections are never profit. Equity is already net of fees and funding; drawdown uses deposit-adjusted equity. Fills come from the stand-in engine's fill events (maker and taker).", "",
    "## Strategy totals (sum of 2x/5x/10x)", "", "| strategy | profit after fees | realized | fees | funding rcvd | fills | rejected |", "|---|---|---|---|---|---|---|");
  for (const s of card.strategies) L.push(`| ${s.strategy} | ${f(s.profit_after_fees)} | ${f(s.realized)} | ${n(s.fees)} | ${f(s.funding_received, 3)} | ${s.fills} | ${s.rejected_orders} |`);
  const g = card.gaps;
  L.push("", "## Tick gaps", "", `- Ticks: ${g.ticks} (≈${g.expected_ticks} expected at ${g.interval_s}s); median gap ${g.median_gap_s}s`,
    `- Gaps over 6 min: ${g.gaps_over_6min}; longest ${g.longest_gap ? `${Math.round(g.longest_gap.seconds / 60 * 10) / 10} min (${g.longest_gap.from_ct} to ${g.longest_gap.to_ct} CT)` : "—"}`,
    `- Time without ticks: ${g.time_without_ticks_h} h of the ${g.window_h} h window (tick coverage ${g.coverage === null ? "—" : `${(g.coverage * 100).toFixed(1)}%`}; first tick ${g.leading_gap_h} h after window start, last tick ${g.trailing_gap_h} h before its end; ${g.refused_ticks} refused/degraded ticks; in-span coverage ${g.coverage_span === null ? "—" : `${(g.coverage_span * 100).toFixed(1)}%`})`);
  if (card.capital_injections && card.capital_injections.length) {
    L.push("", "## Capital injections (faucet test XRP; not profit, not revenue)", "");
    for (const j of card.capital_injections) L.push(`- ${j.ts.slice(0, 16)}Z ${j.cell}: +${j.xrp} test XRP collateral (${String(j.tx || "").slice(0, 10)}…)`);
  }
  if (card.transfers && card.transfers.length) {
    L.push("", "## Cell-to-cell transfers (not profit, not loss)", "");
    for (const j of card.transfers) L.push(`- ${j.ts.slice(0, 16)}Z ${j.from} → ${j.to}: ${j.xrp} test XRP collateral (equity value ${Number(j.collateral_value).toFixed(2)} at mark ${j.mark}; \`${String(j.key || "").slice(0, 24)}\`)`);
  }
  const r = card.proposed_reallocation;
  L.push("", "## Proposed reallocation (proposal only — no funds moved)", "",
    `Rules: up to ${r.rules.total_cap_xrp} test XRP total, ≤${r.rules.per_cell_cap_xrp} per cell, bottom ${r.rules.k} → top ${r.rules.k} by profit after fees; donors keep ≥${r.rules.donor_floor_xrp} XRP collateral; recipients stay ≤${r.rules.recipient_deposit_cap_xrp} XRP.`, "");
  if (!r.moves.length) L.push("- No move proposed (no eligible donor/recipient pair under the caps).");
  for (const m of r.moves) L.push(`- ${m.from} → ${m.to}: ${m.xrp} test XRP`);
  L.push("", `_${card.label}. ${r.status}._`, "");
  return L.join("\n");
}

function argOf(argv, name, dflt) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; }

function main(argv, deps) {
  const options = deps || {};
  const env = options.env || process.env;
  const write = options.stdout || ((s) => process.stdout.write(s));
  const { loadPolicy } = require("./risk");
  const policy = options.policy || loadPolicy(env.PERPS_POLICY || path.join(__dirname, "..", "..", "policy", "perps-sandbox.json"));
  if (env.PERPS_JOURNAL) policy.journal = env.PERPS_JOURNAL;
  if (env.PERPS_ENGINE_EVENTS) policy.engine_events = env.PERPS_ENGINE_EVENTS;
  const nowMs = options.nowMs || Date.now();
  const toMs = parseWhen(argOf(argv, "--to", "now"), nowMs);
  const fromMs = parseWhen(argOf(argv, "--from", new Date(toMs - 86400000).toISOString()), nowMs);
  const realloc = { cap: Number(argOf(argv, "--realloc-cap", 10)), perCell: Number(argOf(argv, "--realloc-per-cell", 5)), k: Number(argOf(argv, "--realloc-k", 3)), donorFloor: Number(argOf(argv, "--donor-floor", 25)) };
  const card = buildScorecard(policy, readJsonl(policy.journal), readJsonl(policy.engine_events), fromMs, toMs, { nowMs, realloc });
  const md = toMarkdown(card);
  const outDir = argOf(argv, "--out", null);
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    const base = `window-${card.window.from.slice(0, 16).replace(/[:]/g, "")}_${card.window.to.slice(0, 16).replace(/[:]/g, "")}`;
    fs.writeFileSync(path.join(outDir, `${base}.json`), JSON.stringify(card, null, 1));
    fs.writeFileSync(path.join(outDir, `${base}.md`), md);
  }
  write(argv.includes("--json") ? `${JSON.stringify(card, null, 1)}\n` : md);
  return card;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { buildScorecard, toMarkdown, proposeReallocation, gapStats, drawdowns, main, LABEL };
