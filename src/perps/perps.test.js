"use strict";

// Perps practice sandbox tests. The stand-in margin engine (Python) runs as a child on an
// OS-assigned port with a scrubbed environment (src/test-support/child-harness.js). No network,
// no orchestrator, no seeds: keys are generated per run.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { Wallet } = require("xrpl");
const { isolatedEnv, freePort, waitForHealth } = require("../test-support/child-harness");
const { identityFromSeed, signHeaders, lowS } = require("./client");
const risk = require("./risk");
const scorer = require("./scorer");
const supervisor = require("./supervisor");
const trend = require("./strategies/trend");
const meanrev = require("./strategies/meanrev");
const carry = require("./strategies/carry");
const mm = require("./strategies/mm");

const POLICY_FILE = path.join(__dirname, "..", "..", "policy", "perps-sandbox.json");
const HALF_N = BigInt("0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141") >> 1n;

function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), "perps-test-")); }
function policyCopy(dir) {
  const p = JSON.parse(fs.readFileSync(POLICY_FILE, "utf8"));
  Object.assign(p, { journal: path.join(dir, "journal.jsonl"), state_dir: path.join(dir, "state"), scorecard_dir: path.join(dir, "cards"), kill_file: path.join(dir, "PERP-PAUSE"), engine_events: path.join(dir, "events.jsonl") });
  return p;
}
function sOf(derHex) {
  const der = Buffer.from(derHex, "hex"); const rl = der[3]; const sl = der[5 + rl];
  return BigInt(`0x${der.subarray(6 + rl, 6 + rl + sl).toString("hex")}`);
}

test("client signs SHA256(body||ts) with low-S DER that verifies against the XRPL public key", () => {
  const w = Wallet.generate("ecdsa-secp256k1");
  const id = identityFromSeed(w.seed);
  assert.equal(id.address, w.classicAddress);
  assert.equal(id.publicKey, w.publicKey.toUpperCase());
  const pub = crypto.createPublicKey(id.key);
  for (let i = 0; i < 25; i += 1) {
    const body = `{"n":${i}}`;
    const h = signHeaders(id, body, 1700000000 + i);
    assert.equal(h["X-XRPL-Address"], w.classicAddress);
    assert.ok(sOf(h["X-XRPL-Signature"]) <= HALF_N, "s must be low");
    assert.ok(crypto.verify("sha256", Buffer.from(body + String(1700000000 + i)), pub, Buffer.from(h["X-XRPL-Signature"], "hex")));
  }
  assert.throws(() => lowS(Buffer.from("3100", "hex")));
});

test("policy: repo policy is valid; unsafe edits are refused", () => {
  const p = risk.loadPolicy(POLICY_FILE);
  assert.equal(p.cells.length, 12);
  assert.deepEqual([...new Set(p.cells.map((c) => c.strategy))].sort(), ["carry", "meanrev", "mm", "trend"]);
  const bad = [
    (q) => { q.network_id_required = 0; }, (q) => { q.xrpl_rpc = "https://xrplcluster.com"; },
    (q) => { q.caps.max_deposit_xrp_per_cell = 60; }, (q) => { q.caps.reduce_order_leverage = 10; },
    (q) => { q.caps.drawdown_flatten_pause = 0.8; }, (q) => { q.cells[0].leverage = 20; }, (q) => { q.cells.pop(); },
  ];
  for (const mutate of bad) { const q = JSON.parse(JSON.stringify(p)); mutate(q); assert.throws(() => risk.validatePolicy(q), /invalid perps policy/); }
});

test("strategies decide in the expected direction", () => {
  const up = Array.from({ length: 40 }, (_, i) => 1 + i * 0.002);
  const budget = { notional: 100 };
  assert.ok(trend.decide({ market: { history: up, mark: up.at(-1) }, budget }).target > 0);
  assert.ok(trend.decide({ market: { history: up.slice().reverse(), mark: 1 }, budget }).target < 0);
  assert.equal(trend.decide({ market: { history: up.slice(0, 3), mark: 1 }, budget }).target, null);
  const flat = Array.from({ length: 20 }, (_, i) => 1 + (i % 2 ? 0.001 : -0.001));
  assert.ok(meanrev.decide({ market: { history: flat, mark: 1.01 }, budget, account: { netSize: 0 } }).target < 0);
  assert.ok(meanrev.decide({ market: { history: flat, mark: 0.99 }, budget, account: { netSize: 0 } }).target > 0);
  assert.equal(meanrev.decide({ market: { history: flat, mark: 1.0 }, budget, account: { netSize: 5 } }).target, 0);
  assert.ok(carry.decide({ market: { mark: 1.001, index: 1 }, budget }).target < 0, "positive premium -> short receives funding");
  assert.ok(carry.decide({ market: { mark: 0.999, index: 1 }, budget }).target > 0);
  assert.equal(carry.decide({ market: { mark: 1.0001, index: 1 }, budget }).target, 0);
  const cell = { leverage: 5 };
  const q = mm.decide({ cell, market: { index: 1, mark: 1 }, budget, account: { netSize: 0 } }).quotes;
  assert.equal(q.filter((x) => x.side === "long").length, 2);
  assert.ok(q.every((x) => (x.side === "long" ? x.price < 1 : x.price > 1)));
  const full = mm.decide({ cell, market: { index: 1, mark: 1 }, budget, account: { netSize: 100 } }).quotes;
  assert.ok(full.length > 0 && full.every((x) => x.side === "short" && x.reduces), "at the long cap only reducing asks quote");
});

test("risk: reduce legs go at 20x, opens at the cell leverage, notional clamped to equity x leverage", () => {
  const policy = risk.loadPolicy(POLICY_FILE);
  const cell = { id: "TREND_5X", leverage: 5 };
  const book = { bestBid: 0.995, bestAsk: 1.005 };
  const plan = risk.planTakerOrders({ net: 10, target: -5, mark: 1, book, cell, policy });
  assert.deepEqual(plan.orders.map((o) => [o.side, o.size, o.leverage, o.leg]), [["short", 10, 20, "reduce"], ["short", 5, 5, "open"]]);
  assert.equal(risk.planTakerOrders({ net: 0, target: 10, mark: 1, book: { bestAsk: 1.05 }, cell, policy }).orders.length, 0, "too far from mark");
  assert.equal(risk.clampTarget(1000, 1, 50), 50);
  assert.equal(risk.clampTarget(-1000, 2, 50), -25);
  const b = risk.budgetFor(cell, { equity: 30 }, policy, 0.5);
  assert.equal(b.hardCap, 150);
  assert.ok(b.notional <= b.hardCap);
  assert.deepEqual(risk.planFlatten({ net: -7, mark: 1, book, policy }).map((o) => [o.side, o.size, o.leverage]), [["long", 7, 20]]);
});

async function startEngine(dir) {
  const port = await freePort();
  const child = spawn("python3", [path.join(__dirname, "standin", "mock_margin_engine.py")], {
    env: isolatedEnv({ MOCK_LISTEN: `127.0.0.1:${port}`, MOCK_STATE_FILE: path.join(dir, "engine.json"), MOCK_EVENT_LOG: path.join(dir, "events.jsonl"), MOCK_FUNDING_INTERVAL_SECS: "60" }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  await waitForHealth(child, port, "stand-in engine");
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body) => { const r = await fetch(base + p, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };
  return { base, call, child };
}

test("stand-in engine: deposit, 10x long/short, funding, liquidation, operator-capital insurance; scorer counts it", async () => {
  const dir = tmpdir();
  const e = await startEngine(dir);
  await e.call("POST", "/v1/perp/price", { mark_price: "1.00000000", index_price: "1.00000000", timestamp: 1 });
  for (const u of ["rLONG", "rSHORT"]) assert.equal((await e.call("POST", "/v1/perp/deposit-xrp", { user_id: u, xrp_amount: "40.00000000", xrpl_tx_hash: `h-${u}`, ledger_index: 10 })).status, 200);
  assert.equal((await e.call("POST", "/v1/perp/deposit-xrp", { user_id: "rLONG", xrp_amount: "40", xrpl_tx_hash: "h-rLONG", ledger_index: 11 })).status, 400, "duplicate deposit refused");
  assert.equal((await e.call("POST", "/v1/perp/position/open", { user_id: "rLONG", side: "long", size: "300", price: "1.0", leverage: 10 })).status, 200);
  assert.equal((await e.call("POST", "/v1/perp/position/open", { user_id: "rSHORT", side: "short", size: "300", price: "1.0", leverage: 10 })).status, 200);
  assert.equal((await e.call("POST", "/v1/perp/position/open", { user_id: "rLONG", side: "long", size: "1000", price: "1.0", leverage: 10 })).status, 400, "margin check");
  assert.equal((await e.call("POST", "/v1/perp/funding/apply", {})).body.status, "armed");
  await e.call("POST", "/v1/perp/price", { mark_price: "1.01000000", index_price: "1.00000000", timestamp: 2 });
  await e.call("POST", "/v1/mock/funding-now", {});
  const f = (await e.call("POST", "/v1/perp/funding/apply", {})).body;
  assert.equal(f.funding_rate, "0.00050000");
  assert.ok(f.payments.some((p) => p.side === "long" && Number(p.payment) > 0), "longs pay when mark > index");
  await e.call("POST", "/v1/perp/price", { mark_price: "0.88000000", index_price: "0.88000000", timestamp: 3 });
  const liq = (await e.call("GET", "/v1/perp/liquidations/check")).body;
  assert.ok(liq.count >= 1 && liq.liquidatable.every((x) => x.user_id === "rLONG"));
  assert.equal((await e.call("POST", "/v1/perp/liquidate", { position_id: liq.liquidatable[0].position_id })).status, 200);
  const cap = (await e.call("POST", "/v1/mock/operator-capital", { amount: "10", label: "OPERATOR CAPITAL test seed" })).body;
  assert.ok(Number(cap.insurance_fund) >= 0);
  const events = scorer.readJsonl(path.join(dir, "events.jsonl"));
  assert.ok(events.some((x) => x.event === "operator_capital"));
  const policy = policyCopy(dir);
  policy.cells[0].id = "TREND_2X";
  const day = scorer.ctDayOf(Date.now());
  const now = new Date().toISOString();
  const rows = [
    { ts: now, cell: "TREND_2X", address: "rLONG", account: { equity: 34, funding_paid: 0, fees: 0 }, orders: [] },
    { ts: now, cell: "TREND_2X", address: "rLONG", account: { equity: 17, funding_paid: 0.15, fees: 0.3 }, orders: [{ status: "Filled", trades: [{}] }] },
  ];
  const card = scorer.scoreDay(policy, day, rows, events);
  const c = card.cells.find((x) => x.cell === "TREND_2X");
  assert.equal(c.return, -0.5);
  assert.equal(c.max_drawdown, 0.5);
  assert.ok(c.liquidations >= 1);
  assert.equal(c.funding_pnl, -0.15);
  assert.match(scorer.toMarkdown(card), /stand-in margin engine/);
  const w = scorer.banditWeights(policy, [card], "2026-W48");
  assert.ok(Object.values(w.weights).every((x) => x >= 0.2 && x <= 1));
  assert.deepEqual(scorer.banditWeights(policy, [card], "2026-W48").weights, w.weights, "deterministic per week");
});

/** Fake orchestrator client over the stand-in engine: every order fills immediately against a house counterparty. */
function engineClient(e, address) {
  return {
    address,
    orders: [],
    async balance() { const r = await e.call("GET", `/v1/perp/balance?user_id=${address}`); return { status: r.status, ok: r.status === 200, body: r.body }; },
    async order(o) {
      this.orders.push(o);
      const px = o.price.toFixed ? o.price.toFixed(8) : String(o.price);
      const a = await e.call("POST", "/v1/perp/position/open", { user_id: address, side: o.side, size: String(o.size), price: px, leverage: o.leverage });
      if (a.status !== 200) return { status: 400, ok: false, body: { status: "error", message: a.body.message } };
      await e.call("POST", "/v1/perp/position/open", { user_id: "rHOUSE", side: o.side === "long" ? "short" : "long", size: String(o.size), price: px, leverage: 20 });
      return { status: 200, ok: true, body: { status: "success", order_status: "Filled", filled: String(o.size), trades: [{ trade_id: 1, price: px, size: String(o.size) }] } };
    },
    async cancelAll() { return { status: 200, ok: true, body: { cancelled: 0 } }; },
    async openOrders() { return { status: 200, ok: true, body: { orders: [] } }; },
  };
}

function fakeFetch(networkId) {
  return (url, opts) => {
    if (opts && opts.method === "POST" && /server_info/.test(String(opts.body))) return Promise.resolve({ json: async () => ({ result: { info: { network_id: networkId } } }) });
    return fetch(url, opts);
  };
}

test("supervisor: trades, honours kill file, refuses non-testnet, flattens + pauses at 50% drawdown, daily cap", async () => {
  const dir = tmpdir();
  const e = await startEngine(dir);
  await e.call("POST", "/v1/perp/price", { mark_price: "1.00000000", index_price: "1.00100000", timestamp: 1 });
  for (const u of ["rCARRY", "rHOUSE"]) await e.call("POST", "/v1/perp/deposit-xrp", { user_id: u, xrp_amount: u === "rHOUSE" ? "5000" : "40", xrpl_tx_hash: `t-${u}`, ledger_index: 5 });
  const policy = policyCopy(dir);
  policy.engine_status = `${e.base}/v1/perp/price/status`;
  const client = engineClient(e, "rCARRY");
  const pub = { orderbook: async () => ({ body: { bids: [["0.9990", "1000"]], asks: [["1.0010", "1000"]] } }) };
  const deps = { policy, clients: { CARRY_5X: client }, publicClient: pub, scoring: false };
  // index above mark -> negative premium -> carry goes long
  let ctx = supervisor.buildContext({}, Object.assign({ fetch: fakeFetch(1) }, deps));
  let rows = await supervisor.tick(ctx);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].decision, "trade");
  assert.equal(rows[0].orders[0].side, "long");
  assert.equal(rows[0].orders[0].leverage, 5);
  assert.ok(rows[0].orders[0].size * 1.001 <= rows[0].budget.hard_cap + 1e-9, "notional <= equity x leverage");
  assert.equal(rows[0].label, supervisor.LABEL);
  // kill file -> no orders
  fs.writeFileSync(policy.kill_file, "pause");
  const before = client.orders.length;
  rows = await supervisor.tick(ctx);
  assert.match(rows[0].decision, /killed/);
  assert.equal(client.orders.length, before);
  fs.unlinkSync(policy.kill_file);
  // wrong network -> refused, main exits 3
  rows = await supervisor.tick(supervisor.buildContext({}, Object.assign({ fetch: fakeFetch(0) }, deps)));
  assert.equal(rows[0].decision, "refused: network");
  const out = [];
  assert.equal(await supervisor.main([], Object.assign({ env: { FOUNDRY_PERPS_SUPERVISOR: "yes" }, fetch: fakeFetch(0), stdout: (s) => out.push(s) }, deps)), 3);
  assert.match(out.join(""), /NETWORK/);
  // dormant by default
  out.length = 0;
  assert.equal(await supervisor.main([], Object.assign({ env: {}, fetch: fakeFetch(1), stdout: (s) => out.push(s) }, deps)), 0);
  assert.equal(JSON.parse(out[0]).dormant, true);
  // crash the price: equity halves -> flatten at 20x and pause
  ctx = supervisor.buildContext({}, Object.assign({ fetch: fakeFetch(1) }, deps));
  await e.call("POST", "/v1/perp/price", { mark_price: "0.88000000", index_price: "0.88000000", timestamp: 2 });
  const pub2 = { orderbook: async () => ({ body: { bids: [["0.8800", "1000"]], asks: [["0.8810", "1000"]] } }) };
  ctx.publicClient = pub2;
  rows = await supervisor.tick(ctx);
  assert.match(rows[0].decision, /flattened and paused/);
  assert.ok(rows[0].orders.every((o) => o.leverage === 20 && o.side === "short"));
  const bal = (await client.balance()).body.data;
  assert.equal(bal.positions.length, 0, "flat after flatten");
  rows = await supervisor.tick(ctx);
  assert.equal(rows[0].decision, "paused");
  // resume clears the pause; daily cap blocks further orders
  supervisor.main(["--resume", "CARRY_5X"], { policy, clients: deps.clients, stdout: () => {} });
  ctx = supervisor.buildContext({}, Object.assign({ fetch: fakeFetch(1) }, deps, { publicClient: pub2 }));
  assert.equal(ctx.state.cells.CARRY_5X.paused, false);
  ctx.state.cells.CARRY_5X.orders_today = policy.caps.daily_order_cap_per_cell;
  ctx.state.cells.CARRY_5X.day = risk.ctDay(new Date());
  rows = await supervisor.tick(ctx);
  assert.equal(rows[0].decision, "daily order cap reached");
  const journal = scorer.readJsonl(policy.journal);
  assert.ok(journal.length >= 6 && journal.every((r) => r.sandbox === true));
  assert.ok(!fs.readFileSync(policy.journal, "utf8").match(/\bs[1-9A-HJ-NP-Za-km-z]{25,34}\b/), "no seeds in journal");
});
