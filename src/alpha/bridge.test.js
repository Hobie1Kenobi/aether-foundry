"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const C = require("./config");
const { assertReadOnly, READ_COMMANDS } = require("./ws-readonly");
const { pairsResolved } = require("./recorder");
const D = require("./bridge-detect");
const { BridgeSink, holderOf, pathFindOnce, pfCombos, dustFilter } = require("./bridge");
const { bridgeSection, bridgeLine } = require("./report");

const P = [
  { id: "XRP/RLUSD", base: "XRP", quote: "RLUSD" }, { id: "XRP/USD.BS", base: "XRP", quote: "USD_BS" }, { id: "XRP/USD.GH", base: "XRP", quote: "USD_GH" },
  { id: "RLUSD/USD.BS", base: "RLUSD", quote: "USD_BS" }, { id: "RLUSD/USD.GH", base: "RLUSD", quote: "USD_GH" }, { id: "USD.BS/USD.GH", base: "USD_BS", quote: "USD_GH" },
];
const TR = { RLUSD: 1, USD_BS: 1.0015, USD_GH: 1.002 };
const deep = (bid, ask) => ({ b: [[bid, 1e6, 1]], a: [[ask, 1e6, 1]] });
/** Fair world: XRP = 0.70 RLUSD = 0.70 USD.BS = 0.70 USD.GH; IOU/IOU books near parity. */
function fair(L, over) {
  const bk = { "XRP/RLUSD": deep(0.6999, 0.7001), "XRP/USD.BS": deep(0.6998, 0.7002), "XRP/USD.GH": deep(0.6998, 0.7002),
    "RLUSD/USD.BS": deep(0.9995, 1.0005), "RLUSD/USD.GH": deep(0.9995, 1.0005), "USD.BS/USD.GH": deep(0.9995, 1.0005) };
  return Object.assign({ L, rx: 1.7e12 + L * 3800, bk, amm: {}, cex: {}, txs: [] }, over || {});
}

test("read-only guard: ripple_path_find allowed; submit/sign and key params still refused", () => {
  assert.ok(READ_COMMANDS.includes("ripple_path_find"));
  assert.doesNotThrow(() => assertReadOnly("ripple_path_find", { source_account: "r1", destination_account: "r2", destination_amount: { currency: "USD", issuer: "r3", value: "1" } }));
  for (const c of ["submit", "sign", "sign_for", "submit_multisigned", "wallet_propose", "path_find"]) assert.throws(() => assertReadOnly(c, {}));
  assert.throws(() => assertReadOnly("ripple_path_find", { secret: "s" }));
  assert.throws(() => assertReadOnly("ripple_path_find", { tx_json: {} }));
});

test("bridge pairs: recorder engine accepts a pair list; GateHub EUR included, Bitstamp EUR not", () => {
  const ps = pairsResolved(C.BRIDGE_PAIRS);
  assert.strictEqual(ps.length, 10);
  assert.ok(ps.find((p) => p.id === "XRP/EUR.GH" && p.quoteA.issuer === C.EUR_GH.issuer));
  assert.strictEqual(pairsResolved().length, 6);
  assert.deepStrictEqual(C.BRIDGE_WSS, ["wss://xrplcluster.com", "wss://s2.ripple.com"]);
});

test("route: direct vs XRP-bridged vs AMM, null when depth is short", () => {
  const l = fair(1);
  const d = D.route(l, P, TR, "RLUSD", "USD_BS", 100, "direct");
  const b = D.route(l, P, TR, "RLUSD", "USD_BS", 100, "bridge");
  assert.ok(Math.abs(d - 99.95) < 1e-6);
  assert.ok(b > 99.9 && b < 100);
  assert.strictEqual(D.route(l, P, TR, "RLUSD", "USD_BS", 100, "amm"), null);
  l.bk["RLUSD/USD.BS"].b = [[0.9995, 10, 1]];
  assert.strictEqual(D.route(l, P, TR, "RLUSD", "USD_BS", 100, "direct"), null);
  l.amm["RLUSD/USD.BS"] = [1000, 1000, 300];
  assert.ok(D.route(l, P, TR, "RLUSD", "USD_BS", 10, "amm") > 9.8);
});

test("H1: fair books give no gap; a stale direct book vs the XRP bridge gives one atomic round trip after fees", () => {
  assert.strictEqual(D.h1(fair(1), P, TR).rows.length, 0);
  const l = fair(2);
  l.bk["RLUSD/USD.BS"] = deep(1.02, 1.021); // someone bids 1.02 USD.BS per RLUSD; bridge gives ~1.0
  const r = D.h1(l, P, TR);
  const g = r.rows.filter((x) => x.key.startsWith("H1|RLUSD<>USD_BS"));
  assert.strictEqual(g.length, 3); // one row per size
  for (const x of g) { assert.ok(x.net_xrp > 0); assert.strictEqual(x.atomic, true); assert.ok(/direct\/bridge|book\/bridge/.test(x.routes)); }
  const g250 = g.find((x) => x.size_xrp === 250);
  assert.ok(g250.net_bps > 100 && g250.net_bps < 200, `net_bps ${g250.net_bps}`);
  // A big enough transfer fee kills it.
  assert.strictEqual(D.h1(l, P, { RLUSD: 1.02, USD_BS: 1.02, USD_GH: 1 }).rows.filter((x) => x.key.startsWith("H1|RLUSD<>USD_BS")).length, 0);
  assert.ok(r.rates.find((x) => x.pair === "RLUSD>USD_BS" && x.best === "direct"));
});

test("H2: parity vs RLUSD and a USD.BS>XRP>USD.GH>USD.BS loop", () => {
  const l = fair(1);
  l.bk["XRP/USD.GH"] = deep(0.7698, 0.7702); // USD.GH 10% cheaper via XRP
  const r = D.h2(l, P, TR);
  assert.ok(Math.abs(r.parity.USD_GH - 1000) < 5);
  assert.ok(r.rows.find((x) => x.loop === "USD_BS>XRP>USD_GH>USD_BS" && x.net_xrp > 0) || r.rows.find((x) => x.loop === "RLUSD>XRP>USD_GH>RLUSD"));
  assert.strictEqual(D.h2(fair(2), P, TR).rows.length, 0);
});

test("survival: a gap present 2 ledgers closes with survival 2 and capturable = min of the two; ledger gaps close everything", () => {
  const sc = new D.BridgeScanner({ pairs: P, transferRate: TR });
  const bad = (L, px) => { const l = fair(L); l.bk["RLUSD/USD.BS"] = deep(px, px + 0.001); return l; };
  assert.strictEqual(sc.step(fair(1)).length, 0);
  const r2 = sc.step(bad(2, 1.02)); assert.ok(r2.some((x) => x.t === "g"));
  sc.step(bad(3, 1.01));
  const r4 = sc.step(fair(4));
  const c = r4.filter((x) => x.t === "c" && x.size_xrp === 250)[0];
  assert.strictEqual(c.survival_ledgers, 2); assert.strictEqual(c.first_L, 2); assert.strictEqual(c.last_L, 3);
  assert.ok(c.capturable_next_ledger_xrp > 0 && c.capturable_next_ledger_xrp < c.first_net_xrp);
  sc.step(bad(5, 1.02));
  const r7 = sc.step(bad(7, 1.02)); // L6 missing
  assert.ok(r7.some((x) => x.t === "c" && x.why === "ledger_gap" && x.survival_ledgers === 1));
  const s = D.summarizeClosed(r4.concat(r7));
  assert.ok(s.H1.events >= 3); assert.ok(s.H1.best_net_xrp > 0);
});

test("H3: consumed offers aggregated by leg and tx type with maker spread vs the previous mid", () => {
  const sc = new D.BridgeScanner({ pairs: P, transferRate: TR });
  sc.step(fair(1));
  const l = fair(2, { txs: [
    { tt: "Payment", r: "tesSUCCESS", ev: [["XRP/RLUSD", "a", "part", "rM", 1, 0.7007, 10, 100, "x"]] },
    { tt: "OfferCreate", r: "tesSUCCESS", ev: [["XRP/RLUSD", "b", "fill", "rM", 2, 0.6993, 0, 50, "y"], ["XRP/RLUSD", "b", "new", "rT", 3, 0.69, 5, 0, "z"]] },
    { tt: "Payment", r: "tecPATH_DRY", ev: [["XRP/RLUSD", "a", "fill", "rM", 4, 0.8, 0, 1000, "w"]] }] });
  sc.step(l);
  const f = sc.flowSummary();
  assert.strictEqual(f["XRP/RLUSD:a|Payment"].vol_xrp, 100);
  assert.ok(Math.abs(f["XRP/RLUSD:a|Payment"].maker_earned_bps_vs_prev_mid - 10) < 0.01);
  assert.strictEqual(f["XRP/RLUSD:b|OfferCreate"].vol_xrp, 50);
  assert.ok(Math.abs(f["XRP/RLUSD:b|OfferCreate"].maker_earned_bps_vs_prev_mid - 10) < 0.01);
});

test("H4: stale ask after a Coinbase up-move is logged once, survival counted, wide books skipped", () => {
  const sc = new D.BridgeScanner({ pairs: P, transferRate: TR });
  const cb = (m) => ({ cbw: [m - 0.00005, m + 0.00005, 100] });
  const at = (L, m, asks) => { const l = fair(L, { cex: cb(m) }); if (asks) l.bk["XRP/RLUSD"] = { b: [[0.6999, 1e6, 1]], a: asks }; l.bk["XRP/USD.BS"] = deep(0.68, 0.72); l.bk["XRP/USD.GH"] = deep(0.68, 0.72); return l; };
  let L = 1;
  for (; L <= 40; L += 1) sc.step(at(L, 0.7));
  sc.step(at(L++, 0.7)); sc.step(at(L++, 0.7));
  sc.step(at(L++, 0.707, [[0.7001, 300, 1], [0.7101, 1e6, 1]])); // +100 bps vs 3 ledgers ago; 0.7001 ask is stale
  assert.strictEqual(sc.staleOpen.length, 1);
  assert.strictEqual(sc.staleOpen[0].pid, "XRP/RLUSD"); assert.strictEqual(sc.staleOpen[0].side, "a");
  sc.step(at(L++, 0.708, [[0.7001, 300, 1], [0.7101, 1e6, 1]])); // still there; no duplicate event
  assert.strictEqual(sc.staleOpen.length, 1);
  const r3 = sc.step(at(L++, 0.708, [[0.7101, 1e6, 1]])); // taken
  const s = r3.find((x) => x.t === "s");
  assert.ok(s, "closed stale row");
  assert.strictEqual(s.survival_ledgers, 1); assert.strictEqual(s.size_xrp, 300);
  assert.ok(s.edge_xrp_250 > 0 && s.edge_bps > 50, JSON.stringify(s));
  assert.ok(sc.stats.h4_skipped_wide_book > 0);
});

test("BridgeSink: transfer rates from meta, txs attached to their ledger, only bridge rows written (no raw copies)", () => {
  const rows = [];
  const sink = new BridgeSink({ pairs: P, out: { write: (r) => rows.push(r), close() {} } });
  sink.write({ t: "meta", ts: "x", issuers: { "USD.Bitstamp": { transfer_rate: 1.0015 }, "USD.GateHub": { transfer_rate: 1.002 }, "EUR.GateHub": { transfer_rate: 1.002 } } });
  assert.strictEqual(sink.scanner.tr.EUR_GH, 1.002);
  sink.write({ t: "tx", L: 2, tt: "Payment", r: "tesSUCCESS", ev: [] });
  sink.write({ t: "snap", L: 2, p: "XRP/RLUSD", o: [] });
  sink.write(Object.assign(fair(1), { t: "led" }));
  const l2 = Object.assign(fair(2), { t: "led" }); l2.bk["RLUSD/USD.BS"] = deep(1.02, 1.021);
  sink.write(l2);
  assert.strictEqual(l2.txs.length, 1);
  assert.ok(rows.every((r) => ["meta", "g", "c", "s", "pf"].includes(r.t)));
  assert.ok(rows.some((r) => r.t === "g"));
  assert.strictEqual(sink.counts.led, 2);
  const sum = sink.summary(); assert.strictEqual(sum.ledgers, 2); assert.ok(sum.label.includes("READ-ONLY"));
});

test("dust filter drops sub-1-XRP / sub-0.01 levels", () => {
  const l = dustFilter({ bk: { "XRP/RLUSD": { b: [[0.9, 0.5, 1], [0.7, 5, 1]], a: [] }, "RLUSD/USD.BS": { b: [[1, 0.001, 1]], a: [[1.1, 1, 1]] } } });
  assert.strictEqual(l.bk["XRP/RLUSD"].b.length, 1); assert.strictEqual(l.bk["RLUSD/USD.BS"].b.length, 0);
});

test("path_find: holder = largest funded bidder; only ripple_path_find is sent; rate compared with the book model", async () => {
  const offers = new Map([["1", { s: "b", px: 0.7, sz: 10, acct: "rSmall" }], ["2", { s: "b", px: 0.7, sz: 1000, acct: "rBig" }], ["3", { s: "a", px: 0.71, sz: 1e6, acct: "rAsk" }]]);
  const books = new Map([["XRP/RLUSD", { offers }]]);
  assert.strictEqual(holderOf(books, P, "RLUSD"), "rBig");
  const sink = new BridgeSink({ pairs: P, out: { write() {}, close() {} }, transferRate: TR });
  sink.lastLed = fair(9);
  const sent = [];
  const ws = { request: async (cmd, params) => { assertReadOnly(cmd, params); sent.push([cmd, params]); return { alternatives: [{ source_amount: { value: String(Number(params.destination_amount.value) / 0.9995) }, paths_computed: [[{ currency: "USD", issuer: C.USD_BS.issuer }]] }] }; } };
  const row = await pathFindOnce({ books }, sink, { A: "RLUSD", B: "USD_BS", size: 25 }, ws);
  assert.strictEqual(sent.length, 1); assert.strictEqual(sent[0][0], "ripple_path_find");
  assert.strictEqual(sent[0][1].source_account, "rBig"); assert.strictEqual(sent[0][1].destination_account, C.USD_BS.issuer);
  assert.ok(Math.abs(row.pf_rate - 0.9995) < 1e-6);
  assert.ok(Math.abs(row.pf_vs_direct_bps) < 0.5);
  assert.ok(row.model_best_route);
  assert.strictEqual(pfCombos(pairsResolved(C.BRIDGE_PAIRS)).length, 12 * 3);
});

test("report bridge section: replay + live files + missed-gap mistakes and a daily-line fragment", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-rep-"));
  fs.mkdirSync(path.join(dir, "bridge"));
  const now = Date.now();
  fs.writeFileSync(path.join(dir, "bridge", "opps-20261205-15.jsonl"), [
    { t: "c", h: "H1", key: "H1|RLUSD<>USD_BS|25", ts: new Date(now).toISOString(), survival_ledgers: 1, first_net_xrp: 0.2, first_net_bps: 80, size_xrp: 25, capturable_next_ledger_xrp: 0 },
    { t: "pf", ts: new Date(now).toISOString(), pf_vs_model_bps: -300, pf_vs_direct_bps: 0.1 }].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const led = [fair(1), fair(2)]; led[1].bk["RLUSD/USD.BS"] = deep(1.02, 1.021); led.push(fair(3));
  const b = bridgeSection({ ledgers: led }, led, TR, dir, now - 3.6e6);
  assert.strictEqual(b.replay.closed.H1.events, 3);
  assert.strictEqual(b.missed.length, 6); // 3 sizes x (H1 + the same loop seen by H2)
  assert.strictEqual(b.live.closed.H1.events, 1);
  assert.strictEqual(b.live.pathfind.pathfinder_missed_better_route_10bps, 1);
  assert.ok(bridgeLine(b).startsWith("Bridge: H1 3"));
});
