"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const C = require("./config");
const S = require("./simulate");

const SRC = "rSRC000000000000000000000000000000"; const DST = "rDST000000000000000000000000000000"; const MM = "rMM0000000000000000000000000000000";
const A = C.ASSETS.RLUSD; const B = C.ASSETS.USD_GH;
const line = (lowAcct, highAcct, cur, before, after) => ({ ModifiedNode: { LedgerEntryType: "RippleState", FinalFields: { Balance: { currency: cur, issuer: "rrrrrrrrrrrrrrrrrrrrBZbvji", value: String(after) }, LowLimit: { issuer: lowAcct }, HighLimit: { issuer: highAcct } }, PreviousFields: { Balance: { currency: cur, issuer: "rrrrrrrrrrrrrrrrrrrrBZbvji", value: String(before) } } } });

test("guard: only unsigned Payment/OfferCreate simulate; no submit/sign, keys, blobs or signatures; approved hosts only", () => {
  assert.deepStrictEqual([...S.ALLOWED_METHODS].sort(), ["account_lines", "account_offers", "account_tx", "book_offers", "ripple_path_find", "server_info", "simulate"]);
  for (const m of ["submit", "submit_multisigned", "sign", "sign_for", "wallet_propose", "tx"]) assert.throws(() => S.assertSafe(m, {}), /refused/);
  const tx = { TransactionType: "Payment", Account: SRC, Destination: DST, Amount: "1" };
  assert.doesNotThrow(() => S.assertSafe("simulate", { tx_json: tx }));
  assert.throws(() => S.assertSafe("simulate", { tx_blob: "AB" }));
  assert.throws(() => S.assertSafe("simulate", { tx_json: tx, binary: true }));
  assert.throws(() => S.assertSafe("simulate", { tx_json: Object.assign({ TxnSignature: "AA" }, tx) }), /no keys/);
  assert.throws(() => S.assertSafe("simulate", { tx_json: Object.assign({ SigningPubKey: "02" }, tx) }), /no keys/);
  assert.throws(() => S.assertSafe("simulate", { tx_json: Object.assign({}, tx), secret: "s" }), /no keys/);
  assert.throws(() => S.assertSafe("simulate", { tx_json: Object.assign({}, tx, { Signers: [] }) }), /no keys/);
  assert.throws(() => S.assertSafe("simulate", { tx_json: Object.assign({}, tx, { TransactionType: "AccountSet" }) }), /only Payment/);
  assert.throws(() => S.assertSafe("simulate", {}));
  for (const h of ["xrplcluster.com", "s2.ripple.com", "s1.ripple.com"]) assert.doesNotThrow(() => S.assertHost(h));
  assert.throws(() => S.assertHost("evil.example"));
  assert.throws(() => new S.Rpc({ hosts: ["evil.example"] }));
  const src = fs.readFileSync(path.join(__dirname, "simulate.js"), "utf8");
  assert.ok(!/call\(\s*["'`](submit|sign)/i.test(src));
});

test("Rpc: posts JSON-RPC over https, throttles, fails over host on rotate, surfaces rpc errors but keeps simulate engine results", async () => {
  const seen = [];
  const fake = async (url, o) => { seen.push([url, JSON.parse(o.body)]); const m = JSON.parse(o.body).method;
    return { ok: true, json: async () => (m === "simulate" ? { result: { status: "error", engine_result: "tecPATH_DRY" } } : m === "book_offers" ? { result: { status: "error", error: "slowDown" } } : { result: { status: "success", ok: 1 } }) }; };
  const rpc = new S.Rpc({ fetch: fake, gapMs: 0 });
  assert.strictEqual(rpc.host, "s2.ripple.com");
  assert.strictEqual((await rpc.call("server_info", {})).ok, 1);
  assert.match(seen[0][0], /^https:\/\/s2\.ripple\.com\/$/); assert.deepStrictEqual(seen[0][1].params, [{}]);
  const r = await rpc.call("simulate", { tx_json: { TransactionType: "Payment", Account: SRC } }); assert.strictEqual(r.engine_result, "tecPATH_DRY");
  await assert.rejects(() => rpc.call("book_offers", {}), /slowDown/);
  rpc.rotate(); assert.strictEqual(rpc.host, "s1.ripple.com");
  await assert.rejects(() => rpc.call("submit", {}), /refused/); assert.strictEqual(seen.length, 3);
});

test("deliveredOf / iouDelta / outcome parse simulate metadata (low and high side, ACCOUNT_ONE balance issuer)", () => {
  const res = { engine_result: "tesSUCCESS", meta: { delivered_amount: { currency: B.currency, issuer: B.issuer, value: "117.5" }, AffectedNodes: [
    line(A.issuer < SRC ? A.issuer : SRC, A.issuer < SRC ? SRC : A.issuer, A.currency, 0, 0), // untouched shape guard (ignored below if same)
  ] } };
  assert.strictEqual(S.deliveredOf(res), 117.5);
  assert.strictEqual(S.deliveredOf({ meta: { DeliveredAmount: "2500000" } }), 2.5);
  assert.strictEqual(S.deliveredOf({ meta: { delivered_amount: "unavailable" } }), null);
  assert.strictEqual(S.deliveredOf({}), null);
  // source is the HIGH account: RippleState balance (low point of view) rises as the source pays out? low=issuer: balance = what issuer owes... high account holds => negative balance
  const hi = { engine_result: "tesSUCCESS", meta: { delivered_amount: { currency: B.currency, issuer: B.issuer, value: "100" }, AffectedNodes: [line("rLOWISSUER", SRC, A.currency, -500, -400)].map((n) => { n.ModifiedNode.FinalFields.LowLimit.issuer = "rLOWISSUER"; return n; }) } };
  // use the real issuer as the counterparty so the helper accepts the line
  hi.meta.AffectedNodes = [line(A.issuer, SRC, A.currency, -500, -400)]; // (A.issuer sorts below SRC in this fixture: treat as low)
  assert.strictEqual(S.iouDelta(hi.meta, SRC, A), -100); // high-side balance -500 -> -400 means account's holding fell by 100... sign flipped for high side
  const lo = { AffectedNodes: [line(SRC, A.issuer, A.currency, 500, 400)] };
  assert.strictEqual(S.iouDelta(lo, SRC, A), -100);
  const gain = { AffectedNodes: [line(SRC, A.issuer, A.currency, 400, 500)] };
  assert.strictEqual(S.iouDelta(gain, SRC, A), 100);
  assert.strictEqual(S.iouDelta({ AffectedNodes: [line(MM, A.issuer, A.currency, 1, 2)] }, SRC, A), null); // other account's line
  assert.strictEqual(S.iouDelta({ AffectedNodes: [line(SRC, "rOTHERISSUER", A.currency, 1, 2)] }, SRC, A), null); // wrong counterparty
  const ok = S.outcome({ engine_result: "tesSUCCESS", meta: { delivered_amount: { currency: B.currency, issuer: B.issuer, value: "117" }, AffectedNodes: [line(SRC, A.issuer, A.currency, 500, 400)] } }, SRC, A);
  assert.deepStrictEqual([ok.ok, ok.delivered, ok.spent, ok.code], [true, 117, 100, "tesSUCCESS"]); assert.ok(Math.abs(ok.rate - 1.17) < 1e-12);
  const dry = S.outcome({ engine_result: "tecPATH_DRY", meta: { AffectedNodes: [] } }, SRC, A); assert.deepStrictEqual([dry.ok, dry.rate, dry.code], [false, null, "tecPATH_DRY"]);
  assert.strictEqual(S.outcome({ engine_result: "tesSUCCESS", meta: { delivered_amount: "1", AffectedNodes: [] } }, SRC, A).ok, false); // nothing spent => not a fill
});

test("xrpDelta and touchedOffers (self-trade detector)", () => {
  const meta = { AffectedNodes: [{ ModifiedNode: { LedgerEntryType: "AccountRoot", FinalFields: { Account: SRC, Balance: "1000000" }, PreviousFields: { Balance: "1010000" } } },
    { DeletedNode: { LedgerEntryType: "Offer", FinalFields: { Account: MM } } }, { ModifiedNode: { LedgerEntryType: "Offer", FinalFields: { Account: DST } } }] };
  assert.strictEqual(S.xrpDelta(meta, SRC), -0.01);
  assert.strictEqual(S.touchedOffers(meta, [SRC]), 0); assert.strictEqual(S.touchedOffers(meta, [SRC, DST]), 1); assert.strictEqual(S.touchedOffers(meta, [MM, DST]), 2);
});

test("bps / median / pickAlternative / describePaths", () => {
  assert.strictEqual(S.bps(1.1, 1), 1000); assert.strictEqual(S.bps(0.99, 1), -100); assert.strictEqual(S.bps(null, 1), null); assert.strictEqual(S.bps(1, 0), null);
  assert.strictEqual(S.median([3, 1, 2]), 2); assert.strictEqual(S.median([1, 2, null, 3, 4]), 2.5); assert.strictEqual(S.median([]), null);
  const r = { alternatives: [{ source_amount: { value: "120" }, paths_computed: [[{ currency: "XRP" }]] }, { source_amount: { value: "100" }, paths_computed: [[{ currency: "USD", issuer: B.issuer }]] }, { source_amount: "5" }] };
  const p = S.pickAlternative(r, A); assert.strictEqual(p.s, 100); assert.deepStrictEqual(S.describePaths(p.paths), ["USD.hub8"]);
  assert.strictEqual(S.pickAlternative({ alternatives: [] }, A), null); assert.strictEqual(S.pickAlternative({}, A), null);
  assert.deepStrictEqual(S.describePaths([[{ currency: "XRP" }, { currency: "EUR", issuer: B.issuer }], [{ account: "r" }]]), ["XRP>EUR.hub8", "acct"]);
});

test("buildVariants: a=pathfinder paths, b=forced XRP bridge + tfNoRippleDirect, c=default, d=bridge+default; all partial, unsigned", () => {
  const pfPaths = [[{ currency: "XRP", type: 16 }]];
  const v = S.buildVariants({ A, B, src: SRC, dst: DST, sendMax: 100, destAmt: 117, pfPaths });
  assert.deepStrictEqual(Object.keys(v).sort(), ["a", "b", "c", "d"]);
  for (const tx of Object.values(v)) {
    assert.strictEqual(tx.TransactionType, "Payment"); assert.strictEqual(tx.Account, SRC); assert.strictEqual(tx.Destination, DST);
    assert.deepStrictEqual(tx.SendMax, { currency: A.currency, issuer: A.issuer, value: "100" });
    assert.strictEqual(tx.Amount.value, "175.5"); assert.ok(tx.Flags & S.TF_PARTIAL);
    for (const k of ["TxnSignature", "SigningPubKey", "Signers", "tx_blob"]) assert.ok(!(k in tx));
    assert.doesNotThrow(() => S.assertSafe("simulate", { tx_json: tx }));
  }
  assert.deepStrictEqual(v.a.Paths, pfPaths); assert.ok(!(v.a.Flags & S.TF_NO_DIRECT));
  assert.deepStrictEqual(v.b.Paths, [[{ currency: "XRP", type: 16 }, { currency: B.currency, issuer: B.issuer, type: 48 }]]); assert.ok(v.b.Flags & S.TF_NO_DIRECT);
  assert.ok(!("Paths" in v.c)); assert.ok(!(v.c.Flags & S.TF_NO_DIRECT));
  assert.deepStrictEqual(v.d.Paths, v.b.Paths); assert.ok(!(v.d.Flags & S.TF_NO_DIRECT));
  assert.ok(!("a" in S.buildVariants({ A, B, src: SRC, dst: DST, sendMax: 1, destAmt: 1, pfPaths: [] })));
});

test("combos: 6 IOU pairs x 2 directions x 3 sizes (25/75/250 XRP)", () => {
  const c = S.combos(); assert.strictEqual(c.length, 36);
  assert.deepStrictEqual([...new Set(c.map((x) => x.size))], [25, 75, 250]);
  assert.ok(c.find((x) => x.A === "USD_GH" && x.B === "RLUSD")); assert.ok(c.find((x) => x.A === "RLUSD" && x.B === "USD_GH"));
});

test("summarise: per pair/size ok-rates and b-vs-a / b-vs-c advantage", () => {
  const mk = (a, b, c, d) => ({ t: "sim", A: "USD_GH", B: "RLUSD", size_xrp: 25, v: { a: a && { ok: true, rate: a }, b: b && { ok: true, rate: b }, c: c ? { ok: true, rate: c } : { ok: false }, d: d && { ok: true, rate: d } } });
  const t = S.summarise([mk(0.72, 0.846, 0.72, 0.846), mk(0.72, 0.8316, 0.72, 0.84), mk(null, 0.85, 0.72, 0.85), { t: "err" }]);
  assert.strictEqual(t.length, 1); const r = t[0];
  assert.deepStrictEqual([r.pair, r.size_xrp, r.samples, r.b_vs_a_n, r.pf_with_path], ["USD_GH>RLUSD", 25, 3, 2, 2]);
  assert.ok(r.b_vs_a_bps_median > 1500 && r.b_vs_a_bps_median < 1700); assert.strictEqual(r.b_vs_a_share_over_10bps, 1);
  assert.deepStrictEqual([r.ok_rate.a, r.ok_rate.b, r.ok_rate.c], [0.667, 1, 1]);
  assert.ok(r.b_vs_c_bps_median > 1500);
});

test("sampleOnce with a fake rpc: pathfind then four simulates on the same SendMax; tainted self-trades and absurd rates are rejected", async () => {
  const calls = [];
  const meta = (spent, deliv, extra) => ({ delivered_amount: { currency: B.currency, issuer: B.issuer, value: String(deliv) }, AffectedNodes: [line(SRC, A.issuer, A.currency, 1000, 1000 - spent)].concat(extra || []) });
  const rpc = { host: "s2.ripple.com", call: async (m, p) => {
    calls.push(m);
    if (m === "ripple_path_find") return { alternatives: [{ source_amount: { value: "100" }, paths_computed: [[{ currency: B.currency, issuer: B.issuer }]] }] };
    const tx = p.tx_json; const bridge = !!(tx.Flags & S.TF_NO_DIRECT);
    if (!bridge && (!tx.Paths || !tx.Paths[0].some((st) => st.currency === "XRP"))) return { engine_result: "tesSUCCESS", ledger_index: 1, meta: meta(100, 117) };
    if (bridge) return { engine_result: "tesSUCCESS", ledger_index: 1, meta: meta(100, 125) };
    return { engine_result: "tesSUCCESS", ledger_index: 1, meta: meta(100, 125, [{ ModifiedNode: { LedgerEntryType: "Offer", FinalFields: { Account: SRC } } }]) };
  } };
  const ctx = { px: { RLUSD: 0.74, USD_GH: 0.868 }, src: { RLUSD: SRC }, dst: { USD_GH: DST } };
  const row = await S.sampleOnce(rpc, ctx, { A: "RLUSD", B: "USD_GH", size: 75 });
  assert.deepStrictEqual(calls, ["ripple_path_find", "simulate", "simulate", "simulate", "simulate"]);
  assert.strictEqual(row.t, "sim"); assert.strictEqual(row.sendMax, 100); assert.strictEqual(row.pf_ok, true);
  assert.strictEqual(row.v.c.rate, 1.17); assert.strictEqual(row.v.a.ok, true); assert.strictEqual(row.v.b.rate, 1.25);
  assert.strictEqual(row.v.d.ok, false); assert.strictEqual(row.v.d.tainted, "self_offer");
  assert.ok(Math.abs(row.b_vs_a_bps - 683.76) < 0.1); assert.strictEqual(row.d_vs_a_bps, null);
  const none = await S.sampleOnce(rpc, { px: {}, src: {}, dst: {} }, { A: "RLUSD", B: "USD_GH", size: 25 }); assert.strictEqual(none.t, "skip");
  const nopf = { host: "x", call: async (m, p) => { if (m === "ripple_path_find") throw new Error("timeout"); return { engine_result: "tesSUCCESS", meta: meta(100, 900) }; } }; // 9x the mid rate: absurd
  const bad = await S.sampleOnce(nopf, ctx, { A: "RLUSD", B: "USD_GH", size: 25 });
  assert.strictEqual(bad.pf_ok, false); assert.match(bad.pf_err, /timeout/); assert.ok(!("a" in bad.v)); assert.strictEqual(bad.v.b.tainted, "rate_vs_mid>50%"); assert.strictEqual(bad.v.b.ok, false);
});

test("roundTrips and persistence: bridge both ways vs default; per-round medians", () => {
  const row = (round, A, B, rb, rc, bva) => ({ t: "sim", round, ts: `2026-12-05T22:0${round}:00Z`, A, B, size_xrp: 25, b_vs_a_bps: bva, v: { b: { ok: true, rate: rb }, c: rc ? { ok: true, rate: rc } : { ok: false } } });
  const rows = [row(1, "RLUSD", "USD_GH", 1.17, 1.125, 400), row(1, "USD_GH", "RLUSD", 0.846, 0.722, 1700), row(2, "RLUSD", "USD_GH", 1.16, 1.125, 300), row(2, "USD_GH", "RLUSD", 0.846, null, null)];
  const bpsRef = S.bps(1.125 * 0.722, 1); const rt = S.roundTrips(rows); assert.strictEqual(rt.length, 1);
  assert.strictEqual(rt[0].pair, "RLUSD<>USD_GH"); assert.strictEqual(rt[0].n, 2);
  assert.ok(Math.abs(rt[0].bridge_roundtrip_bps_median - ((1.17 * 0.846 - 1) + (1.16 * 0.846 - 1)) / 2 * 1e4) < 0.5); assert.strictEqual(rt[0].default_roundtrip_bps_median, bpsRef); assert.ok(rt[0].bridge_roundtrip_bps_median < 0); // fees + spreads: no free loop
  const ps = S.persistence(rows); assert.deepStrictEqual(ps.map((x) => [x.round, x.n]), [[1, 2], [2, 1]]); assert.strictEqual(ps[0].median_b_vs_a_bps, 1050);
  assert.strictEqual(S.persistence([]), null);
});
