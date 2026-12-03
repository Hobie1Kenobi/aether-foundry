"use strict";

// Outage / dislocation / inventory guards for the perps PRACTICE SANDBOX (test XRP, fake clients, no network).
// Replays the Dec 2-3 2026 incident: XRPL Labs 502 -> "refused: network" ticks -> mark stuck above a falling index at resume.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const risk = require("./risk");
const supervisor = require("./supervisor");
const scorecard = require("./scorecard");
const scorer = require("./scorer");
const mm = require("./strategies/mm");

const POLICY_FILE = path.join(__dirname, "..", "..", "policy", "perps-sandbox.json");
function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), "perps-outage-")); }
function policyCopy(dir) {
  const p = JSON.parse(fs.readFileSync(POLICY_FILE, "utf8"));
  Object.assign(p, { journal: path.join(dir, "journal.jsonl"), state_dir: path.join(dir, "state"), scorecard_dir: path.join(dir, "cards"), kill_file: path.join(dir, "PERP-PAUSE"), engine_events: path.join(dir, "events.jsonl") });
  return p;
}

/** Fake orchestrator client: tracks resting quotes, orders and a mutable account. */
function fakeClient(address, acct) {
  const c = {
    address, resting: [], orders: [], cancels: 0, acct,
    async balance() { return { status: 200, ok: true, body: { data: Object.assign({ positions: [] }, c.acct) } }; },
    async order(o) { c.orders.push(o); if (o.tif === "gtc") c.resting.push(o); return { status: 200, ok: true, body: { status: "success", order_status: o.tif === "gtc" ? "Open" : "Filled", order_id: c.orders.length, filled: "0", trades: [] } }; },
    async cancelAll() { c.cancels += 1; c.resting = []; return { status: 200, ok: true, body: {} }; },
    async openOrders() { return { status: 200, ok: true, body: { orders: c.resting } }; },
  };
  return c;
}
const acctOf = (equity, net) => ({ equity: String(equity), available_margin: String(equity * 0.8), used_margin: "1", xrp_balance: "50", positions: net ? [{ side: net > 0 ? "long" : "short", size: String(Math.abs(net)) }] : [] });

/** One world: switchable XRPL RPC, engine mark/index, three MM cells + their book. */
function world({ net10 = 0, equity = 90, policyEdit } = {}) {
  const dir = tmpdir();
  const policy = policyCopy(dir);
  if (policyEdit) policyEdit(policy);
  const w = { dir, policy, rpcUp: true, mark: 0.9365, index: 0.9365, clockMs: Date.parse("2026-12-03T00:00:00Z"), book: { bids: [["0.9360", "1000"]], asks: [["0.9370", "1000"]] } };
  w.clients = { MM_2X: fakeClient("rMM2", acctOf(59, 0)), MM_5X: fakeClient("rMM5", acctOf(78, 0)), MM_10X: fakeClient("rMM10", acctOf(equity, net10)) };
  w.fetch = (url, opts) => {
    if (opts && opts.method === "POST") { if (!w.rpcUp) return Promise.reject(new Error("502 Bad Gateway")); return Promise.resolve({ json: async () => ({ result: { info: { network_id: 1 } } }) }); }
    return Promise.resolve({ json: async () => ({ mark_price: String(w.mark), index_price: String(w.index), price_timestamp: Math.floor(w.clockMs / 1000) }) });
  };
  w.pub = { orderbook: async () => ({ body: w.book }) };
  w.ctx = supervisor.buildContext({}, { policy, clients: w.clients, publicClient: w.pub, fetch: w.fetch, clock: () => new Date(w.clockMs), scoring: false });
  w.tick = async () => { const rows = await supervisor.tick(w.ctx); w.clockMs += 120000; return rows; };
  w.mmRows = (rows) => rows.filter((r) => r.cell && r.cell.startsWith("MM_"));
  return w;
}
const quotesOf = (c) => c.resting.filter((o) => o.leg === "quote" || o.leg === "quote-reduce");

test("replay Dec 2-3: refused ticks cancel all resting MM quotes; resume stays paused until |mark-index| <= 1%, then quotes around the index", async () => {
  const w = world();
  w.mark = 0.9365; w.index = 0.9365;
  for (let i = 0; i < 6; i++) await w.tick(); // build index/mark history (5-tick lookback)
  for (const c of Object.values(w.clients)) assert.ok(quotesOf(c).length > 0, "healthy: MM cells have resting quotes");
  const cancelsBefore = w.clients.MM_10X.cancels;

  // --- XRPL Labs 502 for 13 ticks: every tick refused, quotes pulled on the first and kept pulled
  w.rpcUp = false;
  const refused = [];
  for (let i = 0; i < 13; i++) refused.push(...(await w.tick()));
  assert.equal(refused.length, 13);
  assert.ok(refused.every((r) => r.decision === "refused: network"));
  assert.deepEqual(refused[0].mm_quotes_cancelled, { cells: 3, errors: 0 }, "all 3 MM cells cancelled on the first refused tick");
  assert.ok(w.clients.MM_10X.cancels > cancelsBefore);
  for (const c of Object.values(w.clients)) assert.equal(quotesOf(c).length, 0, "no resting MM quotes during the outage");
  assert.equal(refused[12].outage_since, refused[0].outage_since);
  assert.equal(w.ctx.state.outage.ticks, 13);

  // --- Labs back, but the engine mark is still the stale mid (0.9365) while the index fell to 0.8735 (7.2%)
  w.rpcUp = true; w.mark = 0.9365; w.index = 0.8735;
  const resume = await w.tick();
  const mmr = w.mmRows(resume);
  assert.equal(mmr.length, 3);
  for (const r of mmr) { assert.match(r.decision, /^mm paused: \|mark-index\| 7\.\d+%/); assert.deepEqual(r.orders, []); assert.ok(r.resumed_after_outage && r.resumed_after_outage.ticks === 13); }
  for (const c of Object.values(w.clients)) assert.equal(quotesOf(c).length, 0, "no quotes at resume while dislocated");
  assert.equal(resume.find((r) => r.cell === "TREND_2X"), undefined); // only MM clients exist in this world
  assert.equal(mmr[0].market.mark, 0.9365, "journal keeps the raw engine mark");
  assert.equal(mmr[0].market.mark_used, 0.8735, "supervisor decided on the index while dislocated");

  // --- still 1.4% apart: hysteresis keeps it paused (resume level is 1%)
  w.mark = 0.8858; w.index = 0.8735;
  assert.match(w.mmRows(await w.tick())[0].decision, /^mm paused/);
  // --- within 1%: quotes again, centred on the index
  w.mark = 0.8780; w.index = 0.8735;
  const back = w.mmRows(await w.tick());
  for (const r of back) assert.match(r.decision, /^requoted/);
  const q = quotesOf(w.clients.MM_5X);
  assert.ok(q.length >= 2 && q.every((o) => Math.abs(o.price - 0.8735) / 0.8735 < 0.02), `quotes around the index: ${q.map((o) => o.price)}`);
});

test("gate: 1-2% dislocation widens spreads, >2% pauses, index running 3%+ while the mark does not follow pauses", async () => {
  const caps = policyCopy(tmpdir()).caps;
  const g = (mark, index, extra) => risk.mmGate(Object.assign({ mark, index, indexHist: [], markHist: [], prev: null, caps }, extra));
  assert.deepEqual([g(1.004, 1).paused, g(1.004, 1).widen], [false, 1]);
  assert.deepEqual([g(1.015, 1).paused, g(1.015, 1).widen], [false, 2], "1.5% dislocation -> widen x2");
  assert.equal(g(1.015, 1).mark, 1, "index used as mark while dislocated");
  assert.equal(g(1.025, 1).paused, true);
  assert.equal(g(1.015, 1, { prev: { paused: true } }).paused, true, "hysteresis: stays paused above the 1% resume level");
  assert.equal(g(1.005, 1, { prev: { paused: true } }).paused, false);
  const hist = (a, b) => Array.from({ length: 5 }, (_, i) => a + ((b - a) * i) / 4);
  const run = g(1.0, 0.96, { indexHist: hist(1.0, 0.99), markHist: [1, 1, 1, 1, 1] });
  assert.equal(run.paused, true, "index -4% in 5 ticks, mark flat: pause");
  assert.match(run.reason, /index moved -4\.00% in 5 ticks, mark 0\.00%/);
  assert.equal(g(0.96, 0.96, { indexHist: Array(5).fill(1.0), markHist: Array(5).fill(1.0) }).paused, false, "mark followed the index: no pause");
  // widened quotes are really wider
  const base = mm.decide({ cell: { leverage: 5 }, params: undefined, market: { index: 1, mark: 1 }, budget: { notional: 200 }, account: { netSize: 0 } });
  const wide = mm.decide({ cell: { leverage: 5 }, params: undefined, market: { index: 1, mark: 1 }, budget: { notional: 200 }, account: { netSize: 0 }, limits: { spread_mult: 2 } });
  assert.ok(wide.quotes[0].price < base.quotes[0].price && wide.quotes[1].price > base.quotes[1].price);
});

test("stale engine price timestamp: tick is degraded, all MM quotes cancelled, journalled as unhealthy", async () => {
  const w = world();
  await w.tick();
  assert.ok(quotesOf(w.clients.MM_5X).length > 0);
  w.fetch = (url, opts) => (opts && opts.method === "POST"
    ? Promise.resolve({ json: async () => ({ result: { info: { network_id: 1 } } }) })
    : Promise.resolve({ json: async () => ({ mark_price: "0.9", index_price: "0.9", price_timestamp: Math.floor(w.clockMs / 1000) - 3600 }) }));
  w.ctx.fetch = w.fetch;
  const rows = await w.tick();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].decision, "degraded: stale price");
  assert.ok(rows[0].price_age_s >= 3600);
  assert.equal(quotesOf(w.clients.MM_5X).length, 0);
});

test("daily order cap on an MM cell cancels quotes AND flattens the open position (reduce orders bypass the cap)", async () => {
  const w = world({ net10: 60 }); // MM_10X long 60 XRP
  w.mark = 0.9365; w.index = 0.9365;
  const day = risk.ctDay(new Date(w.clockMs));
  w.ctx.state.cells.MM_10X = { peak: 0, day, orders_today: 800, paused: false, quote_ref: null, quote_net: null };
  w.clients.MM_10X.resting.push({ side: "long", size: 5, price: 0.93, leverage: 10, tif: "gtc", leg: "quote" });
  const rows = await w.tick();
  const r = rows.find((x) => x.cell === "MM_10X");
  assert.equal(r.decision, "daily order cap reached: flattened");
  assert.equal(r.orders.length, 1);
  assert.deepEqual([r.orders[0].leg, r.orders[0].side, r.orders[0].size, r.orders[0].leverage, r.orders[0].tif], ["flatten", "short", 60, 20, "ioc"]);
  assert.equal(w.clients.MM_10X.resting.length, 0, "resting quote cancelled");
  // switch off -> old behaviour (cancel only)
  const w2 = world({ net10: 60, policyEdit: (p) => { p.caps.mm_flatten_on_daily_cap = false; } });
  w2.ctx.state.cells.MM_10X = { peak: 0, day, orders_today: 800, paused: false, quote_ref: null, quote_net: null };
  const r2 = (await w2.tick()).find((x) => x.cell === "MM_10X");
  assert.equal(r2.decision, "daily order cap reached"); assert.equal(r2.orders.length, 0);
});

test("inventory cap: net position limited to equity x factor (10x tighter); over the cap by >25% -> reduce back to the cap", async () => {
  const caps = policyCopy(tmpdir()).caps;
  assert.deepEqual(caps.mm_inventory_cap_equity, { 2: 1.0, 5: 0.75, 10: 0.5 });
  assert.equal(risk.mmInventoryCap({ leverage: 10 }, 90, { caps }), 45);
  const ref = 0.8735; const equity = 90; const cap = 45;
  const budget = { notional: equity * 10 * 0.8 }; // 720: far above the cap
  const sumSize = (qs, side) => qs.filter((q) => q.side === side).reduce((a, q) => a + q.size, 0);
  for (const net of [0, 20, 51, -30]) {
    const d = mm.decide({ cell: { leverage: 10 }, params: undefined, market: { index: ref, mark: ref }, budget, account: { netSize: net }, limits: { inventory_cap: cap } });
    const maxLong = net + sumSize(d.quotes, "long"); const maxShort = net - sumSize(d.quotes, "short");
    assert.ok(maxLong * ref <= cap + 1e-6, `net ${net}: all bids filling gives ${(maxLong * ref).toFixed(2)} <= ${cap}`);
    assert.ok(-maxShort * ref <= cap + 1e-6, `net ${net}: all asks filling gives ${(-maxShort * ref).toFixed(2)} <= ${cap}`);
  }
  const atCap = mm.decide({ cell: { leverage: 10 }, params: undefined, market: { index: ref, mark: ref }, budget, account: { netSize: cap / ref }, limits: { inventory_cap: cap } });
  assert.equal(atCap.quotes.filter((q) => q.side === "long").length, 0, "at the cap only the reducing side quotes");
  // skew: at full long inventory the ask is shaded down by a full half-spread vs flat
  const flat = mm.decide({ cell: { leverage: 10 }, params: { inventory_skew: 1.0 }, market: { index: 1, mark: 1 }, budget, account: { netSize: 0 }, limits: { inventory_cap: cap } });
  const full = mm.decide({ cell: { leverage: 10 }, params: { inventory_skew: 1.0 }, market: { index: 1, mark: 1 }, budget, account: { netSize: cap }, limits: { inventory_cap: cap } });
  assert.ok(Math.abs((flat.quotes.find((q) => q.side === "short").price - full.quotes.find((q) => q.side === "short").price) - 0.002) < 1e-4);

  // supervisor path: MM_10X long 64.9 XRP (56.7 notional > 1.25 x 45) with liquidity to hit -> IOC reduce to the cap
  const w = world({ net10: 64.918896, equity });
  w.mark = ref; w.index = ref; w.book = { bids: [["0.8730", "1000"]], asks: [["0.8740", "1000"]] };
  const r = (await w.tick()).find((x) => x.cell === "MM_10X");
  assert.equal(r.decision, "inventory cap: reduced");
  const o = r.orders[0];
  assert.deepEqual([o.side, o.tif, o.leg, o.leverage], ["short", "ioc", "reduce", 20]);
  assert.ok(Math.abs((64.918896 - o.size) * ref - cap) < 0.05, `reduces ${o.size} XRP down to cap ${cap}`);
  assert.equal(w.clients.MM_10X.resting.length, 0, "quotes cancelled; requoted next tick");
});

test("scorecard: coverage counts the whole window (leading gap + refused ticks); Dec 2-3 shape gives ~14%, not 98%; no literal ${haircutNote}", () => {
  const dir = tmpdir(); const policy = policyCopy(dir);
  const from = Date.parse("2026-12-03T01:00:00Z"); const to = Date.parse("2026-12-03T13:31:30.667Z");
  const rows = [];
  const acct = { equity: 50, net: 0, xrp: 50, used: 0, upnl: 0, realized: 0, fees: 0, funding_paid: 0, positions: 0 };
  for (let t = from; t < Date.parse("2026-12-03T11:44:00Z"); t += 120000) rows.push({ ts: new Date(t).toISOString(), decision: "refused: network" });
  for (let i = 0; i < 51; i++) rows.push({ ts: new Date(Date.parse("2026-12-03T11:44:06Z") + i * 120000).toISOString(), cell: "MM_10X", address: "rA", account: acct, market: { mark: 0.9, index: 0.9 }, orders: [], decision: "requoted" });
  const card = scorecard.buildScorecard(policy, rows, [], from, to, { nowMs: to });
  assert.equal(card.gaps.ticks, 51);
  assert.ok(card.gaps.coverage > 0.13 && card.gaps.coverage < 0.15, `coverage ${card.gaps.coverage}`);
  assert.equal(card.gaps.coverage_span, 1, "old in-span number is kept for reference");
  assert.ok(card.gaps.leading_gap_h > 10.7 && card.gaps.refused_ticks > 290);
  const md = scorecard.toMarkdown(card);
  assert.ok(!md.includes("${haircutNote}"), "no literal placeholder");
  assert.match(md, /haircut 0\.9\)/);
  assert.match(md, /tick coverage 13\.\d%/);
});

test("policy validation accepts the new caps and rejects unsafe ones", () => {
  const p = policyCopy(tmpdir());
  assert.equal(risk.validatePolicy(p), true);
  const bad = JSON.parse(JSON.stringify(p)); bad.caps.mm_pause_dislocation = 0.001;
  assert.throws(() => risk.validatePolicy(bad), /mm_pause_dislocation/);
  const bad2 = JSON.parse(JSON.stringify(p)); bad2.caps.drawdown_flatten_pause = 0.4;
  assert.throws(() => risk.validatePolicy(bad2), /drawdown_flatten_pause/);
});
