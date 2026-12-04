"use strict";

/**
 * Shadow MM scorecard: graduation metrics from the mainnet shadow journal. Read-only; simulated
 * numbers only, not revenue. Usage:
 *   npm run shadow:scorecard -- [--journal FILE] [--json]
 * Bar (policy.graduation): >= min_days of coverage, net P&L (XRP, after simulated fees) > 0, edge
 * versus buy-and-hold > 0, and max drawdown < max_drawdown_pct. Meeting it only makes a variant
 * ELIGIBLE to propose a ~100 XRP pilot, which still needs the owner's explicit approval.
 */

const fs = require("node:fs");
const path = require("node:path");

const LABEL = "mainnet shadow, simulated, no orders, not revenue";
const ctDay = (iso) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));

function readRows(file) {
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch (_) { return []; }
  const out = [];
  for (const l of text.split("\n")) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch (_) { /* skip torn line */ } }
  return out;
}

function mergeRows(slowRows, fastRows) {
  if (!fastRows || !fastRows.length) return slowRows || [];
  return (slowRows || []).concat(fastRows).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

function score(rows, policy, opts) {
  const bar = policy.graduation;
  const all = mergeRows(rows, opts && opts.fastRows);
  const sims = all.filter((r) => r.decision === "simulated" && Array.isArray(r.variants));
  const counts = all.reduce((a, r) => { a[r.decision] = (a[r.decision] || 0) + 1; return a; }, {});
  const slowSims = (rows || []).filter((r) => r.decision === "simulated" && Array.isArray(r.variants));
  const out = { label: LABEL, ticks: sims.length, slow_ticks: slowSims.length, decisions: counts, first_ts: sims.length ? sims[0].ts : null, last_ts: sims.length ? sims[sims.length - 1].ts : null, variants: [] };
  const slowSpan = slowSims.length > 1 ? Date.parse(slowSims[slowSims.length - 1].ts) - Date.parse(slowSims[0].ts) : 0;
  const spanMs = sims.length > 1 ? Date.parse(out.last_ts) - Date.parse(out.first_ts) : 0;
  out.days_covered = +(spanMs / 86400000).toFixed(3);
  // coverage for the 90s wallets uses the 90s journal only (ledger-cadence rows would otherwise inflate it)
  out.tick_coverage_pct = slowSpan > 0 ? +Math.min(100, ((slowSims.length - 1) / (slowSpan / policy.interval_ms)) * 100).toFixed(1) : null;
  const last = sims[sims.length - 1];
  if (last) {
    out.last_market = { mid: last.market.mid, spread_bps: last.market.spread_bps };
    if (sims[0].market && sims[0].market.mid) out.xrp_move_pct = +(((last.market.mid - sims[0].market.mid) / sims[0].market.mid) * 100).toFixed(3);
  }
  for (const v of policy.variants) {
    const series = sims.map((r) => ({ ts: r.ts, x: r.variants.find((y) => y.id === v.id) })).filter((s) => s.x);
    if (!series.length) { out.variants.push({ id: v.id, ticks: 0 }); continue; }
    const end = series[series.length - 1].x;
    // each variant has its OWN graduation clock: days from its first journaled tick (HS08CB was added 2026-12-04)
    const vDays = series.length > 1 ? (Date.parse(series[series.length - 1].ts) - Date.parse(series[0].ts)) / 86400000 : 0;
    const interval = v.cadence === "ledger" ? 4000 : policy.interval_ms;
    const vCover = vDays > 0 ? +Math.min(100, ((series.length - 1) / ((vDays * 86400000) / interval)) * 100).toFixed(1) : null;
    let maxDd = 0;
    let peak = -Infinity;
    for (const s of series) { peak = Math.max(peak, s.x.equity_xrp); maxDd = Math.max(maxDd, peak > 0 ? ((peak - s.x.equity_xrp) / peak) * 100 : 0); }
    maxDd = Math.max(maxDd, end.max_drawdown_pct || 0);
    const days = {};
    let prevEnd = { pnl: 0, fills: 0 };
    for (const s of series) {
      const d = ctDay(s.ts);
      if (!days[d]) days[d] = { day: d, open_pnl: prevEnd.pnl, open_fills: prevEnd.fills, ticks: 0 };
      days[d].ticks += 1; days[d].close_pnl = s.x.pnl_xrp; days[d].close_edge = s.x.edge_vs_hold_xrp; days[d].close_fills = s.x.fill_count_total;
      prevEnd = { pnl: s.x.pnl_xrp, fills: s.x.fill_count_total };
    }
    const daily = Object.values(days).map((d) => ({ day: d.day, ticks: d.ticks, pnl_xrp: +(d.close_pnl - d.open_pnl).toFixed(6), fills: d.close_fills - d.open_fills, cum_pnl_xrp: d.close_pnl, cum_edge_vs_hold_xrp: d.close_edge }));
    const reasons = [];
    if (vDays < bar.min_days) reasons.push(`needs ${bar.min_days} days of coverage, has ${+vDays.toFixed(3)}`);
    if (bar.require_positive_net_pnl_xrp && !(end.pnl_xrp > 0)) reasons.push(`net P&L ${end.pnl_xrp} XRP is not positive`);
    if (bar.require_positive_edge_vs_hold && !(end.edge_vs_hold_xrp > 0)) reasons.push(`edge vs buy-and-hold ${end.edge_vs_hold_xrp} XRP is not positive`);
    if (!(maxDd < bar.max_drawdown_pct)) reasons.push(`max drawdown ${maxDd.toFixed(3)}% is not under ${bar.max_drawdown_pct}%`);
    out.variants.push({ id: v.id, half_spread: v.half_spread, ref: v.ref || null, cadence: v.cadence || "90s", days_covered: +vDays.toFixed(3), first_ts: series[0].ts, tick_coverage_pct: vCover, ticks: series.length, equity_xrp: end.equity_xrp, net_pnl_xrp: end.pnl_xrp, hold_xrp: end.hold_xrp,
      edge_vs_hold_xrp: end.edge_vs_hold_xrp, realized_xrp: end.realized_xrp, unrealized_xrp: end.unrealized_xrp, fees_xrp: end.fees_xrp_total,
      fills: end.fill_count_total, fill_xrp: end.fill_xrp_total, txs: end.tx_count_total, inventory_xrp: end.inventory_xrp, max_drawdown_pct: +maxDd.toFixed(4),
      avg_daily_pnl_xrp: daily.length ? +(end.pnl_xrp / Math.max(vDays, 1 / 24)).toFixed(6) : 0, daily,
      bar_met: reasons.length === 0, bar_reasons: reasons });
  }
  out.warnings = [];
  if (out.tick_coverage_pct !== null && out.tick_coverage_pct < 60) out.warnings.push(`tick coverage ${out.tick_coverage_pct}% is low (box freezes); treat results as thin evidence`);
  out.graduation = { bar, any_variant_met: out.variants.some((v) => v.bar_met), note: "Meeting the bar only makes a variant eligible to PROPOSE a ~100 XRP pilot; nothing goes live without the owner's explicit approval." };
  return out;
}

function render(s) {
  const L = [];
  L.push(`Mainnet shadow MM scorecard (${s.label})`);
  L.push(`window ${s.first_ts || "-"} -> ${s.last_ts || "-"} | ${s.days_covered} days | ${s.ticks} ticks | coverage ${s.tick_coverage_pct === null ? "n/a" : `${s.tick_coverage_pct}%`}${s.last_market ? ` | mid ${s.last_market.mid} RLUSD/XRP, spread ${s.last_market.spread_bps} bps, XRP move ${s.xrp_move_pct}%` : ""}`);
  for (const w of s.warnings || []) L.push(`warning: ${w}`);
  for (const v of s.variants) {
    if (!v.ticks) { L.push(`${v.id}: no data yet`); continue; }
    L.push(`${v.id} (half spread ${(v.half_spread * 10000).toFixed(0)} bps${v.ref ? `, anchored to ${v.ref}` : ""}${v.cadence && v.cadence !== "90s" ? `, ${v.cadence} cadence` : ""}, own clock ${v.days_covered} d${v.tick_coverage_pct !== null && v.tick_coverage_pct !== undefined ? `, coverage ${v.tick_coverage_pct}%` : ""}): net ${v.net_pnl_xrp.toFixed(4)} XRP | edge vs hold ${v.edge_vs_hold_xrp.toFixed(4)} | realized ${v.realized_xrp.toFixed(4)} | fees ${v.fees_xrp.toFixed(6)} | fills ${v.fills} (${v.fill_xrp.toFixed(2)} XRP) | max DD ${v.max_drawdown_pct.toFixed(3)}% | avg/day ${v.avg_daily_pnl_xrp.toFixed(4)}`);
    for (const d of v.daily) L.push(`    ${d.day} CT: ${d.pnl_xrp >= 0 ? "+" : ""}${d.pnl_xrp.toFixed(4)} XRP, ${d.fills} fills, ${d.ticks} ticks`);
    L.push(`    graduation bar: ${v.bar_met ? "MET (eligible to propose pilot; owner approval still required)" : `NOT MET -- ${v.bar_reasons.join("; ")}`}`);
  }
  return `${L.join("\n")}\n`;
}

function main(argv, deps) {
  const args = argv || [];
  const o = deps || {};
  const env = o.env || process.env;
  const write = o.stdout || ((x) => process.stdout.write(x));
  const ji = args.indexOf("--journal");
  const journal = ji >= 0 ? args[ji + 1] : (env.SHADOW_MM_JOURNAL || "/workspace/foundry-ops/shadow-mm/journal.jsonl");
  const policy = JSON.parse(fs.readFileSync(env.SHADOW_MM_POLICY || path.join(__dirname, "..", "..", "policy", "shadow-mm-mainnet.json"), "utf8"));
  const cfg = policy.hs08cb || {};
  const fastDir = env.SHADOW_MM_HS08CB_DIR || cfg.journal_dir || "/workspace/foundry-ops/shadow-mm/hs08cb";
  let fastRows = [];
  try { fastRows = require("./fast").loadFastRows(fastDir, cfg.journal_prefix || "hs08cb"); } catch (_) { /* no ledger journal yet */ }
  const s = score(readRows(journal), policy, { fastRows });
  write(args.includes("--json") ? `${JSON.stringify(s, null, 1)}\n` : render(s));
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { score, render, readRows, main };
