"use strict";

/**
 * Live router + direct-book flow, hosted inside the bridge scanner process (shares its validated L2/AMM view; no extra
 * ledger subscription). MAINNET READ-ONLY: model work is pure; verification uses unsigned `simulate` and
 * ripple_path_find over HTTPS:443 through the simulate desk's guarded Rpc (no sign/submit, no keys), throttled.
 *
 * Per ledger:   rank every combo (pair x size) -> winner; write "rw" rows on winner change, "rs" snapshots every N ledgers;
 *               direct-book consumption rows ("df").
 * Every VERIFY_MS: one combo -> simulate the top 1-3 distinct-tx routes + ripple_path_find (+ simulate its path);
 *               write "rv" rows (predicted vs simulated, gain vs pathfinder) and update calibration (router/calibration.json).
 * ALPHA-PAUSE stops verification and model work; the process stays up.
 */

const fs = require("node:fs");
const path = require("node:path");
const { RotatingJsonl } = require("../store");
const R = require("./routes");
const V = require("./verify");
const D = require("./directflow");

const sigf = (x, n) => (x === null || x === undefined || !Number.isFinite(x) ? null : Number(x.toPrecision(n || 6)));
/** Route kinds that produce the same unsigned tx (default path) collapse to one simulate call. */
const txClass = (kind) => (kind === "direct" || kind === "amm" || kind === "book" ? "default" : kind);

class RouterRunner {
  constructor(opts) {
    const o = opts || {};
    this.pairs = o.pairs; this.dir = o.dir; this.kill = o.kill; this.log = o.log || (() => {});
    this.tr = o.transferRate || {};
    this.out = o.out || new RotatingJsonl(this.dir, { prefix: "router", capMb: o.capMb || 120 });
    this.snapEvery = o.snapEvery || 15;
    this.hystBps = o.hystBps === undefined ? 1 : o.hystBps;
    this.combos = R.combos(this.pairs);
    this.winners = {}; this.lastRank = {}; this.prev = null; this.ledN = 0;
    this.calFile = path.join(this.dir, "calibration.json");
    this.cal = {}; try { this.cal = JSON.parse(fs.readFileSync(this.calFile, "utf8")); } catch (_) { /* fresh */ }
    this.rpc = o.rpc || null; this.ctx = null; this.ctxAt = 0; this.ctxEveryMs = o.ctxEveryMs || 30 * 60000;
    this.vi = 0; this.busy = false; this.backoffUntil = Date.now() + (o.warmupMs === undefined ? 90000 : o.warmupMs);
    this.counts = { led: 0, rw: 0, rs: 0, rv: 0, df: 0, verify_err: 0, model_ms: 0 };
    this.fairSamples = {}; this.recentChanges = [];
  }

  combosKey(c) { return `${c.A}>${c.B}|${c.size}`; }

  onLed(led) {
    if (this.kill && fs.existsSync(this.kill)) return;
    const t0 = Date.now();
    this.ledN += 1; this.counts.led += 1;
    const snap = this.ledN % this.snapEvery === 0;
    const ts = led.ts || (led.rx ? new Date(led.rx).toISOString() : new Date().toISOString());
    for (const c of this.combos) {
      const r = R.rank(led, this.pairs, this.tr, c.A, c.B, c.size, { cal: this.cal });
      if (!r || !r.best) continue;
      const k = this.combosKey(c);
      this.lastRank[k] = r;
      // hysteresis: the incumbent keeps the title unless the challenger beats it by > HYST_BPS (ties/noise are not changes)
      const prevW = this.winners[k]; let w = r.best.kind;
      if (prevW !== undefined && prevW !== w) { const inc = r._routes.find((x) => x.kind === prevW); if (inc && (r.best.out / inc.out_adj - 1) * 1e4 < this.hystBps) w = prevW; }
      if (prevW !== undefined && prevW !== w) {
        const row = { t: "rw", L: led.L, ts, A: c.A, B: c.B, size_xrp: c.size, from: prevW, to: w, best_vs_book_bps: r.best_vs_book_bps };
        this.out.write(row); this.counts.rw += 1; this.recentChanges.push(k); if (this.recentChanges.length > 50) this.recentChanges.shift();
      }
      this.winners[k] = w;
      if (snap) { this.out.write({ t: "rs", L: led.L, ts, A: c.A, B: c.B, size_xrp: c.size, best: w, model_top: r.best.kind, parts: r.best.parts ? r.best.parts.map((p) => [p.kind, +p.frac.toFixed(2)]) : undefined, out: sigf(r.best.out), amt_in: sigf(r.amt_in), best_vs_book_bps: r.best_vs_book_bps, best_vs_direct_bps: r.best_vs_direct_bps, loss_vs_fair_bps: r.loss_vs_fair_bps, top: r.top.slice(0, 3).map((x) => [x.kind, x.out]), n: r.n_routes }); this.counts.rs += 1; }
    }
    if (this.prev && led.L === this.prev.L + 1) for (const row of D.flowRows(led, this.prev, this.pairs, this.tr)) { if (!row.ts) row.ts = ts; this.out.write(row); this.counts.df += 1; }
    if (this.ledN % 15 === 0) D.fairSample(led, this.pairs, this.fairSamples);
    this.prev = led;
    this.counts.model_ms = Date.now() - t0;
  }

  /** Next combo to verify: recent winner changes first, else round robin. */
  nextCombo() {
    const k = this.recentChanges.shift();
    if (k) { const m = /^(\w+)>(\w+)\|(\d+)$/.exec(k); if (m) return { A: m[1], B: m[2], size: Number(m[3]) }; }
    const c = this.combos[this.vi % this.combos.length]; this.vi += 1; return c;
  }

  async verifyOnce() {
    if (!this.rpc || this.busy || (this.kill && fs.existsSync(this.kill)) || Date.now() < this.backoffUntil || !this.prev) return null;
    this.busy = true;
    const c = this.nextCombo();
    try {
      if (!this.ctx || Date.now() - this.ctxAt > this.ctxEveryMs) { this.ctx = await require("../simulate").discover(this.rpc, (s) => this.log(`router discover ${s}`)); this.ctxAt = Date.now();
        for (const side of ["src", "dst"]) for (const [k, a] of Object.entries(this.ctx[side])) if (this.bad && this.bad.has(a)) delete this.ctx[side][k]; }
      const r = this.lastRank[this.combosKey(c)]; if (!r) return null;
      const seen = new Set(); const cands = [];
      for (const x of r._routes) { const cl = txClass(x.kind); if (seen.has(cl)) continue; seen.add(cl); cands.push(x); if (cands.length >= 3) break; }
      const pxA = R.xrpPer(this.prev, this.pairs, c.A); const pxB = R.xrpPer(this.prev, this.pairs, c.B);
      const fairRate = pxA && pxB ? pxA / pxB : null;
      const sims = [];
      for (const x of cands) {
        const s = await V.simulateRoute(this.rpc, this.ctx, { A: c.A, B: c.B, kind: x.kind, amtIn: r.amt_in, predOut: x.out, fairRate });
        // calibration against the model re-priced at the amount the simulation actually spent (partial fills / funding)
        let pred = null;
        if (s.ok) {
          pred = x.kind.startsWith("split:") ? (s.spent / r.amt_in) * x.out : (() => { const p = R.priceRoute(this.prev, this.pairs, this.tr, x, s.spent); return p ? p.out : null; })();
          if (pred) R.calibrate(this.cal, R.calKey(c.A, c.B, x.kind), pred, s.delivered);
        }
        sims.push({ kind: x.kind, ok: s.ok, code: s.code, tainted: s.tainted, spent: sigf(s.spent), delivered: sigf(s.delivered), sim_rate: sigf(s.rate, 7), pred_out: sigf(pred), pred_err_bps: pred && s.ok ? sigf((s.delivered / pred - 1) * 1e4, 4) : null });
      }
      // tel* (e.g. telCAN_NOT_QUEUE: the public account has queued txs) is about the borrowed account, not the route:
      // swap that account out for another offer-free holder before the next round.
      if (sims.length && sims.every((x) => /^tel/.test(x.code || ""))) await this.replaceAccount(c.A, c.B);
      const best = cands[0];
      let pf = null;
      try { pf = await V.pathfinderSim(this.rpc, this.ctx, { A: c.A, B: c.B, predOut: best.out }); } catch (e) { pf = { ok: false, code: e.message.slice(0, 80) }; }
      const bestSim = sims.filter((s) => s.ok).sort((a, b) => b.sim_rate - a.sim_rate)[0];
      const row = { t: "rv", ts: new Date().toISOString(), L: this.prev.L, host: this.rpc.host, A: c.A, B: c.B, size_xrp: c.size, amt_in: sigf(r.amt_in), model_best: best.kind,
        sims, sim_best: bestSim ? bestSim.kind : null, model_pick_was_sim_best: bestSim ? bestSim.kind === best.kind : null,
        pf: { ok: pf.ok, code: pf.code, paths: pf.pf_paths, spent: sigf(pf.spent), delivered: sigf(pf.delivered), rate: sigf(pf.rate, 7) },
        gain_vs_pf_bps: bestSim && pf.ok ? sigf((bestSim.sim_rate / pf.rate - 1) * 1e4, 4) : null,
        model_pick_vs_pf_bps: sims[0] && sims[0].ok && pf.ok ? sigf((sims[0].sim_rate / pf.rate - 1) * 1e4, 4) : null,
        label: "unsigned simulate only; nothing signed or submitted" };
      this.out.write(row); this.counts.rv += 1;
      try { fs.writeFileSync(`${this.calFile}.tmp`, JSON.stringify(this.cal)); fs.renameSync(`${this.calFile}.tmp`, this.calFile); } catch (_) { /* ignore */ }
      return row;
    } catch (e) {
      this.counts.verify_err += 1; this.log(`router verify ${c.A}>${c.B} ${c.size}: ${e.message}`);
      if (/failedToForward|429|503|tooBusy|slowDown|timeout|abort|fetch failed/i.test(e.message)) { this.rpc.rotate(); this.backoffUntil = Date.now() + 60000; }
      this.out.write({ t: "rv_err", ts: new Date().toISOString(), A: c.A, B: c.B, size_xrp: c.size, msg: e.message.slice(0, 160) });
      return null;
    } finally { this.busy = false; }
  }

  async replaceAccount(A, B) {
    const acc = V.accountsFor(this.ctx, A, B); if (!acc) return;
    this.bad = this.bad || new Set(); this.bad.add(acc.src);
    const avoid = new Set([...this.bad, ...Object.values(this.ctx.src), ...Object.values(this.ctx.dst)]);
    const Sd = require("../simulate");
    if (A === "XRP") { const d = await Sd.cleanDest(this.rpc, B, 0, avoid); if (d) this.ctx.dst[B] = d.acct; else delete this.ctx.dst[B]; }
    else { const px = this.ctx.px && this.ctx.px[A]; const sN = await Sd.cleanSource(this.rpc, A, 250 * (px || 1) * 3, avoid); if (sN) this.ctx.src[A] = sN.acct; else delete this.ctx.src[A]; }
    this.counts.acct_swaps = (this.counts.acct_swaps || 0) + 1;
    this.log(`router: swapped account for ${A}>${B} after tel* result`);
  }

  status() {
    const cal = Object.entries(this.cal).map(([k, v]) => ({ k, factor: sigf(v.factor, 5), n: v.n, med_abs_err_bps: sigf(medianOf(v.abs_err_bps || []), 4) }));
    return { counts: this.counts, combos: this.combos.length, winners: this.winners, calibration: cal, parity_vol_daily_bps: D.parityVolHourly(this.fairSamples), rpc: this.rpc ? { host: this.rpc.host, calls: this.rpc.calls, errors: this.rpc.errors } : null };
  }
}

function medianOf(a) { const v = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y); if (!v.length) return null; const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; }

module.exports = { RouterRunner, txClass };
