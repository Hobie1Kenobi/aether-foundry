"use strict";

/**
 * Router + direct-book flow section of the daily alpha report, and the learner's winner/calibration memory.
 * Reads alpha-data/bridge/router/router-*.jsonl(.gz) (written by the bridge process). READ-ONLY research; not revenue.
 */

const fs = require("node:fs");
const path = require("node:path");
const { readAll } = require("../store");
const D = require("./directflow");

const median = (a) => { const v = a.filter((x) => x !== null && x !== undefined && Number.isFinite(x)).sort((x, y) => x - y); if (!v.length) return null; const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
const r2 = (x) => (x === null || x === undefined ? null : Number(x.toFixed(2)));
const hourCT = (ts) => Number(new Date(ts).toLocaleString("en-US", { timeZone: "America/Chicago", hour: "2-digit", hour12: false })) % 24;

function load(dir, sinceMs) {
  const rows = { rs: [], rw: [], rv: [], df: [], rv_err: 0 };
  if (!fs.existsSync(dir)) return rows;
  readAll(dir, "router", (r) => {
    const ms = Date.parse(r.ts); if (sinceMs && ms < sinceMs) return;
    if (r.t === "rv_err") rows.rv_err += 1; else if (rows[r.t]) rows[r.t].push(r);
  });
  return rows;
}

function routerSection(dataDir, sinceMs, opts) {
  const o = opts || {};
  const dir = path.join(dataDir, "bridge", "router");
  const rows = load(dir, sinceMs);
  // winners: latest snapshot per combo + share of snapshots won by each route, and by CT hour
  const combos = {};
  for (const r of rows.rs) {
    const k = `${r.A}>${r.B}|${r.size_xrp}`;
    const c = (combos[k] = combos[k] || { A: r.A, B: r.B, size_xrp: r.size_xrp, n: 0, wins: {}, by_hour: {}, vs_book: [], vs_direct: [], loss: [] });
    c.n += 1; c.wins[r.best] = (c.wins[r.best] || 0) + 1; const h = hourCT(r.ts); c.by_hour[h] = c.by_hour[h] || {}; c.by_hour[h][r.best] = (c.by_hour[h][r.best] || 0) + 1;
    c.vs_book.push(r.best_vs_book_bps); c.vs_direct.push(r.best_vs_direct_bps); c.loss.push(r.loss_vs_fair_bps); c.latest = r.best; c.latest_parts = r.parts;
  }
  const changes = {}; for (const r of rows.rw) { const k = `${r.A}>${r.B}|${r.size_xrp}`; changes[k] = (changes[k] || 0) + 1; }
  const ver = {};
  const calErr = {}; const pickHit = [];
  for (const r of rows.rv) {
    const k = `${r.A}>${r.B}|${r.size_xrp}`;
    const v = (ver[k] = ver[k] || { n: 0, gain_vs_pf: [], pick_vs_pf: [], pf_no_path: 0 });
    v.n += 1; if (r.gain_vs_pf_bps !== null) v.gain_vs_pf.push(r.gain_vs_pf_bps); if (r.model_pick_vs_pf_bps !== null) v.pick_vs_pf.push(r.model_pick_vs_pf_bps); if (r.pf && !r.pf.ok) v.pf_no_path += 1;
    if (r.model_pick_was_sim_best !== null) pickHit.push(r.model_pick_was_sim_best ? 1 : 0);
    for (const s of r.sims || []) if (s.pred_err_bps !== null && s.pred_err_bps !== undefined) {
      const cls = s.kind.startsWith("split:") ? "split" : s.kind.startsWith("via:") && s.kind.includes(">") ? "via3" : s.kind.startsWith("via:") ? "via2" : "1hop";
      (calErr[cls] = calErr[cls] || []).push(s.pred_err_bps);
    }
  }
  const table = Object.entries(combos).map(([k, c]) => {
    const v = ver[k] || {};
    return { combo: k, latest_best: c.latest, latest_parts: c.latest_parts, win_share: Object.fromEntries(Object.entries(c.wins).map(([w, n]) => [w, r2(n / c.n)])),
      median_best_vs_book_bps: r2(median(c.vs_book)), median_best_vs_direct_bps: r2(median(c.vs_direct)), median_loss_vs_fair_bps: r2(median(c.loss)), winner_changes: changes[k] || 0,
      verified: v.n || 0, median_sim_gain_vs_pathfinder_bps: r2(median(v.gain_vs_pf || [])), median_model_pick_vs_pathfinder_bps: r2(median(v.pick_vs_pf || [])), pathfinder_no_path: v.pf_no_path || 0,
      hourly_winner: Object.fromEntries(Object.entries(c.by_hour).map(([h, m]) => [h, Object.entries(m).sort((a, b) => b[1] - a[1])[0][0]])) };
  }).sort((a, b) => a.combo.localeCompare(b.combo));
  const calibration = Object.fromEntries(Object.entries(calErr).map(([k, v]) => [k, { n: v.length, median_err_bps: r2(median(v)), median_abs_err_bps: r2(median(v.map(Math.abs))) }]));
  const hours = rows.df.length || rows.rs.length ? Math.max(1 / 60, (Date.now() - Math.max(sinceMs || 0, Math.min(...[...rows.rs, ...rows.df].map((r) => Date.parse(r.ts))))) / 3.6e6) : 0;
  let status = null; try { status = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8")); } catch (_) { /* not running */ }
  const flow = D.aggregate(rows.df, hours, { vol: status && status.parity_vol_daily_bps && Object.values(status.parity_vol_daily_bps).some((x) => x) ? status.parity_vol_daily_bps : undefined });
  let backfill = null; try { backfill = JSON.parse(fs.readFileSync(path.join(dir, "directflow-backfill.json"), "utf8")); } catch (_) { /* none */ }
  const sec = { label: "router model + unsigned simulate; nothing signed or submitted; not revenue", rows: { snapshots: rows.rs.length, winner_changes: rows.rw.length, verified: rows.rv.length, verify_errors: rows.rv_err, directflow: rows.df.length },
    table, calibration, model_pick_was_sim_best_share: pickHit.length ? r2(pickHit.reduce((s, x) => s + x, 0) / pickHit.length) : null,
    median_sim_gain_vs_pathfinder_bps: r2(median(rows.rv.map((r) => r.gain_vs_pf_bps))), directflow_live: flow, directflow_backfill: backfill && { window: backfill.window, pairs: backfill.pairs, owners: (backfill.owners || []).slice(0, 8), be_the_offer: backfill.be_the_offer, eur: backfill.eur } };
  if (o.learn) learnWinners(dataDir, sec);
  return sec;
}

/** Learner memory: winning route by pair|size|hour; flags changes vs the previous run; appends calibration trend. */
function learnWinners(dataDir, sec) {
  const ldir = path.join(dataDir, "learning"); fs.mkdirSync(ldir, { recursive: true });
  const f = path.join(ldir, "router-winners.json");
  let prev = {}; try { prev = JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { /* first run */ }
  const cur = Object.assign({}, prev); const flagged = [];
  for (const t of sec.table) for (const [h, w] of Object.entries(t.hourly_winner)) {
    const k = `${t.combo}|${h}`;
    if (prev[k] && prev[k] !== w) flagged.push({ key: k, from: prev[k], to: w });
    cur[k] = w;
  }
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(cur, null, 1)); fs.renameSync(`${f}.tmp`, f);
  const at = new Date().toISOString();
  if (flagged.length) fs.appendFileSync(path.join(ldir, "router-changes.jsonl"), flagged.map((x) => JSON.stringify(Object.assign({ at }, x))).join("\n") + "\n");
  fs.appendFileSync(path.join(ldir, "router-calibration.jsonl"), `${JSON.stringify({ at, calibration: sec.calibration, pick_hit: sec.model_pick_was_sim_best_share, gain_vs_pf_bps: sec.median_sim_gain_vs_pathfinder_bps })}\n`);
  sec.learner_flags = flagged.slice(0, 20); sec.learner_flag_count = flagged.length;
  return flagged;
}

function routerLine(s) {
  if (!s || !s.rows || !s.rows.snapshots) return "";
  const cal = Object.entries(s.calibration).map(([k, v]) => `${k} ${v.median_abs_err_bps}bps`).join(", ");
  const top = s.table.filter((t) => t.median_best_vs_direct_bps > 20).length;
  const fl = s.directflow_live || {}; const fills = (fl.pairs || []).reduce((a, p) => a + (p.fills_per_day || 0), 0);
  return `Router: ${s.table.length} pair/size combos, ${top} where the best route beats the direct book by >20bps; simulated gain vs ripple_path_find median ${s.median_sim_gain_vs_pathfinder_bps}bps over ${s.rows.verified} checks; model pick = sim best ${s.model_pick_was_sim_best_share}; calibration |err| ${cal || "n/a"}; ${s.rows.winner_changes} winner changes. Direct-book flow ~${fills.toFixed(0)} fills/day.`;
}

module.exports = { routerSection, routerLine, learnWinners, load };
