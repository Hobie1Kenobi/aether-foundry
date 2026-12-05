"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fillQuotes, flowThrough, queueAhead } = require("./fill-l3");
const { stepLedger, loadFastRows, toScorecardRow, ID } = require("./fast");
const { loadPolicy } = require("./shadow");
const sim = require("./sim");

const POLICY = loadPolicy();
const cfg = Object.assign({ landing_weight: 0.5, cb_stale_ms: 5000, cb_dislocation_pull: 0.01, cb_dislocation_resume: 0.008, cb_basis_min: 10 }, POLICY.hs08cb || {});

function st(mid) {
  const vdef = POLICY.variants.find((v) => v.id === ID);
  return { variant: sim.newVariant(vdef, mid, POLICY, "2026-12-04T19:47:00.000Z"), cb_basis: [], pulled: false, last_ledger: 0 };
}

function input(over) {
  return Object.assign({
    L: 100, mid: 1.0, best_bid: 0.9995, best_ask: 1.0005, spread_bps: 10, ripple_time: 1000,
    bidLevels: [[0.9995, 100, 1]], askLevels: [[1.0005, 100, 1]], events: [], amm: [1e6, 1e6, 315], prevAmm: [1e6, 1e6, 315],
    cb: { mid: 1.0, age_ms: 80, source: "ws" }, now: Date.parse("2026-12-04T19:47:00.000Z"), gap: false, fee_drops: 12, paused: false,
  }, over || {});
}

test("L3 fill: trade-through hits us first; equal-price waits behind the queue; landing ledger is half-weighted", () => {
  const q = { side: "ask", price: 1.0, rem: 50, ahead: 80, placed_ledger: 10 };
  // landing ledger 11: 100 XRP eaten at 1.001 (through us) + 40 at 1.0 (equal). half weight.
  const f1 = fillQuotes([q], 11, [{ s: "a", op: "part", px: 1.001, d: 100 }, { s: "a", op: "part", px: 1.0, d: 40 }], null, null, 0.5);
  // avail = 100*0.5 + max(0, 40*0.5 - 80) = 50 + 0 = 50, fills all 50, ahead still 80-20=60
  assert.equal(f1.length, 1); assert.equal(f1[0].size, 50); assert.equal(q.rem, 0);
  const q2 = { side: "ask", price: 1.0, rem: 50, ahead: 10, placed_ledger: 10 };
  const f2 = fillQuotes([q2], 12, [{ s: "a", op: "part", px: 1.0, d: 30 }], null, null, 0.5);
  // later ledger, full weight: 30 equal, 10 ahead consumed, 20 fills
  assert.equal(f2[0].size, 20); assert.equal(q2.rem, 30); assert.equal(q2.ahead, 0);
  assert.deepEqual(flowThrough([], "bid", 0.99, [100, 100, 0], [110, 90.909, 0]).better > 0, true);
  assert.equal(queueAhead([[0.99, 12, 2], [0.98, 5, 1]], 0.99), 12);
});

test("stepLedger: quotes around the Coinbase-anchored mid after a basis warm-up", () => {
  const state = st(1.0);
  let last;
  // 10 ticks at CB=0.98, DEX=1.0 to warm the basis (min 10), still quoting dex mid
  for (let i = 0; i < 10; i += 1) {
    last = stepLedger(state, input({ L: 100 + i, now: Date.parse("2026-12-04T19:47:00.000Z") + i * 4000, cb: { mid: 0.98, age_ms: 50, source: "ws" } }), POLICY, cfg);
  }
  assert.equal(last.ref, "coinbase");
  assert.ok(Math.abs(last.anc - 1.0) < 1e-5, "anchor = CB x basis ≈ DEX mid while they agree");
  assert.ok((last.q || []).length > 0, "quotes are already live from the warm-up");
  assert.equal(last.orders_placed, 0);
  // Coinbase jumps ~1% (0.98 -> 0.99): anchor moves up, quotes follow it, still post-only
  last = stepLedger(state, input({ L: 111, now: Date.parse("2026-12-04T19:47:44.000Z"), cb: { mid: 0.99, age_ms: 40, source: "ws" } }), POLICY, cfg);
  assert.ok(last.anc > 1.005);
  assert.ok((last.q || []).every((q) => q[0] !== "b" || q[1] < 1.0005), "post-only");
});

test("stepLedger: stale Coinbase or a dislocation past the limit pulls quotes; SHADOW-PAUSE does too", () => {
  const state = st(1.0);
  for (let i = 0; i < 10; i += 1) stepLedger(state, input({ L: 100 + i, cb: { mid: 1.0, age_ms: 40, source: "ws" } }), POLICY, cfg);
  assert.ok(state.variant.quotes.length > 0);
  const stale = stepLedger(state, input({ L: 111, cb: { mid: 1.0, age_ms: 8000, source: "ws" } }), POLICY, cfg);
  assert.equal(stale.d, "pulled");
  assert.match(stale.reason, /stale/);
  assert.equal((stale.q || []).length, 0);
  // resume with fresh CB
  const back = stepLedger(state, input({ L: 112, cb: { mid: 1.0, age_ms: 30, source: "ws" } }), POLICY, cfg);
  assert.equal(back.d, "q");
  // dislocation: CB mid jumps so far the basis-adjusted anchor is >1% from DEX mid.
  // Force a fat basis then a huge CB jump... easier: feed cb mid far from dex after basis of 1.
  state.cb_basis = new Array(15).fill(1);
  const dis = stepLedger(state, input({ L: 113, mid: 1.0, cb: { mid: 1.02, age_ms: 20, source: "ws" } }), POLICY, cfg);
  assert.equal(dis.d, "pulled");
  assert.match(dis.reason, /dislocation/);
  const paused = stepLedger(state, input({ L: 114, paused: true }), POLICY, cfg);
  assert.equal(paused.d, "paused");
  assert.equal((paused.q || []).length, 0);
  const gapped = stepLedger(st(1.0), input({ L: 200, gap: true, cb: { mid: 1.0, age_ms: 20, source: "ws" } }), POLICY, cfg);
  assert.equal(gapped.d, "gap");
  const idle = stepLedger(st(1.0), input({ L: 201, cb: { mid: 1.0, age_ms: 8000, source: "rest", ws_idle_ms: 12000 } }), POLICY, cfg);
  assert.equal(idle.d, "pulled");
  assert.match(idle.reason, /ws_idle_ms=12000/);
  assert.equal(idle.ws_idle, 12000);
});

test("stepLedger: a through-price fill on the landing ledger is journaled and updates equity", () => {
  const state = st(1.0);
  state.cb_basis = new Array(15).fill(1);
  const placed = stepLedger(state, input({ L: 100, cb: { mid: 1.0, age_ms: 20, source: "ws" } }), POLICY, cfg);
  assert.equal(placed.d, "q");
  const ask = (state.variant.quotes.find((q) => q.side === "ask") || {});
  const nxt = stepLedger(state, input({
    L: 101, cb: { mid: 1.0, age_ms: 20, source: "ws" },
    events: [{ s: "a", op: "part", px: ask.price + 0.0002, d: 40 }],
  }), POLICY, cfg);
  assert.ok(nxt.fills.length >= 1, "landing-ledger fill (half weight) should land");
  assert.ok(nxt.fill_n >= 1);
  assert.ok(nxt.eq !== 1000);
});

test("compact journal rows round-trip through the scorecard adapter", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hs08cb-"));
  const { RotatingJsonl } = require("../alpha/store");
  const w = new RotatingJsonl(dir, { prefix: "hs08cb", now: () => new Date("2026-12-04T13:50:00-06:00") });
  const state = st(1.0);
  state.cb_basis = new Array(15).fill(1);
  const row = stepLedger(state, input({ L: 50, cb: { mid: 1.0, age_ms: 15, source: "ws" }, now: Date.parse("2026-12-04T19:50:00.000Z") }), POLICY, cfg);
  w.write(row); w.close();
  const rows = loadFastRows(dir, "hs08cb");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].decision, "simulated");
  assert.equal(rows[0].variants[0].id, ID);
  assert.equal(toScorecardRow(row).variants[0].coinbase_age_ms, 15);
});
