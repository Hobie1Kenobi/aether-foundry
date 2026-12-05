"use strict";

// Cell-to-cell collateral transfer: stand-in engine operation, guards, idempotency, journal event,
// supervisor peak shift, scorecard/scorer netting. Uses the vendored stand-in engine on a loopback port
// with temp state; no network beyond loopback, no seeds, no signing, no W0.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { isolatedEnv, freePort, waitForHealth } = require("../test-support/child-harness");
const transfer = require("./transfer");
const supervisor = require("./supervisor");
const scorecard = require("./scorecard");
const scorer = require("./scorer");

const POLICY_FILE = path.join(__dirname, "..", "..", "policy", "perps-sandbox.json");
const SRC = "rSRCaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; const DST = "rDSTbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), "perps-transfer-")); }
function policyCopy(dir) {
  const p = JSON.parse(fs.readFileSync(POLICY_FILE, "utf8"));
  Object.assign(p, { journal: path.join(dir, "journal.jsonl"), state_dir: path.join(dir, "state"), scorecard_dir: path.join(dir, "cards"), kill_file: path.join(dir, "PERP-PAUSE"), engine_events: path.join(dir, "events.jsonl") });
  return p;
}

async function startEngine(dir) {
  const port = await freePort();
  const child = spawn("python3", [path.join(__dirname, "standin", "mock_margin_engine.py")], {
    env: isolatedEnv({ MOCK_LISTEN: `127.0.0.1:${port}`, MOCK_STATE_FILE: path.join(dir, "engine.json"), MOCK_EVENT_LOG: path.join(dir, "events.jsonl"), MOCK_FUNDING_INTERVAL_SECS: "3600" }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  await waitForHealth(child, port, "stand-in engine");
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body) => { const r = await fetch(base + p, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };
  await call("POST", "/v1/perp/price", { mark_price: "0.70000000", index_price: "0.70000000", timestamp: Math.floor(Date.now() / 1000) });
  return { base, call, child, stop: () => child.kill() };
}
async function fund(e, user, xrp, hash, ledger) { assert.equal((await e.call("POST", "/v1/perp/deposit-xrp", { user_id: user, xrp_amount: xrp, xrpl_tx_hash: hash, ledger_index: ledger })).status, 200); }
const T = (e, over) => e.call("POST", "/v1/mock/transfer", Object.assign({ idempotency_key: "test-key-0001", from_user: SRC, to_user: DST, xrp_amount: "5" }, over || {}));
const bal = async (e, u) => (await e.call("GET", `/v1/perp/balance?user_id=${u}`)).body.data;

test("engine transfer: debits source and credits destination by the same amount; equity moves by xrp x mark x haircut; not PnL", async () => {
  const dir = tmpdir(); const e = await startEngine(dir);
  try {
    await fund(e, SRC, "50", "h1", 1); await fund(e, DST, "40", "h2", 2);
    const a0 = await bal(e, SRC); const b0 = await bal(e, DST);
    const r = await T(e);
    assert.equal(r.status, 200); assert.equal(r.body.applied, true); assert.equal(r.body.replay, false);
    const a1 = await bal(e, SRC); const b1 = await bal(e, DST);
    assert.equal(a1.xrp_balance, "45.00000000"); assert.equal(b1.xrp_balance, "45.00000000");
    assert.equal(Number(a0.xrp_balance) - Number(a1.xrp_balance), Number(b1.xrp_balance) - Number(b0.xrp_balance), "same amount both sides");
    assert.ok(Math.abs((Number(a0.equity) - Number(a1.equity)) - 5 * 0.7 * 0.9) < 1e-6, "source equity falls by the collateral value");
    assert.ok(Math.abs((Number(b1.equity) - Number(b0.equity)) - 5 * 0.7 * 0.9) < 1e-6, "destination equity rises by the same value");
    for (const k of ["realized_pnl", "fees_paid", "funding_paid", "margin_balance"]) { assert.equal(a1[k], a0[k]); assert.equal(b1[k], b0[k]); }
    assert.equal(r.body.transfer.collateral_value, "3.15000000");
    const events = scorer.readJsonl(path.join(dir, "events.jsonl"));
    assert.ok(events.some((x) => x.event === "transfer" && x.key === "test-key-0001"));
    assert.ok(!events.some((x) => x.event === "deposit" && x.tx === "test-key-0001"));
    const found = (await e.call("GET", "/v1/mock/transfer?key=test-key-0001")).body;
    assert.equal(found.found, true);
  } finally { e.stop(); }
});

test("engine transfer: idempotency key replays without a second apply; reuse with different terms is refused", async () => {
  const dir = tmpdir(); const e = await startEngine(dir);
  try {
    await fund(e, SRC, "50", "h1", 1); await fund(e, DST, "40", "h2", 2);
    assert.equal((await T(e)).body.applied, true);
    const again = await T(e);
    assert.equal(again.status, 200); assert.equal(again.body.replay, true); assert.equal(again.body.applied, false);
    assert.equal((await bal(e, SRC)).xrp_balance, "45.00000000", "no second debit");
    assert.equal((await bal(e, DST)).xrp_balance, "45.00000000", "no second credit");
    const clash = await T(e, { xrp_amount: "4" });
    assert.equal(clash.status, 400); assert.match(clash.body.message, /different transfer/);
    assert.equal((await bal(e, SRC)).xrp_balance, "45.00000000");
  } finally { e.stop(); }
});

test("engine transfer guards: donor floor, destination cap, positive/partial/decimal amounts, key, same account, unknown account, per-transfer cap", async () => {
  const dir = tmpdir(); const e = await startEngine(dir);
  try {
    await fund(e, SRC, "30", "h1", 1); await fund(e, DST, "48", "h2", 2);
    const refused = async (over, re) => { const r = await T(e, Object.assign({ idempotency_key: `k-${Math.random().toString(36).slice(2, 12)}` }, over)); assert.equal(r.status, 400, JSON.stringify(over)); assert.match(r.body.message, re); };
    await refused({ xrp_amount: "6" }, /donor floor/);           // 30 - 6 = 24 < 25
    await refused({ xrp_amount: "2.5" }, /per-cell cap/);        // 48 + 2.5 > 50
    await refused({ xrp_amount: "0" }, /positive/);
    await refused({ xrp_amount: "-1" }, /positive/);
    await refused({ xrp_amount: "abc" }, /decimal|positive/);
    await refused({ xrp_amount: "1.0000001" }, /decimals/);
    await refused({ xrp_amount: "11" }, /per-transfer cap/);
    await refused({ idempotency_key: "short" }, /idempotency_key/);
    await refused({ from_user: DST, to_user: DST, xrp_amount: "1" }, /same account/);
    await refused({ to_user: "rNOBODYcccccccccccccccccccccccc", xrp_amount: "1" }, /unknown/);
    await refused({ xrp_amount: "4", donor_floor: 27 }, /donor floor/);   // a caller can only be stricter (30 - 4 = 26 < 27, fine at 25)
    assert.equal((await bal(e, SRC)).xrp_balance, "30.00000000", "refusals change nothing");
    assert.equal((await bal(e, DST)).xrp_balance, "48.00000000");
    assert.equal((await T(e, { idempotency_key: "exact-edge-001", xrp_amount: "2" })).body.applied, true, "exactly at the cap is allowed");
    assert.equal((await bal(e, SRC)).xrp_balance, "28.00000000"); assert.equal((await bal(e, DST)).xrp_balance, "50.00000000");
    assert.equal((await T(e, { idempotency_key: "exact-edge-002", xrp_amount: "3", to_user: DST })).status, 400, "destination now full");
  } finally { e.stop(); }
});

test("engine transfer: refuses when the source's open position would be left without free margin", async () => {
  const dir = tmpdir(); const e = await startEngine(dir);
  try {
    await fund(e, SRC, "50", "h1", 1); await fund(e, DST, "40", "h2", 2);
    // equity ~ 50*0.7*0.9 = 31.5; open a position using nearly all of it as margin (10x, notional 300 -> margin 21)
    assert.equal((await e.call("POST", "/v1/perp/position/open", { user_id: SRC, side: "long", size: "400", price: "0.7", leverage: 10 })).status, 200);
    const a = await bal(e, SRC);
    assert.ok(Number(a.available_margin) > 0 && Number(a.available_margin) < 5, `tight margin setup (${a.available_margin})`);
    const r = await T(e, { xrp_amount: "6", idempotency_key: "margin-guard-1" });
    assert.equal(r.status, 400); assert.match(r.body.message, /free margin/);
    assert.equal((await bal(e, SRC)).xrp_balance, "50.00000000"); assert.equal((await bal(e, DST)).xrp_balance, "40.00000000");
    assert.equal((await e.call("GET", "/v1/mock/transfer?key=margin-guard-1")).body.found, false, "a refused transfer leaves no idempotency record");
  } finally { e.stop(); }
});

test("checkGuards (pure): PERP-PAUSE, paused cells, floor, cap, amount, key", () => {
  const ok = { from: "MM_10X", to: "MM_5X", amount: transfer.parseAmount("5"), key: "approved-t374s3762", killed: false, src: { id: "MM_10X", xrp: 50, paused: false }, dst: { id: "MM_5X", xrp: 40, paused: false }, floor: 25, cap: 50, maxXrp: 10 };
  assert.equal(transfer.checkGuards(ok).ok, true);
  assert.match(transfer.checkGuards(Object.assign({}, ok, { killed: true })).reasons.join("|"), /PERP-PAUSE/);
  assert.match(transfer.checkGuards(Object.assign({}, ok, { src: { id: "MM_10X", xrp: 50, paused: true } })).reasons.join("|"), /MM_10X is paused/);
  assert.match(transfer.checkGuards(Object.assign({}, ok, { dst: { id: "MM_5X", xrp: 40, paused: true } })).reasons.join("|"), /MM_5X is paused/);
  assert.match(transfer.checkGuards(Object.assign({}, ok, { src: { id: "MM_10X", xrp: 29, paused: false } })).reasons.join("|"), /donor floor/);
  assert.equal(transfer.checkGuards(Object.assign({}, ok, { src: { id: "MM_10X", xrp: 30, paused: false } })).ok, true, "30 - 5 = 25 is at the floor");
  assert.match(transfer.checkGuards(Object.assign({}, ok, { dst: { id: "MM_5X", xrp: 46, paused: false } })).reasons.join("|"), /per-cell cap/);
  assert.equal(transfer.checkGuards(Object.assign({}, ok, { dst: { id: "MM_5X", xrp: 45, paused: false } })).ok, true, "45 + 5 = 50 is at the cap");
  assert.match(transfer.checkGuards(Object.assign({}, ok, { amount: null })).reasons.join("|"), /positive decimal/);
  assert.match(transfer.checkGuards(Object.assign({}, ok, { key: "x" })).reasons.join("|"), /idempotency/);
  assert.match(transfer.checkGuards(Object.assign({}, ok, { to: "MM_10X" })).reasons.join("|"), /same cell/);
  assert.equal(transfer.parseAmount("0"), null); assert.equal(transfer.parseAmount("-5"), null); assert.equal(transfer.parseAmount("1e3"), null);
  assert.equal(transfer.parseAmount("5.0").str, "5"); assert.equal(transfer.parseAmount("1.1234567"), null);
});

function walletsFor(policy) { const cells = {}; policy.cells.forEach((c, i) => { cells[c.id] = `rCELL${String(i).padStart(2, "0")}${"x".repeat(24)}`; }); return { cells }; }

test("CLI end to end: plan is read-only; apply moves once, journals one transfer event (no cell field), writes the pending peak shift; replay and guards refuse safely", async () => {
  const dir = tmpdir(); const e = await startEngine(dir);
  try {
    const policy = policyCopy(dir); policy.engine_status = `${e.base}/v1/perp/price/status`;
    const wallets = walletsFor(policy); const a = wallets.cells.MM_10X; const b = wallets.cells.MM_5X;
    await fund(e, a, "50", "h1", 1); await fund(e, b, "40", "h2", 2);
    fs.mkdirSync(policy.state_dir, { recursive: true });
    fs.writeFileSync(path.join(policy.state_dir, "supervisor-state.json"), JSON.stringify({ cells: { MM_10X: { peak: 100, paused: false }, MM_5X: { peak: 80, paused: false } }, history: [] }));
    const deps = { env: {}, policy, wallets, now: () => new Date("2026-12-05T18:30:00Z") };
    const base = { from: "MM_10X", to: "MM_5X", xrp: "5", key: "approved-t374s3762" };
    const plan = await transfer.transfer(Object.assign({}, base), deps);
    assert.equal(plan.ok, true); assert.equal(plan.applied, false); assert.equal(plan.mode, "plan");
    assert.equal((await bal(e, a)).xrp_balance, "50.00000000"); assert.equal(fs.existsSync(policy.journal), false, "plan writes nothing");
    // PERP-PAUSE blocks
    fs.writeFileSync(policy.kill_file, "");
    const blocked = await transfer.transfer(Object.assign({ apply: true }, base), deps);
    assert.equal(blocked.ok, false); assert.match(blocked.reasons.join("|"), /PERP-PAUSE/);
    assert.equal((await bal(e, a)).xrp_balance, "50.00000000"); assert.equal(fs.existsSync(transfer.pendingPath(policy)), false, "refused before any intent");
    fs.unlinkSync(policy.kill_file);
    const done = await transfer.transfer(Object.assign({ apply: true }, base), deps);
    assert.equal(done.ok, true); assert.equal(done.applied, true); assert.equal(done.journalled, true);
    assert.equal((await bal(e, a)).xrp_balance, "45.00000000"); assert.equal((await bal(e, b)).xrp_balance, "45.00000000");
    const journal = scorer.readJsonl(policy.journal);
    assert.equal(journal.length, 1);
    const ev = journal[0];
    assert.equal(ev.event, "transfer"); assert.equal(ev.from_cell, "MM_10X"); assert.equal(ev.to_cell, "MM_5X"); assert.equal(ev.xrp, 5);
    assert.equal(ev.cell, undefined, "no cell field: tick consumers ignore it"); assert.notEqual(ev.event, "capital_injection");
    assert.match(ev.settlement, /no on-ledger/);
    const pend = JSON.parse(fs.readFileSync(transfer.pendingPath(policy), "utf8"));
    assert.equal(pend.entries.length, 1); assert.equal(pend.entries[0].from.xrp_after, 45); assert.equal(pend.entries[0].to.xrp_after, 45);
    // same key again: engine replays, nothing moves, no second journal row, no second intent
    const again = await transfer.transfer(Object.assign({ apply: true }, base), deps);
    assert.equal(again.ok, true); assert.equal(again.replay, true); assert.equal(again.applied, false); assert.equal(again.journalled, false);
    assert.equal((await bal(e, a)).xrp_balance, "45.00000000", "no second debit"); assert.equal((await bal(e, b)).xrp_balance, "45.00000000", "no second credit");
    assert.equal(scorer.readJsonl(policy.journal).length, 1, "no second journal row");
    assert.equal(JSON.parse(fs.readFileSync(transfer.pendingPath(policy), "utf8")).entries.length, 1, "no second intent");
  } catch (err) { throw err; } finally { e.stop(); }
});

test("CLI: a second apply with the same key never double-applies, whatever the guards say", async () => {
  const dir = tmpdir(); const e = await startEngine(dir);
  try {
    const policy = policyCopy(dir); policy.engine_status = `${e.base}/v1/perp/price/status`;
    const wallets = walletsFor(policy); const a = wallets.cells.MM_10X; const b = wallets.cells.MM_5X;
    await fund(e, a, "50", "h1", 1); await fund(e, b, "40", "h2", 2);
    const deps = { env: {}, policy, wallets };
    const args = { from: "MM_10X", to: "MM_5X", xrp: "5", key: "approved-t374s3762", apply: true };
    assert.equal((await transfer.transfer(Object.assign({}, args), deps)).applied, true);
    const second = await transfer.transfer(Object.assign({}, args), deps);
    assert.equal((await bal(e, a)).xrp_balance, "45.00000000"); assert.equal((await bal(e, b)).xrp_balance, "45.00000000");
    assert.ok(second.replay === true || second.ok === false);
    assert.equal(scorer.readJsonl(policy.journal).filter((r) => r.event === "transfer").length, 1);
    // engine-level replay with the CLI ledger removed: still no second apply and still one journal row
    fs.unlinkSync(path.join(policy.state_dir, "transfers.jsonl"));
    const third = await e.call("POST", "/v1/mock/transfer", { idempotency_key: "approved-t374s3762", from_user: a, to_user: b, xrp_amount: "5" });
    assert.equal(third.body.replay, true); assert.equal((await bal(e, a)).xrp_balance, "45.00000000");
  } finally { e.stop(); }
});

test("CLI: paused cell, source below floor, destination over cap are refused with no intent and no engine call", async () => {
  const dir = tmpdir(); const e = await startEngine(dir);
  try {
    const policy = policyCopy(dir); policy.engine_status = `${e.base}/v1/perp/price/status`;
    const wallets = walletsFor(policy); const a = wallets.cells.MM_10X; const b = wallets.cells.MM_5X;
    await fund(e, a, "28", "h1", 1); await fund(e, b, "48", "h2", 2);
    fs.mkdirSync(policy.state_dir, { recursive: true });
    const sf = path.join(policy.state_dir, "supervisor-state.json");
    fs.writeFileSync(sf, JSON.stringify({ cells: { MM_10X: { peak: 100, paused: false }, MM_5X: { peak: 80, paused: true } }, history: [] }));
    const deps = { env: {}, policy, wallets };
    const args = { from: "MM_10X", to: "MM_5X", xrp: "5", key: "approved-t374s3762", apply: true };
    const r = await transfer.transfer(Object.assign({}, args), deps);
    assert.equal(r.ok, false);
    const why = r.reasons.join("|");
    assert.match(why, /MM_5X is paused/); assert.match(why, /donor floor/); assert.match(why, /per-cell cap/);
    assert.equal((await bal(e, a)).xrp_balance, "28.00000000"); assert.equal((await bal(e, b)).xrp_balance, "48.00000000");
    assert.equal(fs.existsSync(transfer.pendingPath(policy)), false); assert.equal(fs.existsSync(policy.journal), false);
    assert.equal((await transfer.transfer({ from: "MM_10X", to: "NOPE", xrp: "1", key: "approved-t374s3762" }, deps)).ok, false);
  } finally { e.stop(); }
});

test("supervisor: lifetime peak shifts down on the source and up on the destination in the tick that first sees the new collateral, exactly once", async () => {
  const dir = tmpdir(); const policy = policyCopy(dir);
  fs.mkdirSync(policy.state_dir, { recursive: true });
  const entry = { key: "approved-t374s3762", xrp: 5, created_at: "2026-12-05T18:30:00.000Z", from: { cell: "MM_10X", xrp_before: 50, xrp_after: 45 }, to: { cell: "MM_5X", xrp_before: 40, xrp_after: 45 } };
  fs.writeFileSync(transfer.pendingPath(policy), JSON.stringify({ entries: [entry] }));
  const accts = { MM_10X: { equity: 76, xrp: 50 }, MM_5X: { equity: 77.5, xrp: 40 } };
  const mk = (id) => ({ address: `r${id}`, async balance() { const a = accts[id]; return { status: 200, ok: true, body: { data: { equity: a.equity, available_margin: a.equity, used_margin: 0, xrp_balance: a.xrp, positions: [] } } }; }, async cancelAll() { return { ok: true, body: {} }; }, async openOrders() { return { body: { orders: [] } }; }, async order() { return { status: 200, ok: true, body: { status: "success", order_status: "Open", trades: [] } }; } });
  const clients = { MM_10X: mk("MM_10X"), MM_5X: mk("MM_5X") };
  const fetchImpl = (url, opts) => (opts && opts.method === "POST" ? Promise.resolve({ json: async () => ({ result: { info: { network_id: 1 } } }) }) : Promise.resolve({ json: async () => ({ mark_price: "0.70", index_price: "0.70", price_timestamp: Math.floor(Date.now() / 1000) }) }));
  const pub = { orderbook: async () => ({ body: { bids: [["0.699", "1000"]], asks: [["0.701", "1000"]] } }) };
  const ctx = supervisor.buildContext({}, { policy, clients, publicClient: pub, fetch: fetchImpl, scoring: false, clock: () => new Date() });
  ctx.state.cells.MM_10X = { peak: 100, day: null, orders_today: 0, paused: false, quote_ref: null, quote_net: null };
  ctx.state.cells.MM_5X = { peak: 80, day: null, orders_today: 0, paused: false, quote_ref: null, quote_net: null };
  await supervisor.tick(ctx);
  assert.equal(ctx.state.cells.MM_10X.peak, 100, "balance unchanged: no shift yet (the engine has not applied it)");
  assert.equal(ctx.state.cells.MM_5X.peak, 80);
  accts.MM_10X = { equity: 76 - 3.15, xrp: 45 }; accts.MM_5X = { equity: 77.5 + 3.15, xrp: 45 };
  const rows = await supervisor.tick(ctx);
  assert.equal(ctx.state.cells.MM_10X.peak, 96.85, "100 - 5 x 0.70 x 0.9");
  assert.equal(ctx.state.cells.MM_5X.peak, 83.15, "80 + 3.15");
  const r10 = rows.find((r) => r.cell === "MM_10X");
  assert.equal(r10.peak, 96.85); assert.ok(r10.transfer_peak_shift && r10.transfer_peak_shift[0].key === "approved-t374s3762");
  assert.ok(Math.abs(r10.drawdown - (1 - 72.85 / 96.85)) < 1e-3 && r10.drawdown < 0.25, "drawdown stays what it was (24%), no phantom loss from the collateral leaving");
  await supervisor.tick(ctx);
  assert.equal(ctx.state.cells.MM_10X.peak, 96.85, "applied once");
  assert.equal(ctx.state.cells.MM_5X.peak, 83.15);
  assert.ok(ctx.state.transfers_applied["approved-t374s3762:from"] && ctx.state.transfers_applied["approved-t374s3762:to"]);
  // restart: a fresh context loads the persisted applied-set from state and does not shift again
  const ctx2 = supervisor.buildContext({}, { policy, clients, publicClient: pub, fetch: fetchImpl, scoring: false, clock: () => new Date() });
  await supervisor.tick(ctx2);
  assert.equal(ctx2.state.cells.MM_10X.peak, 96.85, "restart does not double-shift");
});

test("scorecard + scorer: a transfer is listed separately and nets out of profit (not profit, not loss); drawdown unaffected; no extra tick", () => {
  const policy = policyCopy(tmpdir()); const t0 = Date.parse("2026-12-05T18:00:00Z");
  const row = (i, cell, equity, xrp) => ({ ts: new Date(t0 + i * 120000).toISOString(), cell, address: `r${cell}`, market: { mark: 0.7, index: 0.7 }, account: { equity, xrp, upnl: 0, realized: 0, fees: 0, funding_paid: 0, positions: 0 }, orders: [] });
  const value = 5 * 0.7 * 0.9;
  const rows = [row(0, "MM_10X", 76, 50), row(0, "MM_5X", 77, 40),
    { ts: new Date(t0 + 150000).toISOString(), event: "transfer", key: "approved-t374s3762", from_cell: "MM_10X", to_cell: "MM_5X", xrp: 5, mark: 0.7, collateral_value: value, sandbox: true },
    row(1, "MM_10X", 76 - value, 45), row(1, "MM_5X", 77 + value, 45)];
  const card = scorecard.buildScorecard(policy, rows, [], t0 - 1000, t0 + 400000, {});
  const a = card.cells.find((c) => c.cell === "MM_10X"); const b = card.cells.find((c) => c.cell === "MM_5X");
  assert.equal(Math.abs(a.profit_after_fees), 0); assert.equal(Math.abs(b.profit_after_fees), 0);
  assert.equal(a.net_deposits, -5); assert.equal(b.net_deposits, 5);
  assert.equal(a.max_drawdown, 0, "collateral leaving is not a drawdown"); assert.equal(b.max_drawdown, 0);
  assert.equal(Math.abs(card.totals.profit_after_fees), 0);
  assert.equal(card.transfers.length, 1); assert.equal(card.transfers[0].from, "MM_10X"); assert.equal(card.capital_injections.length, 0);
  assert.equal(card.gaps.ticks, 2, "two tick instants; the transfer row is not a tick");
  assert.match(scorecard.toMarkdown(card), /Cell-to-cell transfers \(not profit, not loss\)[\s\S]*MM_10X → MM_5X: 5 test XRP/);
  const day = scorer.ctDayOf(t0);
  const sc = scorer.scoreDay(policy, day, rows, []);
  const s10 = sc.cells.find((c) => c.cell === "MM_10X"); const s5 = sc.cells.find((c) => c.cell === "MM_5X");
  assert.equal(Math.abs(s10.return), 0); assert.equal(Math.abs(s5.return), 0); assert.equal(s10.max_drawdown, 0);
});
