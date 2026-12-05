"use strict";

/**
 * Bridge scanner: sibling process to the alpha recorder. MAINNET READ-ONLY (no keys, seeds, signing or submits).
 * Keeps its own L3 view of 10 books (the recorder's six + GateHub EUR) through the same Recorder engine but with a
 * custom sink, so nothing is double-written to raw/. Hosts: xrplcluster.com with s2.ripple.com failover (443).
 * Every validated ledger it runs bridge-detect (H1-H4) and writes gaps that survive fees to alpha-data/bridge/opps-*.jsonl.
 * A throttled ripple_path_find (one call / PF_EVERY_MS) checks the engine's own best route against the book model.
 * ALPHA-PAUSE: the recorder engine stops emitting ledgers and path_find stops; the process stays up.
 */

const fs = require("node:fs");
const path = require("node:path");
const C = require("./config");
const { Recorder } = require("./recorder");
const { ReadOnlyWs } = require("./ws-readonly");
const { RotatingJsonl } = require("./store");
const { BridgeScanner, summarizeClosed, route, findPair, SIZES, IOUS, ROUTES, median } = require("./bridge-detect");
const { xrpPrice } = require("./liquidity");

const DIR = process.env.BRIDGE_DIR || path.join(C.DATA_DIR, "bridge");
const KILL = path.join(C.OPS, "ALPHA-PAUSE");
const PF_EVERY_MS = Number(process.env.BRIDGE_PF_EVERY_MS || 15000);
// path_find is expensive (xrplcluster's unit quota rejects it under load), so it gets its own socket: s2 first, xrplcluster as failover.
const PF_HOSTS = ["wss://s2.ripple.com", "wss://xrplcluster.com"];
const CAP_MB = Number(process.env.BRIDGE_CAP_MB || 300);
const ROUTER_DIR = path.join(DIR, "router");
const ROUTER_CAP_MB = Number(process.env.ROUTER_CAP_MB || 120);
const ROUTER_VERIFY_MS = Number(process.env.ROUTER_VERIFY_MS || 20000);

function dustFilter(led) {
  for (const [pid, bk] of Object.entries(led.bk || {})) {
    const m = pid.startsWith("XRP/") ? 1 : 0.01;
    bk.b = bk.b.filter((x) => x[1] >= m); bk.a = bk.a.filter((x) => x[1] >= m);
  }
  return led;
}

/** Recorder sink: receives meta/tx/led records, runs the scanner, writes only bridge outputs. */
class BridgeSink {
  constructor(opts) {
    const o = opts || {};
    this.pairs = o.pairs;
    this.out = o.out || new RotatingJsonl(DIR, { prefix: "opps", capMb: CAP_MB });
    this.scanner = new BridgeScanner({ pairs: this.pairs, transferRate: o.transferRate || {} });
    this.txs = new Map();
    this.closed = []; this.pf = [];
    this.counts = { led: 0, g: 0, c: 0, s: 0, pf: 0, pf_err: 0, rows: 0 };
    this.lastLed = null;
  }
  writeRow(r) { this.out.write(r); this.counts.rows += 1; if (this.counts[r.t] !== undefined) this.counts[r.t] += 1; if (r.t === "c" || r.t === "s") { this.closed.push(r); if (this.closed.length > 50000) this.closed.shift(); } }
  write(rec) {
    if (rec.t === "meta") {
      const tr = {};
      for (const [k, a] of Object.entries(C.ASSETS)) { const i = rec.issuers && rec.issuers[a.name]; if (i) tr[k] = i.transfer_rate; }
      this.scanner.setTransferRates(tr); this.meta = { ts: rec.ts, host: rec.host, transfer_rates: tr, amm: rec.amm };
      this.out.write({ t: "meta", ts: rec.ts, host: rec.host, transfer_rates: tr, amm: rec.amm, pairs: rec.pairs });
    } else if (rec.t === "tx") {
      (this.txs.get(rec.L) || this.txs.set(rec.L, []).get(rec.L)).push(rec);
    } else if (rec.t === "led") {
      rec.txs = this.txs.get(rec.L) || [];
      for (const k of this.txs.keys()) if (k <= rec.L) this.txs.delete(k);
      dustFilter(rec);
      for (const r of this.scanner.step(rec)) this.writeRow(r);
      this.counts.led += 1; this.lastLed = rec;
      if (this.onLed) { try { this.onLed(rec); } catch (e) { this.counts.router_err = (this.counts.router_err || 0) + 1; this.routerErr = e.message; } }
    } else if (rec.t === "gap") {
      for (const r of this.scanner.closeAll(0, "feed_gap")) this.writeRow(r);
    }
  }
  close() { try { for (const r of this.scanner.closeAll(0, "shutdown")) this.out.write(r); this.out.close(); } catch (_) { /* ignore */ } }
  summary() {
    const pfs = this.pf;
    const s = {
      ts: new Date().toISOString(), label: "bridge scanner, mainnet READ-ONLY; no keys, no orders", ledgers: this.counts.led, counts: this.counts,
      transfer_rates: this.scanner.tr, sizes_xrp: SIZES,
      closed: summarizeClosed(this.closed), scanner_stats: this.scanner.stats,
      h1_route_rates: this.scanner.rateSummary(), h2_parity_vs_rlusd_bps: this.scanner.paritySummary(), h3_flow: this.scanner.flowSummary(),
      pathfind: { calls: pfs.length, with_path: pfs.filter((p) => p.pf_rate).length,
        median_pf_vs_model_best_bps: median(pfs.filter((p) => p.pf_vs_model_bps !== null).map((p) => p.pf_vs_model_bps)),
        median_pf_vs_direct_bps: median(pfs.filter((p) => p.pf_vs_direct_bps !== null).map((p) => p.pf_vs_direct_bps)),
        pf_beat_model_by_10bps: pfs.filter((p) => p.pf_vs_model_bps > 10).length },
    };
    return s;
  }
}

/** Pick a funded holder of `asset`: the owner of the largest bid on XRP/<asset> (they are paying `asset`). */
function holderOf(books, pairs, asset) {
  const p = findPair(pairs, "XRP", asset); if (!p) return null;
  const bk = books.get(p.id); if (!bk) return null;
  let best = null;
  for (const o of bk.offers.values()) if (o.s === "b" && o.acct && (!best || o.sz * o.px > best.sz * best.px)) best = o;
  return best ? best.acct : null;
}

async function pathFindOnce(rec, sink, combo, ws) {
  const { A, B, size } = combo;
  const led = sink.lastLed; if (!led || !ws) return null;
  const pairs = sink.pairs;
  const src = holderOf(rec.books, pairs, A); const dst = C.ASSETS[B];
  const pxA = xrpPrice(led, A, pairs); const pxB = xrpPrice(led, B, pairs);
  if (!src || !pxA || !pxB) return null;
  const destValue = Number((size / pxB).toPrecision(6));
  const t0 = Date.now();
  const r = await ws.request("ripple_path_find", {
    source_account: src, destination_account: dst.issuer, ledger_index: "validated",
    destination_amount: { currency: dst.currency, issuer: dst.issuer, value: String(destValue) },
    source_currencies: [{ currency: C.ASSETS[A].currency, issuer: C.ASSETS[A].issuer }],
  });
  const alts = (r.alternatives || []).map((a) => ({ v: Number(typeof a.source_amount === "object" ? a.source_amount.value : a.source_amount),
    hops: (a.paths_computed || []).map((p) => p.map((st) => (st.currency ? (st.currency === "XRP" ? "XRP" : st.currency.length > 3 ? "RLUSD" : st.currency) : "acct")).join(">")) }));
  const bestAlt = alts.filter((a) => a.v > 0).sort((x, y) => x.v - y.v)[0];
  const pfRate = bestAlt ? destValue / bestAlt.v : null;
  // book model at the same size (A sent ~ destValue / rate)
  const amtA = bestAlt ? bestAlt.v : destValue * (pxB / pxA);
  const tr = sink.scanner.tr;
  const outs = Object.fromEntries(ROUTES.map((x) => [x, route(led, pairs, tr, A, B, amtA, x)]));
  const avail = ROUTES.filter((x) => outs[x]);
  const bestR = avail.length ? avail.reduce((x, y) => (outs[y] > outs[x] ? y : x)) : null;
  const modelRate = bestR ? outs[bestR] / amtA : null;
  const directRate = outs.direct ? outs.direct / amtA : null;
  return { t: "pf", L: led.L, ts: new Date().toISOString(), A, B, size_xrp: size, src: src.slice(0, 8), ms: Date.now() - t0, n_alts: alts.length,
    pf_rate: pfRate ? Number(pfRate.toPrecision(7)) : null, path_hops: bestAlt ? bestAlt.hops : null,
    model_best_route: bestR, model_best_rate: modelRate ? Number(modelRate.toPrecision(7)) : null,
    pf_vs_model_bps: pfRate && modelRate ? Number(((pfRate / modelRate - 1) * 1e4).toFixed(2)) : null,
    pf_vs_direct_bps: pfRate && directRate ? Number(((pfRate / directRate - 1) * 1e4).toFixed(2)) : null,
    note: "destination = issuer of B (redeem): no B transfer fee on the last hop; source holder pays A's TransferRate" };
}

function pfCombos(pairs) {
  const out = [];
  for (const A of IOUS) for (const B of IOUS) if (A !== B && findPair(pairs, A, B)) for (const size of SIZES) out.push({ A, B, size });
  return out;
}

function dirBytes(d) { let n = 0; try { for (const f of fs.readdirSync(d)) n += fs.statSync(path.join(d, f)).size; } catch (_) { /* none */ } return n; }

async function main() {
  fs.mkdirSync(DIR, { recursive: true });
  const pairs = require("./recorder").pairsResolved(C.BRIDGE_PAIRS);
  const sink = new BridgeSink({ pairs });
  const log = (s) => process.stdout.write(`${new Date().toISOString()} ${s}\n`);
  const rec = new Recorder({ hosts: C.BRIDGE_WSS, pairs: C.BRIDGE_PAIRS, writer: sink, statusFile: path.join(DIR, "feed-status.json"), log });
  // Route optimizer + direct-book flow (router/). Verification: unsigned simulate over the simulate desk's guarded HTTPS Rpc.
  let router = null;
  if (process.env.BRIDGE_ROUTER !== "off") {
    const { RouterRunner } = require("./router/runner");
    const { Rpc } = require("./simulate");
    router = new RouterRunner({ pairs, dir: ROUTER_DIR, capMb: ROUTER_CAP_MB, kill: KILL, log, rpc: process.env.ROUTER_VERIFY === "off" ? null : new Rpc({ gapMs: Math.max(400, Number(process.env.ROUTER_GAP_MS || 500)) }) });
    sink.onLed = (led) => { router.tr = sink.scanner.tr; router.onLed(led); };
    const vt = setInterval(() => { router.verifyOnce().catch(() => {}); }, ROUTER_VERIFY_MS); vt.unref();
  }
  const combos = pfCombos(pairs); let ci = 0; let pfBackoffUntil = Date.now() + 60000; // let the book bootstrap finish first
  let pfWs = null; let pfHost = 0; let pfBusy = false;
  const pfSocket = async () => {
    if (pfWs && pfWs.ws && pfWs.ws.readyState === 1) return pfWs;
    for (let i = 0; i < PF_HOSTS.length; i += 1) {
      const url = PF_HOSTS[(pfHost + i) % PF_HOSTS.length];
      try { const w = new ReadOnlyWs(url, { timeoutMs: 40000 }); await w.connect(); w.on("error", () => {}); pfWs = w; pfHost = (pfHost + i) % PF_HOSTS.length; sink.pfHost = url; return w; } catch (e) { log(`path_find socket ${url}: ${e.message}`); }
    }
    return null;
  };
  // Gaps currently open get verified first (path_find on their first leg).
  const pfTimer = setInterval(async () => {
    if (pfBusy || fs.existsSync(KILL) || Date.now() < pfBackoffUntil || !sink.lastLed) return;
    pfBusy = true;
    let combo = null;
    for (const [k] of sink.scanner.active) { const m = /^H1\|(\w+)<>(\w+)\|(\d+)$/.exec(k); if (m && Math.random() < 0.5) { combo = { A: m[1], B: m[2], size: Number(m[3]) }; break; } }
    if (!combo) { combo = combos[ci % combos.length]; ci += 1; }
    try { const w = await pfSocket(); const row = await pathFindOnce(rec, sink, combo, w); if (row) { row.host = sink.pfHost; sink.writeRow(row); sink.pf.push(row); if (sink.pf.length > 5000) sink.pf.shift(); } }
    catch (e) {
      sink.counts.pf_err += 1; log(`path_find ${combo.A}>${combo.B} ${combo.size}: ${e.message}`);
      if (/tooBusy|slowDown|rate|limit|noNetwork|timeout|closed/i.test(e.message)) { pfBackoffUntil = Date.now() + 60000; if (pfWs) pfWs.close(); pfWs = null; pfHost += 1; }
    } finally { pfBusy = false; }
  }, PF_EVERY_MS);
  pfTimer.unref();
  const started = Date.now(); const bytes0 = dirBytes(DIR);
  const statusTimer = setInterval(() => {
    const s = sink.summary();
    const b = dirBytes(DIR);
    s.pid = process.pid; s.host = rec.host; s.paused = fs.existsSync(KILL); s.started = new Date(started).toISOString();
    s.bridge_dir_mb = +(b / 1048576).toFixed(2); s.mb_per_hour_compressed_and_raw = +(((b - bytes0) / 1048576) / Math.max((Date.now() - started) / 3600e3, 1 / 60)).toFixed(3);
    s.feed = { ledgers: rec.stats.ledgers, reconnects: rec.stats.reconnects, errors: rec.stats.errors, last_ledger: rec.lastLedger, recon: [rec.stats.recon_match, rec.stats.recon_checks] };
    if (router) { const rs = router.status(); s.router = { counts: rs.counts, rpc: rs.rpc, router_dir_mb: +(dirBytes(ROUTER_DIR) / 1048576).toFixed(2) }; try { fs.writeFileSync(path.join(ROUTER_DIR, "status.json.tmp"), JSON.stringify(Object.assign({ ts: new Date().toISOString(), pid: process.pid, label: "router: model + unsigned simulate only; nothing signed or submitted" }, rs), null, 1)); fs.renameSync(path.join(ROUTER_DIR, "status.json.tmp"), path.join(ROUTER_DIR, "status.json")); } catch (_) { /* ignore */ } }
    try { fs.writeFileSync(path.join(DIR, "summary.json.tmp"), JSON.stringify(s, null, 1)); fs.renameSync(path.join(DIR, "summary.json.tmp"), path.join(DIR, "summary.json")); } catch (_) { /* ignore */ }
  }, 30000);
  statusTimer.unref();
  log(`bridge scanner up: ${pairs.length} pairs, hosts ${C.BRIDGE_WSS.join(",")}, path_find every ${PF_EVERY_MS}ms, out ${DIR} cap ${CAP_MB}MB`);
  await rec.run();
}

if (require.main === module) {
  if (process.env.ALPHA_BRIDGE_RUN !== "yes") { process.stdout.write("bridge scanner is default-off; set ALPHA_BRIDGE_RUN=yes\n"); process.exit(0); }
  main().catch((e) => { process.stderr.write(`bridge fatal ${e.stack}\n`); process.exit(1); });
}

module.exports = { BridgeSink, holderOf, pathFindOnce, pfCombos, dustFilter };
