"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const { startCexFeed, startCoinbase, CB_WS, DEFAULTS } = require("./cex-feed");

class MockWs extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.terminated = false;
    this.closed = false;
    MockWs.instances.push(this);
  }
  send(s) { this.sent.push(JSON.parse(s)); }
  terminate() { this.terminated = true; this.readyState = 3; if (!this.closed) { this.closed = true; this.emit("close"); } }
  close() { this.terminate(); }
  open() { this.readyState = 1; this.emit("open"); }
  ticker(bid, ask) { this.emit("message", Buffer.from(JSON.stringify({ type: "ticker", product_id: "XRP-USD", best_bid: String(bid), best_ask: String(ask) }))); }
  heartbeat() { this.emit("message", Buffer.from(JSON.stringify({ type: "heartbeat", product_id: "XRP-USD", time: "2026-12-04T19:36:00.000Z" }))); }
}
MockWs.instances = [];

function feed(over) {
  MockWs.instances = [];
  let t = 1_000_000;
  const f = startCexFeed(Object.assign({
    WebSocket: MockWs, now: () => t, watchdogMs: 0, restMs: 60_000, offline: false,
    fetch: async () => { throw new Error("no rest in this test"); },
    backoffStartMs: 10, backoffMaxMs: 40, stallMs: 8000, tickerStallMs: 20000,
  }, over || {}));
  return { f, tick: (ms) => { t += ms; }, now: () => t, set: (ms) => { t = ms; } };
}

test("subscribes to ticker and heartbeat on the public Coinbase URL", () => {
  const { f } = feed();
  assert.strictEqual(MockWs.instances.length, 1);
  assert.strictEqual(MockWs.instances[0].url, CB_WS);
  MockWs.instances[0].open();
  assert.deepStrictEqual(MockWs.instances[0].sent[0], { type: "subscribe", product_ids: ["XRP-USD"], channels: ["ticker", "heartbeat"] });
  f.stop();
});

test("ticker updates the quote as source=ws; heartbeat alone does not change the mid", () => {
  const { f, tick } = feed();
  const ws = MockWs.instances[0];
  ws.open();
  ws.ticker(0.74, 0.7402);
  const q = f.quote();
  assert.strictEqual(q.source, "ws");
  assert.ok(Math.abs(q.mid - 0.7401) < 1e-9);
  assert.strictEqual(q.age_ms, 0);
  assert.strictEqual(q.fallback, false);
  tick(2000);
  ws.heartbeat();
  const q2 = f.quote();
  assert.strictEqual(q2.mid, q.mid);
  assert.strictEqual(q2.age_ms, 2000);
  assert.strictEqual(q2.ws_idle_ms, 2000);
  assert.strictEqual(f._health.heartbeats, 1);
  assert.strictEqual(f._health.ws_ticks, 1);
  f.stop();
});

test("silent stall (socket stays open, no messages) force-reconnects with backoff", async () => {
  const { f, tick } = feed();
  const first = MockWs.instances[0];
  first.open();
  first.ticker(0.75, 0.7502);
  tick(7999);
  f.watch();
  assert.strictEqual(first.terminated, false, "just under stallMs: stay up");
  tick(2);
  f.watch();
  assert.strictEqual(first.terminated, true);
  assert.strictEqual(f._health.silent_stalls, 1);
  assert.ok(f._health.reconnects >= 1);
  // close already fired from terminate; a new socket is scheduled
  await new Promise((r) => setTimeout(r, 20)); // backoffStartMs is 10ms of real time; the 8s stall itself is on the fake clock
  assert.strictEqual(MockWs.instances.length, 2, "reconnect opened a new socket");
  const second = MockWs.instances[1];
  assert.notStrictEqual(second, first);
  second.open();
  second.ticker(0.76, 0.7602);
  const q = f.quote();
  assert.strictEqual(q.source, "ws");
  assert.ok(Math.abs(q.mid - 0.7601) < 1e-9);
  assert.strictEqual(q.age_ms, 0);
  f.stop();
});

test("heartbeat without a ticker for tickerStallMs also force-reconnects", () => {
  const { f, tick } = feed();
  const first = MockWs.instances[0];
  first.open();
  first.ticker(0.7, 0.7002);
  for (let i = 0; i < 19; i += 1) { tick(1000); first.heartbeat(); f.watch(); }
  assert.strictEqual(first.terminated, false, "19s of heartbeats is under 20s ticker stall");
  tick(1500);
  first.heartbeat();
  f.watch();
  assert.strictEqual(first.terminated, true);
  assert.strictEqual(f._health.ticker_stalls, 1);
  f.stop();
});

test("REST/Kraken fallback is clearly flagged when the websocket tick is stale", async () => {
  let restCalls = 0;
  const { f, tick } = feed({
    kraken: true,
    fetch: async (url) => {
      restCalls += 1;
      if (String(url).includes("kraken")) return { ok: true, json: async () => ({ result: { XXRPZUSD: { b: ["0.7380"], a: ["0.7382"] } } }) };
      return { ok: true, json: async () => ({ bid: "0.7390", ask: "0.7392" }) };
    },
  });
  const ws = MockWs.instances[0];
  ws.open();
  ws.ticker(0.7798, 0.7799); // the frozen Dec 4 tick
  tick(30_000); // WS now 30s stale — the 26h stall in miniature
  await f.restOnce();
  const q = f.quote({ maxAgeMs: 15000 });
  assert.strictEqual(q.source, "rest");
  assert.strictEqual(q.fallback, true);
  assert.ok(Math.abs(q.mid - 0.7391) < 1e-9);
  assert.ok(q.ws_idle_ms >= 30_000);
  const snap = f.snapshot();
  assert.ok(snap.cbw[2] >= 30_000, "raw WS age is still recorded so stalls stay visible");
  assert.strictEqual(snap.cb[0], 0.739);
  assert.ok(snap.kr);
  assert.strictEqual(snap.h.src, "rest");
  assert.ok(snap.h.idle >= 30_000);
  assert.ok(restCalls >= 2);
  f.stop();
});

test("startCoinbase back-compat: apply + quote shape used by HS08CB tests", () => {
  const c = startCoinbase({ offline: true, now: () => 5000, watchdogMs: 0 });
  c.apply(1, 1.002, "ws");
  const q = c.quote();
  assert.strictEqual(q.source, "ws");
  assert.ok(Math.abs(q.mid - 1.001) < 1e-9);
  assert.strictEqual(q.age_ms, 0);
  c.stop();
});

test("defaults include a heartbeat subscription and a stall watchdog under 15s", () => {
  assert.ok(DEFAULTS.stallMs <= 15000);
  assert.ok(DEFAULTS.tickerStallMs <= 30000);
  assert.ok(DEFAULTS.watchdogMs > 0);
});
