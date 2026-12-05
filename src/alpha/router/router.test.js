"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const C = require("../config");
const S = require("../simulate");
const R = require("./routes");
const V = require("./verify");
const D = require("./directflow");
const B = require("./backfill");
const { RouterRunner, txClass } = require("./runner");
const RP = require("./report");

const P = C.BRIDGE_PAIRS;
const TR = { RLUSD: 1, USD_BS: 1.0015, USD_GH: 1.002, EUR_GH: 1.002 };
const deep = (bid, ask, sz) => ({ b: [[bid, sz || 1e6, 1]], a: [[ask, sz || 1e6, 1]] });
/** XRP = 0.70 RLUSD = 0.70 USD.BS = 0.70 USD.GH = 0.60 EUR; direct IOU books are wide/stale unless overridden. */
function world(L, over) {
  const bk = { "XRP/RLUSD": deep(0.6999, 0.7001), "XRP/USD.BS": deep(0.6998, 0.7002), "XRP/USD.GH": deep(0.6998, 0.7002), "XRP/EUR.GH": deep(0.5998, 0.6002),
    "RLUSD/USD.BS": deep(0.97, 1.03), "RLUSD/USD.GH": deep(0.97, 1.03), "USD.BS/USD.GH": deep(0.97, 1.03),
    "RLUSD/EUR.GH": deep(0.83, 0.89), "USD.GH/EUR.GH": deep(0.83, 0.89), "USD.BS/EUR.GH": deep(0.83, 0.89) };
  return Object.assign({ L, rx: 1.7e12 + L * 3900, ts: new Date(1.7e12 + L * 3900).toISOString(), bk, amm: {}, cex: {}, txs: [] }, over || {});
}

test("routes: enumerates direct/amm/book, 2-hop via every connected intermediate and 3-hop routes", () => {
  const rs = R.enumerate("RLUSD", "USD_BS", P).map((r) => r.kind);
  for (const k of ["direct", "amm", "book", "via:XRP", "via:USD_GH", "via:EUR_GH", "via:XRP>USD_GH", "via:USD_GH>XRP", "via:EUR_GH>XRP"]) assert.ok(rs.includes(k), k);
  assert.ok(!rs.includes("via:RLUSD") && !rs.includes("via:USD_BS"));
  assert.deepStrictEqual(R.enumerate("RLUSD", "USD_BS", P, { maxHops: 2 }).filter((r) => r.hops.length === 3), []);
  assert.ok(R.combos(P).some((c) => c.A === "XRP" && c.B === "RLUSD" && c.size === 1000));
  assert.ok(R.combos(P).some((c) => c.A === "EUR_GH" && c.B === "USD_GH"));
});

test("routes: prices with TransferRate on every IOU sent; wide direct book loses to the XRP bridge", () => {
  const led = world(1);
  const via = R.priceRoute(led, P, TR, { hops: [{ a: "USD_BS", b: "XRP", mode: "both" }, { a: "XRP", b: "USD_GH", mode: "both" }] }, 70);
  // 70 USD.BS / 1.0015 -> XRP at 0.7002 ask -> USD.GH at 0.6998 bid (XRP sent: no fee)
  const exp = (70 / 1.0015 / 0.7002) * 0.6998;
  assert.ok(Math.abs(via.out - exp) < 1e-9, `${via.out} vs ${exp}`);
  const r = R.rank(led, P, TR, "USD_BS", "USD_GH", 50);
  assert.strictEqual(r.best.kind, "via:XRP");
  assert.ok(r.best_vs_direct_bps > 200, String(r.best_vs_direct_bps));
  assert.ok(r.loss_vs_fair_bps < -15 && r.loss_vs_fair_bps > -30, String(r.loss_vs_fair_bps)); // ~15bps TR + spreads
  assert.strictEqual(R.priceRoute(world(2, { bk: Object.assign(world(2).bk, { "XRP/USD.BS": { b: [], a: [] } }) }), P, TR, { hops: [{ a: "USD_BS", b: "XRP", mode: "clob" }] }, 10), null);
});

test("routes: splits across independent books when each is shallow; AMM-only and book+AMM legs", () => {
  const bk = world(1).bk;
  bk["RLUSD/USD.BS"] = { b: [[1.0, 5, 1], [0.9, 1e6, 1]], a: [[1.1, 1e6, 1]] }; // 5 RLUSD at parity then a cliff
  bk["XRP/RLUSD"] = { b: [[0.7, 1e6, 1]], a: [[0.7001, 1e6, 1]] }; bk["XRP/USD.BS"] = { b: [[0.6998, 1e6, 1]], a: [[0.7002, 1e6, 1]] };
  const led = world(1, { bk, amm: { "XRP/RLUSD": [1e6, 7e5, 300] } });
  const r = R.rank(led, P, TR, "RLUSD", "USD_BS", 50);
  assert.match(r.best.kind, /^split:/);
  assert.ok(r.best.parts.length >= 2 && Math.abs(r.best.parts.reduce((s, p) => s + p.frac, 0) - 1) < 1e-9);
  const amm = R.priceRoute(led, P, TR, { hops: [{ a: "XRP", b: "RLUSD", mode: "amm" }] }, 100);
  const expAmm = (7e5 * 100 * 0.997) / (1e6 + 100 * 0.997);
  assert.ok(Math.abs(amm.out - expAmm) < 1e-9);
  const both = R.priceRoute(led, P, TR, { hops: [{ a: "XRP", b: "RLUSD", mode: "both" }] }, 100);
  assert.ok(both.out >= amm.out - 1e-12);
});

test("calibration: EMA of simulated/predicted, outliers ignored, applied to ranking after 3 observations", () => {
  const cal = {};
  R.calibrate(cal, "A>B|via:XRP", 100, 99); assert.strictEqual(cal["A>B|via:XRP"].factor, 0.99);
  R.calibrate(cal, "A>B|via:XRP", 100, 40); assert.strictEqual(cal["A>B|via:XRP"].n, 1); // outlier
  R.calibrate(cal, "A>B|via:XRP", 100, 99); R.calibrate(cal, "A>B|via:XRP", 100, 99);
  assert.strictEqual(cal["A>B|via:XRP"].n, 3); assert.ok(Math.abs(cal["A>B|via:XRP"].factor - 0.99) < 1e-12);
  const led = world(1);
  const base = R.rank(led, P, TR, "USD_BS", "USD_GH", 50);
  const k = R.calKey("USD_BS", "USD_GH", "via:XRP");
  const c2 = { [k]: { factor: 0.5, n: 5 } };
  const adj = R.rank(led, P, TR, "USD_BS", "USD_GH", 50, { cal: c2 });
  assert.notStrictEqual(adj.best.kind, "via:XRP"); // learned that the model overstates the bridge -> another route wins
  assert.strictEqual(base.best.kind, "via:XRP");
  assert.strictEqual(R.calClass("A", "B", "via:XRP>USD_GH"), "A>B|via3");
});

test("verify: unsigned Payment per route kind passes the simulate guard; paths and flags match the route", () => {
  const ctx = { src: { RLUSD: "rSRC1", USD_BS: "rSRC2" }, dst: { USD_BS: "rDST1", RLUSD: "rDST2" } };
  const mk = (kind, A, Bk) => { const a = V.accountsFor(ctx, A, Bk); return V.buildTx({ kind, A, B: Bk, amtIn: 10, predOut: 9, src: a.src, dst: a.dst }); };
  const d = mk("book", "RLUSD", "USD_BS");
  assert.strictEqual(d.Paths, undefined); assert.strictEqual(d.Flags, S.TF_PARTIAL); assert.strictEqual(d.SendMax.value, "10"); assert.strictEqual(d.Amount.value, "13.5");
  const b = mk("via:XRP", "RLUSD", "USD_BS");
  assert.deepStrictEqual(b.Paths, [[{ currency: "XRP", type: 16 }, { currency: "USD", issuer: C.ASSETS.USD_BS.issuer, type: 48 }]]);
  assert.strictEqual(b.Flags, S.TF_PARTIAL | S.TF_NO_DIRECT);
  const t = mk("via:XRP>USD_GH", "RLUSD", "USD_BS"); assert.strictEqual(t.Paths[0].length, 3);
  const sp = mk("split:book+via:XRP", "RLUSD", "USD_BS"); assert.strictEqual(sp.Paths.length, 1); assert.strictEqual(sp.Flags, S.TF_PARTIAL); // default path kept
  const sp2 = mk("split:via:XRP+via:USD_GH", "RLUSD", "USD_BS"); assert.strictEqual(sp2.Paths.length, 2); assert.strictEqual(sp2.Flags & S.TF_NO_DIRECT, S.TF_NO_DIRECT);
  const x = mk("direct", "XRP", "RLUSD"); assert.strictEqual(x.SendMax, "10000000"); assert.strictEqual(x.Account, x.Destination); assert.strictEqual(x.Account, "rDST2");
  const y = mk("amm", "RLUSD", "XRP"); assert.strictEqual(y.Amount, "13500000"); assert.strictEqual(y.Account, "rSRC1");
  for (const tx of [d, b, t, sp, sp2, x, y]) { assert.doesNotThrow(() => S.assertSafe("simulate", { tx_json: tx })); for (const f of ["TxnSignature", "SigningPubKey", "Signers", "secret"]) assert.ok(!(f in tx)); }
  assert.strictEqual(txClass("amm"), "default"); assert.strictEqual(txClass("via:XRP"), "via:XRP");
  const src = ["verify.js", "runner.js", "routes.js", "directflow.js", "backfill.js", "report.js"].map((f) => fs.readFileSync(path.join(__dirname, f), "utf8")).join("\n");
  assert.ok(!/["'`](submit|sign|sign_for|submit_multisigned|wallet_propose)["'`]/.test(src));
  assert.ok(!/secret|seed|privateKey|xrpl\.Wallet/i.test(src.replace(/no keys|nothing signed|unsigned|not signed/gi, "")));
});

test("verify: outcome from simulate meta (IOU spent, XRP self-payment spent, delivered_amount)", () => {
  const A = "rA"; const RL = C.ASSETS.RLUSD;
  const meta = { delivered_amount: { currency: "USD", issuer: C.ASSETS.USD_BS.issuer, value: "9.5" }, AffectedNodes: [
    { ModifiedNode: { LedgerEntryType: "RippleState", FinalFields: { Balance: { currency: RL.currency, issuer: "rrrrrrrrrrrrrrrrrrrrBZbvji", value: "90" }, LowLimit: { issuer: A }, HighLimit: { issuer: RL.issuer } }, PreviousFields: { Balance: { currency: RL.currency, issuer: "rrrrrrrrrrrrrrrrrrrrBZbvji", value: "100" } } } }] };
  const o = V.outcomeX({ engine_result: "tesSUCCESS", meta }, A, "RLUSD", "USD_BS");
  assert.ok(o.ok); assert.strictEqual(o.spent, 10); assert.strictEqual(o.delivered, 9.5); assert.strictEqual(o.rate, 0.95);
  const metaX = { delivered_amount: { currency: RL.currency, issuer: RL.issuer, value: "7" }, AffectedNodes: [{ ModifiedNode: { LedgerEntryType: "AccountRoot", FinalFields: { Account: A, Balance: "89999988" }, PreviousFields: { Balance: "100000000" } } }] };
  const ox = V.outcomeX({ engine_result: "tesSUCCESS", meta: metaX }, A, "XRP", "RLUSD");
  assert.ok(Math.abs(ox.spent - 10) < 1e-9, String(ox.spent)); assert.strictEqual(ox.delivered, 7);
  assert.strictEqual(V.outcomeX({ engine_result: "tecPATH_DRY", meta: { AffectedNodes: [] } }, A, "RLUSD", "USD_BS").ok, false);
});

test("runner: winner changes logged, snapshots written, verify round simulates top routes + pathfinder and learns calibration; ALPHA-PAUSE honored", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-"));
  const kill = path.join(dir, "KILL");
  const calls = [];
  const fakeRpc = { host: "s2.ripple.com", calls: 0, errors: 0, rotate() {}, async call(m, p) { calls.push(m); S.assertSafe(m, p); this.calls += 1;
    if (m === "ripple_path_find") return { alternatives: [{ source_amount: { currency: "USD", issuer: C.ASSETS.USD_BS.issuer, value: "71.5" }, paths_computed: [] }] };
    if (m === "simulate") { const tx = p.tx_json; const sm = Number(tx.SendMax.value); const rate = tx.Paths ? 0.98 : 0.95;
      return { engine_result: "tesSUCCESS", ledger_index: 5, meta: { delivered_amount: { currency: "USD", issuer: C.ASSETS.USD_GH.issuer, value: String(sm * rate) }, AffectedNodes: [
        { ModifiedNode: { LedgerEntryType: "RippleState", FinalFields: { Balance: { currency: "USD", issuer: "rrrrrrrrrrrrrrrrrrrrBZbvji", value: "0" }, LowLimit: { issuer: tx.Account }, HighLimit: { issuer: C.ASSETS.USD_BS.issuer } }, PreviousFields: { Balance: { currency: "USD", issuer: "rrrrrrrrrrrrrrrrrrrrBZbvji", value: String(sm) } } } }] } }; }
    return {}; } };
  const rr = new RouterRunner({ pairs: P, dir, kill, transferRate: TR, rpc: fakeRpc, warmupMs: 0, snapEvery: 2 });
  rr.ctx = { src: { USD_BS: "rS" }, dst: { USD_GH: "rD" } }; rr.ctxAt = Date.now();
  rr.onLed(world(1)); rr.onLed(world(2));
  const bk = world(3).bk; bk["USD.BS/USD.GH"] = deep(0.9999, 1.0001); // direct becomes best
  rr.onLed(world(3, { bk }));
  rr.recentChanges = ["USD_BS>USD_GH|75"];
  const row = await rr.verifyOnce();
  rr.out.close();
  const rows = fs.readdirSync(dir).filter((f) => f.startsWith("router-")).flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l)));
  assert.ok(rows.some((r) => r.t === "rw" && r.A === "USD_BS" && r.B === "USD_GH" && r.from === "via:XRP"));
  assert.ok(rows.some((r) => r.t === "rs"));
  assert.ok(rows.every((r) => typeof r.ts === "string" && !Number.isNaN(Date.parse(r.ts))));
  // hysteresis: a sub-bp challenger does not unseat the incumbent
  const h = new RouterRunner({ pairs: P, dir: fs.mkdtempSync(path.join(os.tmpdir(), "rh-")), transferRate: TR, hystBps: 1e6 });
  h.onLed(world(1)); h.onLed(world(3, { bk })); h.out.close();
  assert.strictEqual(h.winners["USD_BS>USD_GH|75"], "via:XRP"); assert.strictEqual(h.counts.rw, 0);
  assert.ok(row && row.t === "rv" && row.sims.length >= 1 && row.sims.length <= 3);
  assert.ok(row.pf.ok); assert.ok(row.gain_vs_pf_bps !== null);
  assert.ok(calls.filter((m) => m === "simulate").length <= 4 && calls.includes("ripple_path_find"));
  assert.ok(Object.keys(rr.cal).length >= 1);
  assert.ok(fs.existsSync(path.join(dir, "calibration.json")));
  fs.writeFileSync(kill, "1"); const n = rr.counts.led; rr.onLed(world(4)); assert.strictEqual(rr.counts.led, n); assert.strictEqual(await rr.verifyOnce(), null);
  const st = rr.status(); assert.ok(st.counts.rv === 1 && st.combos > 40);
  // tel* on every candidate -> the borrowed source account is swapped out
  fs.unlinkSync(kill);
  const telRpc = { host: "s2.ripple.com", calls: 0, errors: 0, rotate() {}, async call(m, p) { S.assertSafe(m, p);
    if (m === "simulate") return { engine_result: "telCAN_NOT_QUEUE", meta: {} };
    if (m === "book_offers") return { offers: [{ Account: "rNEW", owner_funds: "1000000" }] };
    if (m === "account_offers") return { offers: [] };
    return {}; } };
  rr.rpc = telRpc; rr.out = { write() {}, close() {} }; rr.recentChanges = ["USD_BS>USD_GH|75"];
  await rr.verifyOnce();
  assert.strictEqual(rr.ctx.src.USD_BS, "rNEW"); assert.ok(rr.bad.has("rS")); assert.strictEqual(rr.counts.acct_swaps, 1);
});

test("directflow: consumption on an IOU/IOU book priced vs bridged fair, naive flag, owner earnings and be-the-offer backtest", () => {
  const prev = world(1);
  // owner rM sold 50 USD.BS for USD.GH at 1.03 (fair 1.0): +300 bps for the owner, bridge was better for the taker
  const led = world(2, { txs: [{ tt: "Payment", a: "rTaker", r: "tesSUCCESS", ev: [["USD.BS/USD.GH", "a", "part", "rM", 7, 1.03, 100, 50, 0]] },
    { tt: "OfferCreate", a: "rT2", r: "tesSUCCESS", ev: [["USD.BS/USD.GH", "b", "fill", "rM2", 8, 0.97, 10, 10, 0], ["XRP/RLUSD", "a", "fill", "rX", 9, 0.7, 10, 10, 0]] }] });
  const rows = D.flowRows(led, prev, P, TR);
  assert.strictEqual(rows.length, 2);
  const a = rows[0];
  assert.strictEqual(a.owner, "rM"); assert.strictEqual(a.tt, "Payment");
  assert.ok(Math.abs(a.fair - 1) < 1e-9); assert.ok(Math.abs(a.owner_edge_bps - 300) < 0.1);
  assert.ok(Math.abs(a.owner_net_bps - 280) < 0.1); // GateHub 0.2% on the USD.GH received
  assert.ok(a.naive === true && a.bridge_better_for_taker_bps > 200);
  assert.ok(a.notional_xrp > 70 && a.notional_xrp < 72);
  const agg = D.aggregate(rows, 24, { vol: { "USD.BS/USD.GH": 50 } });
  assert.strictEqual(agg.pairs[0].pair, "USD.BS/USD.GH"); assert.strictEqual(agg.owners[0].owner, "rM");
  const b25 = agg.be_the_offer[25]["USD.BS/USD.GH"];
  assert.ok(b25.fills_per_day >= 1 && b25.net_xrp_per_day > 0 && b25.net_xrp_per_day < 25 * 0.03 * 2);
  assert.ok(Math.abs(b25.inventory_risk_1sd_xrp_per_day - 0.25) < 1e-9);
  const smp = {}; for (let i = 0; i < 80; i += 1) D.fairSample(world(i * 1000), P, smp);
  assert.ok(smp["USD.BS/USD.GH"].length === 80);
  assert.strictEqual(D.parityVolHourly(smp)["USD.BS/USD.GH"], 0);
});

test("backfill: account_tx consumption parser (other account consumed the owner's EUR offer)", () => {
  const E = C.ASSETS.EUR_GH; const U = C.ASSETS.USD_GH;
  const entry = { ledger_index: 10, tx: { Account: "rTaker", TransactionType: "Payment", date: 800000000, hash: "H" }, meta: { TransactionResult: "tesSUCCESS", AffectedNodes: [
    { ModifiedNode: { LedgerEntryType: "Offer", FinalFields: { Account: "rOwn", TakerGets: { currency: "EUR", issuer: E.issuer, value: "60" }, TakerPays: { currency: "USD", issuer: U.issuer, value: "70" } }, PreviousFields: { TakerGets: { currency: "EUR", issuer: E.issuer, value: "100" }, TakerPays: { currency: "USD", issuer: U.issuer, value: "116.6666667" } } } }] } };
  const c = B.consumptions(entry, "rOwn", B.EUR_PAIRS);
  assert.strictEqual(c.length, 1); assert.strictEqual(c[0].pair, "USD.GH/EUR.GH"); assert.strictEqual(c[0].side, "b"); // owner bought USD.GH (base) with EUR
  assert.ok(Math.abs(c[0].d - 46.6666667) < 1e-6); assert.ok(Math.abs(c[0].px - 40 / 46.6666667) < 1e-9);
  assert.deepStrictEqual(B.consumptions(Object.assign({}, entry, { tx: Object.assign({}, entry.tx, { Account: "rOwn" }) }), "rOwn", B.EUR_PAIRS), []);
});

test("report: router section aggregates winners, verification, calibration; learner flags winner changes per pair|size|hour", () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "rrep-"));
  const dir = path.join(data, "bridge", "router"); fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString();
  const rows = [{ t: "rs", ts, A: "USD_BS", B: "USD_GH", size_xrp: 75, best: "via:XRP", best_vs_book_bps: 500, best_vs_direct_bps: 520, loss_vs_fair_bps: -40 },
    { t: "rw", ts, A: "USD_BS", B: "USD_GH", size_xrp: 75, from: "book", to: "via:XRP" },
    { t: "rv", ts, A: "USD_BS", B: "USD_GH", size_xrp: 75, model_best: "via:XRP", sim_best: "via:XRP", model_pick_was_sim_best: true, sims: [{ kind: "via:XRP", ok: true, pred_err_bps: -12 }, { kind: "split:book+via:XRP", ok: true, pred_err_bps: 30 }], pf: { ok: false }, gain_vs_pf_bps: null, model_pick_vs_pf_bps: null },
    { t: "df", ts, L: 1, pair: "USD.BS/USD.GH", side: "a", owner: "rM", taker: "rT", tt: "Payment", d: 10, notional_xrp: 14, owner_edge_bps: 50, owner_net_bps: 30, owner_net_xrp: 0.042, bridge_better_for_taker_bps: 10, naive: true, exit_bps: 20 }];
  fs.writeFileSync(path.join(dir, "router-20261205-17.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const s = RP.routerSection(data, Date.now() - 3600e3, { learn: true });
  assert.strictEqual(s.table[0].latest_best, "via:XRP"); assert.strictEqual(s.table[0].winner_changes, 1); assert.strictEqual(s.table[0].pathfinder_no_path, 1);
  assert.strictEqual(s.calibration.via2.median_abs_err_bps, 12); assert.strictEqual(s.calibration.split.n, 1);
  assert.strictEqual(s.directflow_live.owners[0].owner, "rM");
  assert.match(RP.routerLine(s), /^Router: 1 pair\/size combos/);
  const wf = JSON.parse(fs.readFileSync(path.join(data, "learning", "router-winners.json"), "utf8"));
  const k = Object.keys(wf)[0]; wf[k] = "book"; fs.writeFileSync(path.join(data, "learning", "router-winners.json"), JSON.stringify(wf));
  const s2 = RP.routerSection(data, Date.now() - 3600e3, { learn: true });
  assert.strictEqual(s2.learner_flag_count, 1); assert.strictEqual(s2.learner_flags[0].from, "book");
  assert.ok(fs.readFileSync(path.join(data, "learning", "router-changes.jsonl"), "utf8").includes("via:XRP"));
});
