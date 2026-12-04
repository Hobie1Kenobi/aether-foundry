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
  const mistakes = [...pm, ...sm, ...btMistakes];
  const msum = { perps_sandbox: L.summarize(pm), shadow_mm: L.summarize(sm), alpha_replay_mm: L.summarize(btMistakes), totals: [pm.totals, sm.totals] };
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

  const rep = { label: LABEL, at: new Date().toISOString(), window_hours: det.summary.ledgers ? +((led[led.length - 1].rx - led[0].rx) / 3.6e6).toFixed(2) : 0,
    gaps_in_recording: loaded.gaps.length, transfer_rates: tr, detectors: det.summary,
    backtests: { passive_mm: mmRuns, passive_mm_best: bestMM, passive_mm_capacity: mmCap, passive_mm_competition_haircut: realism, cex_lead_taker: sniperRuns, cex_lead_best: bestSn, cex_lead_capacity: snCap, amm_clob_arb: arbAmm, loop_arb: arbLoop },
    mistakes: msum, learning: learn, proposals: props };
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
    sn ? `CEX-lead taker: ${sn.edge_vs_hold_xrp} XRP over ${sn.fills} trades.` : ""].filter(Boolean).join(" ");
}

if (require.main === module) {
  const rep = run({ hours: arg("--hours", 24), learn: process.argv.includes("--learn") });
  if (!process.argv.includes("--quiet")) process.stdout.write(`${dailyLine(rep)}\n`);
}

module.exports = { run, dailyLine, PAIRS };
