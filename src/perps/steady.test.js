"use strict";

// Steady ticks (wall-clock deadlines, gap_seconds, single catch-up), MM free-margin quote sizing,
// and the window scorecard. Pure / fake clients only: no network, no engine, no seeds.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const risk = require("./risk");
const supervisor = require("./supervisor");
const scorecard = require("./scorecard");
const scorer = require("./scorer");

const POLICY_FILE = path.join(__dirname, "..", "..", "policy", "perps-sandbox.json");
function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), "perps-steady-")); }
function policyCopy(dir) {
  const p = JSON.parse(fs.readFileSync(POLICY_FILE, "utf8"));
  Object.assign(p, { journal: path.join(dir, "journal.jsonl"), state_dir: path.join(dir, "state"), scorecard_dir: path.join(dir, "cards"), kill_file: path.join(dir, "PERP-PAUSE"), engine_events: path.join(dir, "events.jsonl") });
  return p;
}
const testnetFetch = (url, opts) => {
  if (opts && opts.method === "POST") return Promise.resolve({ json: async () => ({ result: { info: { network_id: 1 } } }) });
  return Promise.resolve({ json: async () => ({ mark_price: "1.0", index_price: "1.0", price_timestamp: 1 }) });
};
const pub = { orderbook: async () => ({ body: { bids: [["0.9990", "1000"]], asks: [["1.0010", "1000"]] } }) };

/** Fake orchestrator that enforces reserve-at-placement exactly like trading.rs (size x price / lev vs free). */
function reservingClient(address, account) {
  return {
    address, resting: [], orders: [],
    async balance() { return { status: 200, ok: true, body: { data: Object.assign({ positions: [] }, account) } }; },
    async order(o) {
      this.orders.push(o);
      const reserved = this.resting.reduce((a, r) => a + (r.size * r.price) / r.leverage, 0);
      const required = (o.size * o.price) / o.leverage;
      const free = Number(account.available_margin) - reserved;
      if (free < required) return { status: 400, ok: false, body: { status: "error", message: `insufficient margin: free=${free} required~=${required}` } };
      this.resting.push(o);
      return { status: 200, ok: true, body: { status: "success", order_status: "Open", order_id: this.orders.length, filled: "0", trades: [] } };
    },
    async cancelAll() { this.resting = []; return { status: 200, ok: true, body: {} }; },
    async openOrders() { return { status: 200, ok: true, body: { orders: this.resting } }; },
  };
}

test("planNextDeadline: on schedule keeps cadence; behind schedule runs once now and re-anchors (no replay)", () => {
  assert.deepEqual(supervisor.planNextDeadline(0, 500, 120000), { next: 120000, skipped: 0 });
  assert.deepEqual(supervisor.planNextDeadline(0, 120400, 120000), { next: 120400, skipped: 0 }, "slight overrun -> immediately, nothing skipped");
  assert.deepEqual(supervisor.planNextDeadline(0, 1475000, 120000), { next: 1475000, skipped: 11 }, "24.6 min freeze -> one tick now, 11 dropped");
  assert.deepEqual(supervisor.planNextDeadline(0, 291500, 120000, 291000), { next: 411000, skipped: 2 }, "tick started late (frozen in sleep) was the catch-up -> next is a full interval later");
  assert.deepEqual(supervisor.planNextDeadline(0, 215000, 120000, 209000), { next: 329000, skipped: 1 }, "late by less than an interval still re-anchors (no 31 s follow-up tick)");
  assert.deepEqual(supervisor.planNextDeadline(0, 3500, 120000, 3000), { next: 120000, skipped: 0 }, "a few seconds late keeps the grid");
});

test("main loop: wall-clock deadlines; a frozen host yields one catch-up tick, gap logged, gap_seconds journalled", async () => {
  const dir = tmpdir();
  const policy = policyCopy(dir);
  let wall = Date.parse("2026-11-30T08:00:00Z"); let mono = 0;
  const freezeAfterTick = 3; const freezeMs = 1475000;
  const client = reservingClient("rMM10", { equity: "35", available_margin: "20", used_margin: "15", xrp_balance: "40" });
  let ticks = 0; let stop;
  const out = [];
  const opts = {
    env: { FOUNDRY_PERPS_SUPERVISOR: "yes" }, policy, clients: { MM_10X: client }, publicClient: pub, fetch: testnetFetch, scoring: false,
    clock: () => new Date(wall), monoNow: () => mono, wallNow: () => wall,
    sleep: async (ms) => { wall += ms; mono += ms; },
    stdout: (s) => { out.push(s); if (/^\d{4}-.*MM_10X:/.test(s)) { ticks += 1; wall += 400; mono += 400; if (ticks === freezeAfterTick) wall += freezeMs; if (ticks >= 6) stop(); } },
    stop: (fn) => { stop = fn; },
  };
  assert.equal(await supervisor.main([], opts), 0);
  const rows = scorer.readJsonl(policy.journal).filter((r) => r.cell === "MM_10X");
  assert.equal(rows.length, 6, "exactly one catch-up tick after the freeze, no replay of the 11 missed ticks");
  assert.equal(rows[0].gap_seconds, null);
  for (const i of [1, 2, 4, 5]) assert.ok(Math.abs(rows[i].gap_seconds - 120) < 1, `steady 120s cadence (tick duration does not accumulate): ${rows[i].gap_seconds}`);
  assert.ok(rows[3].gap_seconds > 1470, "gap recorded on the catch-up row");
  assert.ok(rows[3].mono_gap_seconds < 130, "monotonic clock did not see the freeze -> host pause, not loop drift");
  assert.equal(rows[3].missed_ticks, 11);
  assert.ok(rows.every((r) => "gap_seconds" in r && "mono_gap_seconds" in r && r.sandbox === true));
  assert.equal(out.filter((s) => /gap: .*catch-up tick, nothing replayed/.test(s)).length, 1);
  const state = JSON.parse(fs.readFileSync(path.join(policy.state_dir, "supervisor-state.json"), "utf8"));
  assert.equal(state.last_tick_at, rows[5].ts, "last tick persisted so the first tick after a restart also reports its gap");
});

test("fitQuotesToMargin: total reservation stays within free x (1 - buffer); reduce quotes first; tiny quotes dropped", () => {
  const quotes = [
    { side: "long", price: 0.95, size: 73.5, reduces: true }, { side: "short", price: 0.96, size: 42.7, reduces: false },
    { side: "long", price: 0.94, size: 73.5, reduces: true }, { side: "short", price: 0.97, size: 42.7, reduces: false },
  ];
  const args = { free: 10, buffer: 0.2, minSize: 1, cellLeverage: 10, reduceLeverage: 20 };
  const fit = risk.fitQuotesToMargin(quotes, args);
  const req = (q) => (q.size * q.price) / (q.reduces ? 20 : 10);
  assert.ok(fit.quotes.reduce((a, q) => a + req(q), 0) <= 10 * 0.8 + 1e-9);
  assert.ok(fit.quotes.some((q) => !q.reduces && q.scaled), "opening quotes share the remainder");
  assert.equal(fit.quotes.filter((q) => q.reduces).length, 2);
  assert.ok(fit.quotes.filter((q) => q.reduces).every((q) => q.size === 73.5), "reduces fully funded first");
  const tiny = risk.fitQuotesToMargin(quotes, Object.assign({}, args, { free: 0.3 }));
  assert.ok(tiny.quotes.every((q) => q.size >= 1));
  assert.ok(tiny.quotes.reduce((a, q) => a + req(q), 0) <= 0.3 * 0.98 + 1e-9, "reduces may use free x (1 - reduce buffer)");
  assert.ok(tiny.quotes.every((q) => q.reduces), "opening quotes get nothing once reduces used the opening budget");
  assert.equal(risk.fitQuotesToMargin(quotes, Object.assign({}, args, { free: 0.01 })).quotes.length, 0);
  assert.equal(risk.fitQuotesToMargin(quotes, Object.assign({}, args, { free: 1000 })).quotes.every((q) => !q.scaled), true, "ample margin -> unchanged");
  // margin-starved short (the live MM_10X case: free 0.0496): reduce bids still fit at the minimum so it can unwind
  const starved = risk.fitQuotesToMargin([{ side: "long", price: 0.93, size: 60, reduces: true }, { side: "long", price: 0.925, size: 60, reduces: true }, { side: "short", price: 0.94, size: 30, reduces: false }],
    Object.assign({}, args, { free: 0.04955923, reduceBuffer: 0.02 }));
  assert.equal(starved.quotes.length, 1);
  assert.deepEqual([starved.quotes[0].side, starved.quotes[0].size, starved.quotes[0].reduces], ["long", 1, true]);
  assert.ok(starved.required <= 0.04955923 * 0.98 + 1e-12);
  const bad = JSON.parse(fs.readFileSync(POLICY_FILE, "utf8")); bad.caps.mm_free_margin_buffer = 0;
  assert.throws(() => risk.validatePolicy(bad), /mm_free_margin_buffer/);
});

test("MM cell under the orchestrator's reservation rule: no rejected quotes even with little free margin", async () => {
  for (const avail of ["0.0496", "0.31", "1.3", "7.17", "60"]) {
    const dir = tmpdir();
    const policy = policyCopy(dir);
    const client = reservingClient("rMM10", { equity: "35.5", available_margin: avail, used_margin: "30", xrp_balance: "40", unrealized_pnl: "0" });
    const ctx = supervisor.buildContext({}, { policy, clients: { MM_10X: client }, publicClient: pub, fetch: testnetFetch, scoring: false });
    const [row] = await supervisor.tick(ctx);
    assert.equal(row.orders.filter((o) => o.status === "rejected").length, 0, `no rejections at available=${avail}`);
    assert.ok(row.margin && row.margin.required <= row.margin.budget + 1e-9);
    assert.match(row.decision, /requoted|no quotes/);
    assert.ok("gap_seconds" in row);
  }
});

test("scorecard: per-cell metrics net of deposits, ranks, strategy totals, gap stats, capped proposal only, label everywhere", () => {
  const policy = JSON.parse(fs.readFileSync(POLICY_FILE, "utf8"));
  const t0 = Date.parse("2026-11-30T01:00:00Z");
  const rows = []; const ev = [];
  const acct = (equity, xrp, extra) => Object.assign({ equity, xrp, net: 0, used: 0, upnl: 0, realized: 0, fees: 0, funding_paid: 0, positions: 0 }, extra || {});
  const times = [0, 120, 240, 1700, 1820].map((s) => t0 + s * 1000);
  times.forEach((t, i) => {
    const ts = new Date(t).toISOString();
    rows.push({ ts, cell: "MM_5X", address: "rMM5", account: acct(35 + i * 3, 40, { realized: i * 3, fees: i * 0.1 }), orders: [], sandbox: true });
    rows.push({ ts, cell: "CARRY_10X", address: "rC10", account: acct(i === 0 ? 0 : 34 - i * 2, i === 0 ? 0 : 40, { realized: -i, funding_paid: -0.01 * i }), orders: i === 2 ? [{ status: "rejected", trades: [] }, { status: "Filled", trades: [{}] }] : [], sandbox: true });
    rows.push({ ts, cell: "TREND_2X", address: "rT2", account: acct(i === 3 ? 30 : 33, 40), orders: [], sandbox: true });
  });
  rows.push({ ts: new Date(t0 + 999999999).toISOString(), cell: "MM_5X", address: "rMM5", account: acct(1, 40), orders: [] });
  ev.push({ event: "fill", user_id: "rMM5", ts: (t0 + 100000) / 1000 }, { event: "fill", user_id: "rMM5", ts: (t0 + 200000) / 1000 });
  const card = scorecard.buildScorecard(policy, rows, ev, t0, t0 + 3600000, { nowMs: t0 + 3600000 });
  const mm5 = card.cells.find((c) => c.cell === "MM_5X");
  assert.equal(mm5.profit_after_fees, 12);
  assert.equal(mm5.fills, 2, "engine fills count maker fills on resting quotes");
  assert.equal(mm5.rank_profit, 1);
  const c10 = card.cells.find((c) => c.cell === "CARRY_10X");
  assert.equal(c10.equity_start, 32, "window starts at the first funded row");
  assert.equal(c10.profit_after_fees, -6);
  assert.equal(c10.rejected_orders, 1);
  assert.equal(c10.funding_received, 0.03);
  const t2 = card.cells.find((c) => c.cell === "TREND_2X");
  assert.ok(Math.abs(t2.max_drawdown_xrp - 3) < 1e-9 && t2.profit_after_fees === 0);
  assert.equal(card.ranking.by_worst_drawdown[0], "CARRY_10X");
  assert.equal(card.strategies.find((s) => s.strategy === "mm").profit_after_fees, 12);
  assert.equal(card.gaps.ticks, 5);
  assert.equal(card.gaps.gaps_over_6min, 1);
  assert.equal(card.gaps.longest_gap.seconds, 1460);
  const r = card.proposed_reallocation;
  assert.match(r.status, /PROPOSED ONLY - no funds moved/);
  assert.ok(r.total_xrp <= 10 && r.moves.every((m) => m.xrp <= 5));
  assert.deepEqual(r.moves, [{ from: "CARRY_10X", to: "MM_5X", xrp: 5 }]);
  const md = scorecard.toMarkdown(card);
  assert.equal(card.label, "sandbox, test XRP, house practice, not revenue");
  assert.ok(md.split(card.label).length >= 3, "label in header and footer of the markdown");
  assert.equal(r.label, card.label);
  const many = scorecard.proposeReallocation([
    { cell: "A", samples: 1, profit_after_fees: 9, collateral_end: 40 }, { cell: "B", samples: 1, profit_after_fees: 8, collateral_end: 48 },
    { cell: "X", samples: 1, profit_after_fees: -9, collateral_end: 40 }, { cell: "Y", samples: 1, profit_after_fees: -8, collateral_end: 26 },
  ], { cap: 7, perCell: 5, donorFloor: 25, depositCap: 50 });
  assert.equal(many.total_xrp, 6, "X gives 5 to A; Y can give only 1 above its floor");
  assert.ok(many.moves.every((m) => m.to !== "B" || m.xrp <= 2), "recipient stays under the deposit cap");
  assert.ok(many.moves.every((m) => m.from !== "Y" || m.xrp <= 1), "donor keeps its floor");
});

test("scorecard CLI writes markdown + JSON with the label and never needs keys", () => {
  const dir = tmpdir();
  const policy = policyCopy(dir);
  fs.writeFileSync(policy.journal, `${JSON.stringify({ ts: "2026-11-30T01:00:00Z", cell: "MM_2X", address: "rA", account: { equity: 30, xrp: 40, realized: 0, upnl: 0, fees: 0, funding_paid: 0 }, orders: [] })}\n`);
  const out = [];
  scorecard.main(["--from", "2026-11-29T19:00:00-06:00", "--to", "2026-11-30T09:00:00-06:00", "--out", path.join(dir, "cards")], { policy, env: {}, stdout: (s) => out.push(s) });
  assert.match(out.join(""), /sandbox, test XRP, house practice, not revenue/);
  const files = fs.readdirSync(path.join(dir, "cards"));
  assert.equal(files.length, 2);
  for (const f of files) assert.match(fs.readFileSync(path.join(dir, "cards", f), "utf8"), /sandbox, test XRP, house practice, not revenue/);
});

test("fitTakerOrdersToMargin: open leg fits free x (1 - buffer) incl. fee; reduce first; cut reduce drops the flip", () => {
  const args = { free: 17.64777395, buffer: 0.2, reduceBuffer: 0.02, minSize: 1, feeRate: 0.0005 };
  // live CARRY_10X rejection: open 223.6 @ 0.924 x10 needed ~20.67 vs free 17.65
  const live = risk.fitTakerOrdersToMargin([{ side: "long", size: 223.605043, price: 0.9243, leverage: 10, tif: "ioc", leg: "open" }], args);
  assert.equal(live.orders.length, 1);
  const o = live.orders[0];
  assert.ok(o.size < 223.6 && o.size > 100 && o.scaled);
  assert.ok(o.size * o.price / o.leverage + o.size * o.price * 0.0005 <= 17.64777395 * 0.8 + 1e-9);
  // ample margin -> untouched
  const ample = risk.fitTakerOrdersToMargin([{ side: "short", size: 10, price: 1, leverage: 2, leg: "open" }], Object.assign({}, args, { free: 100 }));
  assert.deepEqual([ample.orders[0].size, ample.orders[0].scaled], [10, false]);
  // flip with too little margin for the full reduce: reduce is cut, open leg dropped
  const flip = risk.fitTakerOrdersToMargin([{ side: "short", size: 50, price: 1, leverage: 20, leg: "reduce" }, { side: "short", size: 40, price: 1, leverage: 5, leg: "open" }], Object.assign({}, args, { free: 1 }));
  assert.equal(flip.orders.length, 1);
  assert.equal(flip.orders[0].leg, "reduce");
  assert.ok(Math.abs(flip.orders[0].size - 19.6) < 1e-5);
  assert.equal(flip.dropped[0].why, "reduce leg was cut");
  // nothing affordable -> no orders
  assert.equal(risk.fitTakerOrdersToMargin([{ side: "long", size: 50, price: 1, leverage: 10, leg: "open" }], Object.assign({}, args, { free: 0.05 })).orders.length, 0);
});

test("carry/trend/meanrev cells under the orchestrator + engine margin rules: no oversized rejections", async () => {
  const premiumFetch = (url, opts) => {
    if (opts && opts.method === "POST") return Promise.resolve({ json: async () => ({ result: { info: { network_id: 1 } } }) });
    return Promise.resolve({ json: async () => ({ mark_price: "1.001", index_price: "1.0", price_timestamp: 1 }) });
  };
  for (const avail of ["0.05", "0.3", "17.65", "200"]) {
    const dir = tmpdir();
    const policy = policyCopy(dir);
    const client = reservingClient("rC10", { equity: "35", available_margin: avail, used_margin: "10", xrp_balance: "40", unrealized_pnl: "0" });
    const inner = client.order.bind(client);
    client.order = async (o) => { // engine open check also charges the fee; IOC never rests
      const need = (o.size * o.price) / o.leverage + (o.leg === "open" ? o.size * o.price * 0.0005 : 0);
      if (need > Number(avail)) return { status: 400, ok: false, body: { status: "error", message: "insufficient margin" } };
      const r = await inner(o); client.resting = []; return r;
    };
    const ctx = supervisor.buildContext({}, { policy, clients: { CARRY_10X: client }, publicClient: pub, fetch: premiumFetch, scoring: false });
    const [row] = await supervisor.tick(ctx);
    assert.equal(row.orders.filter((x) => x.status === "rejected").length, 0, `no rejections at available=${avail}`);
    if (avail === "0.05") assert.equal(row.decision, "hold: free margin below minimum order");
    else { assert.equal(row.decision, "trade"); assert.equal(row.orders[0].side, "short"); }
    if (avail === "200") assert.equal(row.margin.scaled, false, "ample margin leaves the planned size alone");
  }
});

test("main loop: host frozen DURING the sleep -> exactly one catch-up tick, then back to 120 s", async () => {
  const dir = tmpdir();
  const policy = policyCopy(dir);
  let wall = Date.parse("2026-11-30T16:00:00Z"); let mono = 0; let frozen = false;
  const client = reservingClient("rMM10", { equity: "35", available_margin: "20", used_margin: "15", xrp_balance: "40" });
  let ticks = 0; let stop;
  await supervisor.main([], {
    env: { FOUNDRY_PERPS_SUPERVISOR: "yes" }, policy, clients: { MM_10X: client }, publicClient: pub, fetch: testnetFetch, scoring: false,
    clock: () => new Date(wall), monoNow: () => mono, wallNow: () => wall,
    sleep: async (ms) => { wall += ms; mono += ms; if (ticks === 2 && !frozen) { frozen = true; wall += 204000; } },
    stdout: (s) => { if (/^\d{4}-.*MM_10X:/.test(s)) { ticks += 1; wall += 300; mono += 300; if (ticks >= 5) stop(); } },
    stop: (fn) => { stop = fn; },
  });
  const rows = scorer.readJsonl(policy.journal).filter((r) => r.cell === "MM_10X");
  assert.equal(rows.length, 5);
  const gaps = rows.slice(1).map((r) => Math.round(r.gap_seconds));
  assert.ok(gaps[1] > 200, `one late catch-up tick: ${gaps}`);
  assert.equal(rows[2].missed_ticks, 1);
  assert.deepEqual([gaps[0], gaps[2], gaps[3]], [120, 120, 120], `no second back-to-back catch-up: ${gaps}`);
});

test("scorecard: a capital injection (faucet deposit) is valued at mark x haircut and never counted as profit", () => {
  const policy = JSON.parse(fs.readFileSync(POLICY_FILE, "utf8"));
  const t0 = Date.parse("2026-11-30T16:00:00Z");
  const mk = 0.93; const h = policy.caps.collateral_haircut;
  const row = (i, equity, xrp) => ({ ts: new Date(t0 + i * 120000).toISOString(), cell: "CARRY_10X", address: "rC10", market: { mark: mk, index: mk }, account: { equity, xrp, realized: 0, upnl: 0, fees: 0, funding_paid: 0 }, orders: [] });
  const dep = 10 * mk * h; // 8.37 equity from 10 XRP
  const rows = [row(0, 25.7, 40), row(1, 25.5, 40), { ts: new Date(t0 + 150000).toISOString(), cell: "CARRY_10X", event: "capital_injection", xrp: 10, tx_hash: "ABCDEF0123456789", sandbox: true },
    row(2, 25.5 + dep, 50), row(3, 25.9 + dep, 50)];
  const card = scorecard.buildScorecard(policy, rows, [], t0, t0 + 3600000, { nowMs: t0 + 3600000 });
  const c = card.cells.find((x) => x.cell === "CARRY_10X");
  assert.equal(c.net_deposits, 10);
  assert.ok(Math.abs(c.profit_after_fees - 0.2) < 1e-3, `profit excludes the deposit: ${c.profit_after_fees}`);
  assert.ok(Math.abs(c.max_drawdown_xrp - 0.2) < 1e-3, "drawdown on deposit-adjusted equity");
  assert.equal(card.gaps.ticks, 4, "injection rows are not ticks");
  assert.equal(card.capital_injections.length, 1);
  const day = scorer.scoreDay(policy, "2026-11-30", rows, []).cells.find((x) => x.cell === "CARRY_10X");
  assert.ok(Math.abs(day.return - 0.2 / 25.7) < 1e-4, `nightly scorer/bandit return excludes the deposit: ${day.return}`);
  assert.match(scorecard.toMarkdown(card), /Capital injections \(faucet test XRP; not profit, not revenue\)/);
});
