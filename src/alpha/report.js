"use strict";

/**
 * Alpha desk run: detectors + backtests + capacity + mistakes ledger + (optional) one learning step.
 * READ-ONLY / SIMULATION ONLY. Usage: node src/alpha/report.js [--hours 24] [--learn] [--quiet]
 * Writes under /workspace/foundry-ops/alpha-data/: opps/, mistakes/, learning/, reports/.
 */

const fs = require("node:fs");
const path = require("node:path");
const C = require("./config");
const { loadLedgers } = require("./replay");
const { detectAll } = require("./detectors");
const bt = require("./backtest");
const L = require("./learn");
const { readAll } = require("./store");
const { BridgeScanner, summarizeClosed, median } = require("./bridge-detect");
const { routerSection, routerLine } = require("./router/report");

const REPO = path.join(__dirname, "..", "..");
const LABEL = "mainnet READ-ONLY shadow research; simulated, no orders, not revenue";
const PAIRS = [
  { id: "XRP/RLUSD", base: "XRP", quote: "RLUSD" }, { id: "XRP/USD.BS", base: "XRP", quote: "USD_BS" }, { id: "XRP/USD.GH", base: "XRP", quote: "USD_GH" },
  { id: "RLUSD/USD.BS", base: "RLUSD", quote: "USD_BS" }, { id: "RLUSD/USD.GH", base: "RLUSD", quote: "USD_GH" }, { id: "USD.BS/USD.GH", base: "USD_BS", quote: "USD_GH" },
];

function arg(name, def) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; }
function writeJson(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, JSON.stringify(o, null, 1)); fs.renameSync(`${f}.tmp`, f); }
function writeJsonl(f, rows) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "")); fs.renameSync(`${f}.tmp`, f); }
const strip = (r) => { if (!r) return r; const o = Object.assign({}, r); delete o.trades; return o; };

function run(opts) {
  const o = opts || {};
  const data = o.dataDir || C.DATA_DIR;
  const hours = Number(o.hours || 24);
  const now = Date.now();
  const loaded = loadLedgers({ dir: path.join(data, "raw"), sinceMs: now - hours * 3.6e6 });
  const issuers = (loaded.meta && loaded.meta.issuers) || {};
  const tr = { RLUSD: (issuers.RLUSD && issuers.RLUSD.transfer_rate) || 1, USD_BS: (issuers["USD.Bitstamp"] && issuers["USD.Bitstamp"].transfer_rate) || 1.0015, USD_GH: (issuers["USD.GateHub"] && issuers["USD.GateHub"].transfer_rate) || 1.002 };
  const det = detectAll(loaded, { pairs: PAIRS, transferRate: tr });
  const led = loaded.ledgers;

  // backtests on the full window
  const mmBase = { half_spread_bps: 15, skew: 0.5, size_xrp: 50, ref: "micro", requote_bps: 8, max_inv_xrp: 250, ttl_ledgers: 20 };
  const mmRuns = [];
  for (const hs of [6, 8, 10, 12, 15, 20, 30]) for (const ref of ["micro", "cex", "amm"]) mmRuns.push(strip(bt.passiveMM(led, Object.assign({}, mmBase, { half_spread_bps: hs, ref }))));
  const bestMM = mmRuns.filter(Boolean).sort((a, b) => b.edge_vs_hold_xrp - a.edge_vs_hold_xrp)[0];
  const realism = bestMM ? [1, 0.5, 0.25, 0.1].map((fs) => { const r = bt.passiveMM(led, Object.assign({}, bestMM.params, { flow_share: fs })); return { flow_share: fs, edge_vs_hold_xrp: r.edge_vs_hold_xrp, per_day_pct_of_book: r.per_day_pct_of_book, fills: r.fills, max_drawdown_pct: r.max_drawdown_pct }; }) : null;
  const mmCap = bestMM ? bt.capacityCurve(led, bt.passiveMM, bestMM.params, "size_xrp", [10, 25, 50, 100, 250, 500]) : null;
  const sniperRuns = [];
  for (const mv of [8, 12, 20]) for (const hold of [2, 5, 15]) for (const delay of [1, 2]) sniperRuns.push(strip(bt.cexLeadTaker(led, { move_bps: mv, edge_bps: 3, hold_ledgers: hold, max_size_xrp: 100, exec_delay_ledgers: delay })));
  const bestSn = sniperRuns.filter(Boolean).sort((a, b) => b.edge_vs_hold_xrp - a.edge_vs_hold_xrp)[0];
  const snCap = bestSn ? bt.capacityCurve(led, bt.cexLeadTaker, bestSn.params, "max_size_xrp", [25, 50, 100, 250, 500, 1000]) : null;
  const arbAmm = bt.arbFromOpps(det.opps, "amm_clob", led);
  const arbLoop = bt.arbFromOpps(det.opps, "loop", led);
  const bridge = bridgeSection(loaded, led, tr, data, now - hours * 3.6e6);
  let router = null; try { router = routerSection(data, now - hours * 3.6e6, { learn: !!o.learn }); } catch (e) { router = { error: e.message }; }

  // mistakes ledger (perps sandbox + shadow MM history)
  const perpsPolicy = JSON.parse(fs.readFileSync(path.join(REPO, "policy", "perps-sandbox.json"), "utf8"));
  const shadowPolicy = JSON.parse(fs.readFileSync(path.join(REPO, "policy", "shadow-mm-mainnet.json"), "utf8"));
  const pr = L.readJsonl(o.perpsJournal || path.join(C.OPS, "perps", "journal.jsonl"));
  const sr = L.readJsonl(o.shadowJournal || path.join(C.OPS, "shadow-mm", "journal.jsonl"));
  const pm = L.perpsMistakes(pr, perpsPolicy); const sm = L.shadowMistakes(sr, shadowPolicy);
  const btMistakes = [];
  if (bestMM) { // tag the replayed MM's own losing fills: adverse selection if mid moved through the fill within 10 ledgers
    const r = bt.passiveMM(led, bestMM.params); const idx = new Map(led.map((l, i) => [l.L, i]));
    for (const t of r.trades) { const i = idx.get(t.L); const fut = i !== undefined && led[i + 10] && bt.refPrice("mid", led[i + 10], {}); if (!fut) continue;
      const pnl = t.side === "bid" ? (fut - t.price) * t.size / fut : (t.price - fut) * t.size / fut;
      if (pnl < 0) btMistakes.push({ source: "alpha_replay_mm", unit: "simulated XRP", cell: "ALPHA_PAPER_MM", strategy: "passive_mm", L: t.L, loss_xrp: +(-pnl).toFixed(6), cause: "adverse_selection", evidence: { side: t.side, fill_px: t.price, mid_10_ledgers_later: fut } }); }
  }
  // Bridge-scanner misses: positive-after-fees gaps that were gone before the next ledger (a latency cost, not a loss).
  const bridgeMissed = bridge.missed;
  const mistakes = [...pm, ...sm, ...btMistakes, ...bridgeMissed];
  const msum = { perps_sandbox: L.summarize(pm), shadow_mm: L.summarize(sm), alpha_replay_mm: L.summarize(btMistakes), alpha_bridge_missed: L.summarize(bridgeMissed), totals: [pm.totals, sm.totals] };
  writeJsonl(path.join(data, "mistakes", "mistakes.jsonl"), mistakes);
  writeJson(path.join(data, "mistakes", "summary.json"), Object.assign({ label: LABEL, at: new Date().toISOString() }, msum));
  writeJsonl(path.join(data, "opps", "opps-latest.jsonl"), det.opps);

  // learning step (paper strategy only) + proposals for perps/shadow
  const lpol = JSON.parse(fs.readFileSync(path.join(REPO, "policy", "alpha-learning.json"), "utf8"));
  let learn = null;
  if (o.learn) {
    const sf = path.join(data, "learning", "state.json");
    const state = fs.existsSync(sf) ? JSON.parse(fs.readFileSync(sf, "utf8")) : null;
    const cut = now - 3.6e6;
    const train = led.filter((l) => l.rx < cut); const test = led.filter((l) => l.rx >= cut);
    const res = L.learnStep(train.length > 200 ? train : led, train.length > 200 ? test : [], state, lpol, bt);
    writeJson(sf, res.state);
    if (res.change) fs.appendFileSync(path.join(data, "learning", "changes.jsonl"), `${JSON.stringify(Object.assign({ at: new Date().toISOString(), label: "paper strategy only; mainnet untouched" }, res.change))}\n`);
    learn = { current_params: res.state.current, change: res.change, evidence: res.evidence };
  }
  const props = L.proposals(msum.perps_sandbox, msum.shadow_mm, pr, sr, mmRuns);
  writeJson(path.join(data, "learning", "proposals.json"), { label: "PROPOSALS ONLY - not applied", at: new Date().toISOString(), proposals: props });

  const feed = cexFeedHealth(led, path.join(data, "recorder-status.json"));
  const rep = { label: LABEL, at: new Date().toISOString(), window_hours: det.summary.ledgers ? +((led[led.length - 1].rx - led[0].rx) / 3.6e6).toFixed(2) : 0,
    gaps_in_recording: loaded.gaps.length, transfer_rates: tr, cex_feed: feed, detectors: det.summary,
    backtests: { passive_mm: mmRuns, passive_mm_best: bestMM, passive_mm_capacity: mmCap, passive_mm_competition_haircut: realism, cex_lead_taker: sniperRuns, cex_lead_best: bestSn, cex_lead_capacity: snCap, amm_clob_arb: arbAmm, loop_arb: arbLoop },
    bridge: Object.assign({}, bridge, { missed: undefined, missed_count: bridgeMissed.length }), router, mistakes: msum, learning: learn, proposals: props };
  writeJson(path.join(data, "reports", "latest.json"), rep);
  const line = dailyLine(rep);
  fs.writeFileSync(path.join(data, "reports", "daily-line.txt"), `${line}\n`);
  return rep;
}

function dailyLine(rep) {
  const d = rep.detectors; const b = rep.backtests;
  const amm = Object.values(d.amm_clob || {}).reduce((s, x) => ({ n: s.n + x.ledgers_with_gap, c: s.c + x.capturable, v: s.v + x.capturable_net_xrp }), { n: 0, c: 0, v: 0 });
  const loops = Object.values(d.loops || {}).reduce((s, x) => ({ n: s.n + x.ledgers_positive, c: s.c + x.capturable }), { n: 0, c: 0 });
  const mm = b.passive_mm_best; const sn = b.cex_lead_best;
  return [`Alpha (shadow, ${rep.window_hours}h of mainnet L2/L3, not revenue):`,
    `XRP/RLUSD spread ${d.depth["XRP/RLUSD"].median_spread_bps && d.depth["XRP/RLUSD"].median_spread_bps.toFixed(1)} bps;`,
    `AMM-CLOB gaps ${amm.n} (capturable ${amm.c}, ${amm.v.toFixed(4)} XRP);`,
    `loops ${loops.n} (capturable ${loops.c});`,
    mm ? `best paper MM ${mm.params.half_spread_bps}bps/${mm.params.ref}: ${mm.edge_vs_hold_xrp} XRP edge (${mm.per_day_pct_of_book}%/day of 1,000 XRP), DD ${mm.max_drawdown_pct}%;` : "",
    sn ? `CEX-lead taker: ${sn.edge_vs_hold_xrp} XRP over ${sn.fills} trades.` : "",
    bridgeLine(rep.bridge),
    routerLine(rep.router),
    feedLine(rep.cex_feed)].filter(Boolean).join(" ");
}

/** Coinbase/Kraken reference-feed health over the recorded window + live recorder-status if present. */
function cexFeedHealth(ledgers, statusFile) {
  let stale = 0, n = 0, maxAge = 0, stalls = 0, rec = 0, fallback = 0, withH = 0;
  for (const l of ledgers) {
    const c = l.cex || {};
    if (c.cbw && c.cbw[2] != null) { n += 1; if (c.cbw[2] > 15000) stale += 1; if (c.cbw[2] > maxAge) maxAge = c.cbw[2]; }
    if (c.h) { withH += 1; if (c.h.stall > stalls) stalls = c.h.stall; if (c.h.rec > rec) rec = c.h.rec; if (c.h.src && c.h.src !== "ws") fallback += 1; }
  }
  const live = {};
  try { const st = JSON.parse(fs.readFileSync(statusFile, "utf8")); if (st.cex && typeof st.cex === "object" && !Array.isArray(st.cex)) Object.assign(live, st.cex); } catch (_) { /* recorder not up */ }
  return {
    ledgers_with_cbw: n, cbw_stale_over_15s: stale, cbw_stale_over_15s_pct: n ? +(100 * stale / n).toFixed(1) : null,
    max_cbw_age_s: +((maxAge / 1000).toFixed(1)), silent_stalls: stalls, reconnects: rec,
    ledgers_using_rest_or_kraken_fallback: fallback, ledgers_with_health: withH, live,
  };
}
function feedLine(f) {
  if (!f) return "";
  const maxH = f.max_cbw_age_s >= 3600 ? `${(f.max_cbw_age_s / 3600).toFixed(1)}h` : `${f.max_cbw_age_s}s`;
  const live = f.live && f.live.age_ms != null ? ` live source ${f.live.source || "n/a"} age ${Math.round(f.live.age_ms)}ms idle ${f.live.ws_idle_ms == null ? "n/a" : Math.round(f.live.ws_idle_ms)}ms stalls ${f.live.silent_stalls || 0}.` : "";
  return `Coinbase WS stale ${f.cbw_stale_over_15s_pct == null ? "n/a" : f.cbw_stale_over_15s_pct}% of ledgers (max age ${maxH}, ${f.silent_stalls} silent stall(s) after the watchdog landed).${live}`;
}

/** Bridge scanner section: replay of the window through bridge-detect (recorder books) + the live scanner's own output. */
function bridgeSection(loaded, led, tr, data, sinceMs) {
  const sc = new BridgeScanner({ pairs: PAIRS, transferRate: tr });
  const closed = [];
  for (const l of led) for (const r of sc.step(l)) if (r.t === "c" || r.t === "s") closed.push(r);
  closed.push(...sc.closeAll(0, "window_end"));
  const replay = { window_ledgers: led.length, closed: summarizeClosed(closed), h1_route_rates: sc.rateSummary(), h2_parity_vs_rlusd_bps: sc.paritySummary(), h3_flow: sc.flowSummary(), stats: sc.stats };
  const live = { rows: 0, closed: null, pathfind: null };
  const bdir = path.join(data, "bridge");
  if (fs.existsSync(bdir)) {
    const lc = []; const pf = [];
    readAll(bdir, "opps", (r) => {
      const ts = Date.parse(r.ts || 0) || 0;
      if (r.t === "pf" && ts >= sinceMs) pf.push(r);
      else if ((r.t === "c" || r.t === "s") && (r.ts ? ts >= sinceMs : true)) lc.push(r);
      live.rows += 1;
    });
    live.closed = summarizeClosed(lc);
    const okPf = pf.filter((x) => x.pf_vs_model_bps !== null);
    live.pathfind = { calls: pf.length, median_pf_vs_model_best_bps: median(okPf.map((x) => x.pf_vs_model_bps)), median_pf_vs_direct_bps: median(okPf.filter((x) => x.pf_vs_direct_bps !== null).map((x) => x.pf_vs_direct_bps)),
      pathfinder_missed_better_route_10bps: okPf.filter((x) => x.pf_vs_model_bps < -10).length, pathfinder_beat_model_10bps: okPf.filter((x) => x.pf_vs_model_bps > 10).length };
    try { live.status = JSON.parse(fs.readFileSync(path.join(bdir, "summary.json"), "utf8")); live.status = { ts: live.status.ts, pid: live.status.pid, ledgers: live.status.ledgers, counts: live.status.counts, h2_parity_vs_rlusd_bps: live.status.h2_parity_vs_rlusd_bps, mb_per_hour: live.status.mb_per_hour_compressed_and_raw }; } catch (_) { /* not running */ }
  }
  const missed = closed.filter((r) => (r.t === "s" ? r.survival_ledgers === 0 : r.survival_ledgers <= 1)).map((r) => ({ source: "alpha_bridge_replay", unit: "simulated XRP (missed edge, not a loss)", cell: "ALPHA_BRIDGE",
    strategy: r.h, L: r.first_L || r.L, loss_xrp: 0, missed_edge_xrp: r.t === "s" ? r.edge_xrp_250 : r.first_net_xrp, cause: "gap_gone_before_next_ledger", evidence: { key: r.key || `${r.pair}:${r.side}`, size_xrp: r.size_xrp } }));
  return { replay, live, missed };
}

function bridgeLine(b) {
  if (!b || !b.replay) return "";
  const c = b.replay.closed; const f = (h) => { const x = c[h]; return x && x.events ? `${h} ${x.events} (med ${x.median_net_bps}bps, best ${x.best_net_xrp} XRP, ${x.gone_within_one_ledger_pct}% gone in 1 ledger, next-ledger ${x.capturable_next_ledger_xrp} XRP)` : `${h} 0`; };
  const pf = b.live && b.live.pathfind && b.live.pathfind.calls ? ` path_find vs model median ${b.live.pathfind.median_pf_vs_model_best_bps}bps over ${b.live.pathfind.calls} calls.` : "";
  return `Bridge: ${f("H1")}; ${f("H2")}; stale-vs-CB ${f("H4")}.${pf}`;
}

if (require.main === module) {
  const rep = run({ hours: arg("--hours", 24), learn: process.argv.includes("--learn") });
  if (!process.argv.includes("--quiet")) process.stdout.write(`${dailyLine(rep)}\n`);
}

module.exports = { run, dailyLine, bridgeSection, bridgeLine, cexFeedHealth, feedLine, PAIRS };
