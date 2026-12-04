"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { swap } = require("./liquidity");
const { ammClobArb, cycles, triangle } = require("./detectors");
const bt = require("./backtest");
const L = require("./learn");
const { RotatingJsonl, readAll } = require("./store");

const PAIRS = [{ id: "XRP/RLUSD", base: "XRP", quote: "RLUSD" }, { id: "XRP/USD.BS", base: "XRP", quote: "USD_BS" }, { id: "RLUSD/USD.BS", base: "RLUSD", quote: "USD_BS" }];
function led(L, bids, asks, amm, extra) { return Object.assign({ L, rx: 1e12 + L * 4000, bk: { "XRP/RLUSD": { b: bids, a: asks } }, amm: { "XRP/RLUSD": amm }, cex: {}, txs: [] }, extra || {}); }

test("swap: CLOB only walks levels; AMM used only while its marginal rate beats the next level", () => {
  const l = led(1, [[0.79, 100, 1], [0.78, 100, 1]], [[0.80, 100, 1]], null);
  const r = swap(l, PAIRS[0], "XRP", 150, {});
  assert.ok(Math.abs(r.out - (100 * 0.79 + 50 * 0.78)) < 1e-9);
  const l2 = led(1, [[0.79, 100, 1]], [[0.80, 100, 1]], [1e6, 785000, 0]);
  const r2 = swap(l2, PAIRS[0], "XRP", 10, {});
  assert.ok(r2.clobIn === 10 && r2.ammIn === 0, "CLOB 0.79 beats AMM 0.785");
  const r3 = swap(l2, PAIRS[0], "XRP", 500, {});
  assert.ok(r3.ammIn > 0 && r3.clobIn === 100 && r3.unfilled < 1e-9);
});

test("transfer rate is charged on the IOU we send", () => {
  const l = led(1, [[0.79, 100, 1]], [[0.80, 1000, 1]], null);
  const a = swap(l, PAIRS[0], "RLUSD", 80, {}).out; const b = swap(l, PAIRS[0], "RLUSD", 80, { transferRate: { RLUSD: 1.01 } }).out;
  assert.ok(Math.abs(a / b - 1.01) < 1e-9);
});

test("AMM vs CLOB arb found when a resting bid sits above the AMM ask, sized against depth, net of fees", () => {
  const l = led(1, [[0.80, 500, 1]], [[0.81, 500, 1]], [1e6, 785000, 300]);
  const o = ammClobArb(l, PAIRS[0], { pairs: PAIRS, tr: { RLUSD: 1 } });
  assert.ok(o && o.dir === "buy_amm_sell_clob" && o.size_base > 0 && o.size_base <= 500 + 1e-6 && o.net_xrp > 0 && o.net_xrp < o.gross_xrp);
  const none = ammClobArb(led(1, [[0.784, 500, 1]], [[0.786, 500, 1]], [1e6, 785000, 300]), PAIRS[0], { pairs: PAIRS, tr: { RLUSD: 1 } });
  assert.strictEqual(none, null);
});

test("loops start at an IOU and a fair market loses fees around the loop", () => {
  const cyc = cycles(PAIRS);
  assert.ok(cyc.length >= 2 && cyc.every((c) => c[0] !== "XRP"));
  const l = { L: 1, rx: 1, cex: {}, txs: [], amm: {}, bk: { "XRP/RLUSD": { b: [[0.79, 1e5, 1]], a: [[0.791, 1e5, 1]] }, "XRP/USD.BS": { b: [[0.79, 1e5, 1]], a: [[0.791, 1e5, 1]] }, "RLUSD/USD.BS": { b: [[0.999, 1e5, 1]], a: [[1.001, 1e5, 1]] } } };
  for (const c of cyc) { const r = triangle(l, c, { pairs: PAIRS, tr: { RLUSD: 1, USD_BS: 1.0015 } }); assert.ok(r.quality < 1); }
});

test("passive MM backtest: fills only from flow priced through the quote, half weight in the landing ledger, queue at equal price", () => {
  const book = () => ({ b: [[0.784, 1000, 1]], a: [[0.786, 1000, 1]] });
  const ledgers = [];
  for (let i = 1; i <= 30; i += 1) {
    const l = { L: i, rx: 1e12 + i * 4000, bk: { "XRP/RLUSD": book() }, amm: {}, cex: {}, txs: [] };
    if (i === 5) l.txs.push({ ev: [["XRP/RLUSD", "a", "part", "rX", 1, 0.786, 900, 100, "i"]] }); // taker ate 100 XRP of asks at 0.786
    ledgers.push(l);
  }
  const r = bt.passiveMM(ledgers, { half_spread_bps: 5, size_xrp: 50, ref: "mid", requote_bps: 1000, ttl_ledgers: 1000 });
  assert.strictEqual(r.fills, 1); // our ask at 0.785393 < 0.786: hit first
  assert.ok(Math.abs(r.volume_xrp - 50) < 1e-9);
  const ff = bt.flowThrough(ledgers[4], "ask", 0.786, null);
  assert.deepStrictEqual([ff.better, ff.equal], [0, 100]);
});

test("learning: params stay in bounds and a worse next window rolls back", () => {
  const pol = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "policy", "alpha-learning.json"), "utf8"));
  const b = pol.targets.alpha_paper_mm.bounds;
  const c = L.clampParams({ half_spread_bps: 1, size_xrp: 99999, skew: 9 }, b);
  assert.deepStrictEqual([c.half_spread_bps, c.size_xrp, c.skew], [b.half_spread_bps[0], b.size_xrp[1], b.skew[1]]);
  assert.strictEqual(pol.targets.perps_sandbox_cells.auto_apply, false);
  assert.strictEqual(pol.targets.shadow_mm_hs_variants.auto_apply, false);
  const fake = { passiveMM: (ls, p) => ({ edge_vs_hold_xrp: p.half_spread_bps === 15 ? 1 : -1, max_drawdown_pct: 0, hours: 2, per_day_xrp: 0, fills: 1 }) };
  const ledgers = new Array(60).fill(0).map((_, i) => ({ L: i, rx: i }));
  const st = { current: { half_spread_bps: 20, skew: 0.5, size_xrp: 50, ref: "micro", requote_bps: 8, max_inv_xrp: 250, ttl_ledgers: 20 }, previous: { half_spread_bps: 15, skew: 0.5, size_xrp: 50, ref: "micro", requote_bps: 8, max_inv_xrp: 250, ttl_ledgers: 20 }, arms: {} };
  const res = L.learnStep(ledgers, ledgers, st, pol, fake);
  assert.strictEqual(res.change.action, "rollback");
  assert.strictEqual(res.state.current.half_spread_bps, 15);
});

test("mistakes: perps losses are tagged and collateral revaluation is excluded", () => {
  const acct = (eq, net, xrp) => ({ equity: eq, net, xrp, fees: 0, funding_paid: 0 });
  const rows = [
    { ts: "2026-12-01T00:00:00Z", cell: "TREND_2X", strategy: "trend", leverage: 2, market: { mark: 1, index: 1 }, account: acct(40, 10, 40), decision: "hold" },
    { ts: "2026-12-01T00:02:00Z", cell: "TREND_2X", strategy: "trend", leverage: 2, market: { mark: 0.995, index: 0.995 }, account: acct(40 - 0.1 - 40 * 0.005 * 0.9, 10, 40), decision: "hold", gap_seconds: 120 },
  ];
  const m = L.perpsMistakes(rows, { caps: { collateral_haircut: 0.9 }, interval_ms: 120000 });
  assert.strictEqual(m.length, 1); assert.strictEqual(m[0].cause, "signal_false_positive"); assert.ok(Math.abs(m[0].loss_xrp - 0.1) < 1e-6);
});

test("rotating store writes, gzips closed hours, and reads back in order", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alpha-"));
  let t = new Date("2026-12-04T10:10:00"); const w = new RotatingJsonl(dir, { prefix: "rec", now: () => t });
  w.write({ t: "led", L: 1 }); t = new Date("2026-12-04T11:10:00"); w.write({ t: "led", L: 2 }); w.close();
  assert.ok(fs.readdirSync(dir).some((f) => f.endsWith(".gz")));
  const got = []; readAll(dir, "rec", (r) => got.push(r.L)); assert.deepStrictEqual(got, [1, 2]);
});
