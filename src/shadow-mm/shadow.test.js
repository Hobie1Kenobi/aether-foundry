"use strict";

// Mainnet shadow MM: read-only guard, book/AMM parsing, conservative fill model, accounting, fees,
// tick journaling with a fake read-only RPC, kill switch, and the graduation scorecard. No network.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ReadOnlyRpc, assertReadOnly } = require("./rpc");
const market = require("./market");
const sim = require("./sim");
const shadow = require("./shadow");
const scorecard = require("./scorecard");

const POLICY = shadow.loadPolicy();
const AMM = "rAMMxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const HEX = POLICY.pair.quote_currency_hex;
const ISS = POLICY.pair.quote_issuer;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "shadow-mm-"));

test("rpc refuses every non-read method, key-bearing params and non-mainnet hosts", async () => {
  for (const m of ["submit", "sign", "sign_for", "submit_multisigned", "wallet_propose", "channel_authorize", "ledger_accept"]) {
    assert.throws(() => assertReadOnly(m, {}), /not a read-only method/);
  }
  assert.throws(() => assertReadOnly("account_info", { account: "r1", secret: "s..." }), /refused/);
  assert.throws(() => assertReadOnly("book_offers", { nested: { tx_blob: "AA" } }), /refused/);
  assert.throws(() => new ReadOnlyRpc({ hosts: ["https://testnet.xrpl-labs.com"] }), /not an approved public mainnet host/);
  let called = 0;
  const rpc = new ReadOnlyRpc({ fetch: async () => { called += 1; return { json: async () => ({ result: {} }) }; } });
  await assert.rejects(rpc.call("submit", { tx_blob: "00" }), /not a read-only method/);
  assert.equal(called, 0, "refused before any request is sent");
});

test("shadow-mm source has no signing, wallet, seed or submit path", () => {
  for (const f of fs.readdirSync(__dirname).filter((x) => x.endsWith(".js") && !x.endsWith(".test.js"))) {
    const src = fs.readFileSync(path.join(__dirname, f), "utf8");
    assert.doesNotMatch(src, /require\(["']xrpl["']\)|Wallet\.|fromSeed|(?<!Math)\.sign\(|autofill|submitAndWait|SECRETS_FILE|_SEED/, f);
  }
});

test("rpc fails over to the next mainnet host", async () => {
  const seen = [];
  const rpc = new ReadOnlyRpc({ fetch: async (url) => { seen.push(url); if (seen.length === 1) throw new Error("down"); return { json: async () => ({ result: { info: { network_id: 0 } } }) }; } });
  const r = await rpc.call("server_info", {});
  assert.equal(r.info.network_id, 0);
  assert.deepEqual(seen, ["https://xrplcluster.com", "https://s2.ripple.com"]);
});

test("parseBook prices both sides in RLUSD per XRP, uses funded amounts, drops expired", () => {
  const asks = market.parseBook([
    { TakerGets: "20000000", TakerPays: { currency: HEX, issuer: ISS, value: "19" } },
    { TakerGets: "10000000", TakerPays: { currency: HEX, issuer: ISS, value: "9.3" }, taker_gets_funded: "5000000", taker_pays_funded: { value: "4.65" } },
    { TakerGets: "10000000", TakerPays: { currency: HEX, issuer: ISS, value: "9" }, Expiration: 100 },
  ], "ask", 200);
  assert.deepEqual(asks.map((a) => [+a[0].toFixed(4), a[1]]), [[0.93, 5], [0.95, 20]]);
  const bids = market.parseBook([{ TakerGets: { currency: HEX, issuer: ISS, value: "9.2" }, TakerPays: "10000000" }], "bid", 0);
  assert.deepEqual(bids.map((b) => [+b[0].toFixed(4), b[1]]), [[0.92, 10]]);
});

test("snapshot mid uses the better of CLOB and AMM (fee-adjusted) on each side", () => {
  const s = market.snapshot({ asks: [[0.9370, 100]], bids: [[0.9360, 100]], amm: { account: AMM, amount: "1000000000000", amount2: { value: "936500" }, trading_fee: 300 }, ledger: 5, nowMs: Date.parse("2026-12-01T00:00:00Z") });
  assert.equal(s.best_ask, 0.937);
  assert.equal(s.best_bid, 0.936);
  assert.equal(s.mid, 0.9365);
  assert.ok(s.spread_bps > 10 && s.spread_bps < 11);
  assert.equal(s.amm.price, 0.9365);
});

function ammTx(ledger, date, xrp, rlusd) {
  return { tx: { ledger_index: ledger, date }, meta: { TransactionResult: "tesSUCCESS", AffectedNodes: [
    { ModifiedNode: { LedgerEntryType: "AccountRoot", FinalFields: { Account: AMM, Balance: String(Math.round(xrp * 1e6)) } } },
    { ModifiedNode: { LedgerEntryType: "RippleState", FinalFields: { Balance: { currency: HEX, value: String(-rlusd) }, HighLimit: { issuer: AMM }, LowLimit: { issuer: ISS } } } },
  ] } };
}

test("ammPath reads post-trade AMM prices from metadata and honours the expiry cut-off", () => {
  const rows = [ammTx(10, 100, 1000000, 930000), ammTx(11, 104, 1010000, 925000), ammTx(12, 999, 900000, 990000)];
  const p = market.ammPath(rows, AMM, HEX, null, 500);
  assert.equal(p.n, 2);
  assert.ok(Math.abs(p.min - 925000 / 1010000) < 1e-12);
  assert.ok(Math.abs(p.max - 0.93) < 1e-12);
});

test("fill model: equal price never fills; trade-through fills capped by real volume and our size", () => {
  const q = { side: "bid", price: 0.93, size: 50, placed_ledger: 10, expires_ripple: 1000 };
  assert.equal(sim.fillFor(q, { asks: [[0.93, 500]], bids: [], amm_points: [], now_ripple: 900 }).size, 0, "same price: no queue priority");
  assert.equal(sim.fillFor(q, { asks: [[0.9299, 20], [0.931, 500]], bids: [], amm_points: [], now_ripple: 900 }).size, 20);
  assert.equal(sim.fillFor(q, { asks: [[0.92, 900]], bids: [], amm_points: [], now_ripple: 900 }).size, 50);
  assert.equal(sim.fillFor(q, { asks: [[0.92, 900]], bids: [], amm_points: [], now_ripple: 1001 }).size, 0, "expired quote ignores the later book");
  const ask = { side: "ask", price: 0.94, size: 50, placed_ledger: 10, expires_ripple: 1000 };
  assert.equal(sim.fillFor(ask, { asks: [], bids: [[0.9401, 7]], amm_points: [], now_ripple: 900 }).size, 7);
});

test("fill model: AMM path through our bid fills only the volume traded beyond our price", () => {
  const k = 1000000 * 930000;
  const q = { side: "bid", price: 0.93, size: 1e9, placed_ledger: 10, expires_ripple: 1000 };
  const pmin = 0.929;
  const f = sim.fillFor(q, { asks: [], bids: [], amm_points: [{ ledger: 11, date: 500, price: pmin, k }], now_ripple: 900 });
  assert.ok(Math.abs(f.size - (Math.sqrt(k / pmin) - Math.sqrt(k / 0.93))) < 1e-6);
  assert.equal(f.via, "amm");
  assert.equal(sim.fillFor(q, { asks: [], bids: [], amm_points: [{ ledger: 10, date: 500, price: pmin, k }], now_ripple: 900 }).size, 0, "same-ledger move predates the quote");
  assert.equal(sim.fillFor(q, { asks: [], bids: [], amm_points: [{ ledger: 11, date: 1001, price: pmin, k }], now_ripple: 900 }).size, 0, "after expiry");
});

test("accounting: a round trip realizes the spread and edge = (realized + unrealized)/mid - fees", () => {
  const st = sim.newVariant({ id: "T", half_spread: 0.002 }, 1.0, POLICY, "t");
  sim.applyFill(st, "bid", 0.99, 100);
  sim.applyFill(st, "ask", 1.01, 60);
  assert.ok(Math.abs(st.realized_rlusd - 60 * 0.02) < 1e-9);
  assert.equal(+st.pos.toFixed(9), 40);
  st.fees_xrp = 0.001; st.xrp -= 0.001;
  const m = sim.marks(st, 1.005);
  const expect = (st.realized_rlusd + st.pos * (1.005 - st.avg)) / 1.005 - 0.001;
  assert.ok(Math.abs(m.edge_vs_hold_xrp - expect) < 1e-6);
});

test("quotes reuse the sandbox MM: two levels per side, skewed when long, post-only, balance-clipped", () => {
  const st = sim.newVariant({ id: "T", half_spread: 0.002 }, 1.0, POLICY, "t");
  const flat = sim.planQuotes(st, { mid: 1.0, best_bid: 0.9995, best_ask: 1.0005 }, POLICY).quotes;
  assert.equal(flat.length, 4);
  assert.deepEqual(flat.map((q) => q.price).sort(), [0.996, 0.998, 1.002, 1.004]);
  sim.applyFill(st, "bid", 1.0, 200); // long XRP
  const long = sim.planQuotes(st, { mid: 1.0, best_bid: 0.9995, best_ask: 1.0005 }, POLICY).quotes;
  const bidSz = long.filter((q) => q.side === "bid").reduce((a, q) => a + q.size, 0);
  const askSz = long.filter((q) => q.side === "ask").reduce((a, q) => a + q.size, 0);
  assert.ok(bidSz < askSz, "long inventory shrinks bids");
  const crossed = sim.planQuotes(sim.newVariant({ id: "T", half_spread: 0.002 }, 1.0, POLICY, "t"), { mid: 1.0, best_bid: 0.9, best_ask: 0.997 }, POLICY).quotes;
  assert.ok(crossed.every((q) => q.side === "ask" || q.price < 0.997), "post-only: no bid at/above the live ask");
  const poor = sim.newVariant({ id: "T", half_spread: 0.002 }, 1.0, POLICY, "t");
  poor.rlusd = 10;
  assert.ok(sim.planQuotes(poor, { mid: 1.0, best_bid: 0.9995, best_ask: 1.0005 }, POLICY).quotes.filter((q) => q.side === "bid").reduce((a, q) => a + q.size * q.price, 0) <= 10 + 1e-9);
});

test("fees: placement = 1 OfferCreate per quote, refresh = cancel + create, resting = free", () => {
  const st = sim.newVariant({ id: "T", half_spread: 0.002 }, 1.0, POLICY, "t");
  const mk = (mid, t) => ({ mid, best_bid: mid - 0.0005, best_ask: mid + 0.0005, ledger: t, ripple_time: t });
  const empty = { asks: [], bids: [], amm_points: [], now_ripple: 0 };
  const a = sim.stepVariant(st, mk(1.0, 100), Object.assign({}, empty, { now_ripple: 100 }), POLICY, { fee_drops: 12 });
  assert.equal(a.txs, 4); assert.equal(a.tx_fee_xrp, 0.000048);
  const b = sim.stepVariant(st, mk(1.0002, 190), Object.assign({}, empty, { now_ripple: 190 }), POLICY, { fee_drops: 12 });
  assert.equal(b.txs, 0); assert.equal(b.requoted, false);
  const c = sim.stepVariant(st, mk(1.005, 280), Object.assign({}, empty, { now_ripple: 280 }), POLICY, { fee_drops: 12 });
  assert.equal(c.txs, 8, "4 live quotes refreshed = 4 cancels + 4 creates");
  const d = sim.stepVariant(st, mk(1.005, 900), Object.assign({}, empty, { now_ripple: 900 }), POLICY, { fee_drops: 12 });
  assert.equal(d.txs, 4, "expired quotes cost no cancel");
  assert.ok(Math.abs(st.fees_xrp - 16 * 12 / 1e6) < 1e-12);
});

function fakeRpc(state) {
  const calls = [];
  return { calls, lastHost: "https://xrplcluster.com", call: async (method, params) => {
    calls.push(method);
    if (method === "server_info") return { info: { network_id: state.net === undefined ? 0 : state.net, load_factor: 1, validated_ledger: { seq: state.ledger, base_fee_xrp: 0.00001 } } };
    if (method === "book_offers" && params.taker_gets.currency === "XRP") return { ledger_index: state.ledger, offers: state.asks.map(([p, q]) => ({ TakerGets: String(Math.round(q * 1e6)), TakerPays: { currency: HEX, issuer: ISS, value: String(p * q) } })) };
    if (method === "book_offers") return { ledger_index: state.ledger, offers: state.bids.map(([p, q]) => ({ TakerGets: { currency: HEX, issuer: ISS, value: String(p * q) }, TakerPays: String(Math.round(q * 1e6)) })) };
    if (method === "amm_info") return { amm: { account: AMM, amount: "1000000000000", amount2: { currency: HEX, issuer: ISS, value: String(state.ammPrice * 1e6) }, trading_fee: 300 } };
    if (method === "account_tx") return { transactions: state.ammTx || [] };
    throw new Error(`unexpected ${method}`);
  } };
}

test("tick journals labelled simulated rows, detects a trade-through fill, and honours the kill switch", async () => {
  const dir = tmp();
  const env = { SHADOW_MM_JOURNAL: path.join(dir, "j.jsonl"), SHADOW_MM_STATE: path.join(dir, "s.json"), SHADOW_MM_KILL_FILE: path.join(dir, "SHADOW-PAUSE") };
  const mstate = { ledger: 100, asks: [[1.0005, 1000]], bids: [[0.9995, 1000]], ammPrice: 1.0 };
  const rpc = fakeRpc(mstate);
  let t = Date.parse("2026-12-01T00:00:00Z");
  const ctx = shadow.buildContext(env, { rpc, clock: () => new Date(t) });
  const r1 = await shadow.tick(ctx);
  assert.equal(r1.label, "mainnet shadow, simulated, no orders, not revenue");
  assert.equal(r1.orders_placed, 0); assert.equal(r1.mainnet, true); assert.equal(r1.simulated, true);
  assert.equal(r1.variants.length, 4);
  assert.equal(r1.variants[3].id, "SHADOW_MM_HS08CB");
  assert.match(r1.variants[3].ref_source, /dex_mid/);
  const hs20bid = r1.variants[0].quotes.find((q) => q.side === "bid").price;
  t += 90000; mstate.ledger = 120;
  mstate.asks = [[hs20bid - 0.0001, 10], [1.0005, 1000]]; // a real ask now rests through our best bid
  const r2 = await shadow.tick(ctx);
  assert.equal(r2.variants[0].fills.length, 1);
  assert.equal(r2.variants[0].fills[0].size, 10);
  assert.equal(r2.variants[2].fills.length, 0, "the wider variant's bid was not traded through");
  assert.ok(rpc.calls.includes("account_tx"));
  assert.ok(!rpc.calls.some((m) => /submit|sign/.test(m)));
  fs.writeFileSync(env.SHADOW_MM_KILL_FILE, "");
  t += 90000;
  const r3 = await shadow.tick(ctx);
  assert.equal(r3.decision, "paused");
  const rows = fs.readFileSync(env.SHADOW_MM_JOURNAL, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.label === "mainnet shadow, simulated, no orders, not revenue" && r.orders_placed === 0));
  const persisted = JSON.parse(fs.readFileSync(env.SHADOW_MM_STATE, "utf8"));
  assert.equal(persisted.variants.SHADOW_MM_HS20.fills, 1, "state survives a restart");
});

test("tick refuses a non-mainnet network id", async () => {
  const dir = tmp();
  const ctx = shadow.buildContext({ SHADOW_MM_JOURNAL: path.join(dir, "j.jsonl"), SHADOW_MM_STATE: path.join(dir, "s.json"), SHADOW_MM_KILL_FILE: path.join(dir, "K") },
    { rpc: fakeRpc({ net: 1, ledger: 1, asks: [], bids: [], ammPrice: 1 }) });
  const r = await shadow.tick(ctx);
  assert.equal(r.decision, "refused: network");
});

function rowsFor(days, pnlPerDay, ddDip) {
  const out = [];
  const start = Date.parse("2026-12-01T12:00:00Z");
  const per = 16;
  for (let i = 0; i <= days * per; i += 1) {
    const ts = new Date(start + i * (86400000 / per)).toISOString();
    let pnl = (pnlPerDay * i) / per;
    if (ddDip && i === per * 3) pnl -= ddDip;
    out.push({ ts, decision: "simulated", market: { mid: 1, spread_bps: 5 }, variants: POLICY.variants.map((v) => ({ id: v.id, equity_xrp: 1000 + pnl, pnl_xrp: pnl, hold_xrp: 1000, edge_vs_hold_xrp: pnl, realized_xrp: pnl, unrealized_xrp: 0, fees_xrp_total: 0.01, fill_count_total: i, fill_xrp_total: i, tx_count_total: i, inventory_xrp: 0, max_drawdown_pct: 0 })) });
  }
  return out;
}

test("scorecard: bar met after 14+ days positive with small drawdown; not met when short or deep drawdown", () => {
  const pol = Object.assign({}, POLICY, { interval_ms: 86400000 / 16 });
  const ok = scorecard.score(rowsFor(15, 2), pol);
  assert.equal(ok.variants[0].bar_met, true);
  assert.equal(ok.graduation.any_variant_met, true);
  assert.equal(ok.variants[0].daily.length >= 15, true);
  const short = scorecard.score(rowsFor(5, 2), pol);
  assert.equal(short.variants[0].bar_met, false);
  assert.match(short.variants[0].bar_reasons[0], /needs 14 days/);
  const deep = scorecard.score(rowsFor(15, 2, 60), pol);
  assert.equal(deep.variants[0].bar_met, false);
  assert.ok(deep.variants[0].bar_reasons.some((r) => /drawdown/.test(r)));
  assert.match(scorecard.render(ok), /graduation bar: MET/);
});

test("HS08CB quotes around the Coinbase-anchored price after a basis warm-up, and keeps its own clock", async () => {
  const dir = tmp();
  const env = { SHADOW_MM_JOURNAL: path.join(dir, "j.jsonl"), SHADOW_MM_STATE: path.join(dir, "s.json"), SHADOW_MM_KILL_FILE: path.join(dir, "K") };
  const mstate = { ledger: 100, asks: [[1.0005, 1000]], bids: [[0.9995, 1000]], ammPrice: 1.0 };
  let cb = 0.98; // Coinbase 2% below the DEX: basis = 1/0.98
  const ctx = shadow.buildContext(env, { rpc: fakeRpc(mstate), cb: async () => cb, clock: (() => { let t = Date.parse("2026-12-01T00:00:00Z"); return () => new Date((t += 90000)); })() });
  let last;
  for (let i = 0; i < 11; i += 1) { mstate.ledger += 20; last = await shadow.tick(ctx); }
  const v = last.variants[3];
  assert.equal(v.ref_source, "coinbase");
  assert.ok(Math.abs(v.anchor_mid - 1.0) < 1e-6, "anchor = CB mid x basis = DEX mid while they agree");
  cb = 0.99; // Coinbase jumps ~1%: anchor moves, bids/asks follow it, not the stale DEX mid
  mstate.ledger += 20; last = await shadow.tick(ctx);
  assert.ok(last.variants[3].anchor_mid > 1.005);
  assert.ok(last.variants[3].quotes.every((q) => q.side !== "bid" || q.price < last.market.best_ask), "post-only still enforced");
  assert.equal(last.orders_placed, 0);
});
