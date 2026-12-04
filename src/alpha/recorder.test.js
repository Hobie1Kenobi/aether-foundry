"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { assertReadOnly, assertHost } = require("./ws-readonly");
const { L3Book, parseOfferEvents, parseAmmBalances } = require("./book");
const { pairsResolved } = require("./recorder");

const RL = { currency: "524C555344000000000000000000000000000000", issuer: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De" };
const pair = pairsResolved().find((p) => p.id === "XRP/RLUSD");

test("read-only ws refuses submit/sign and secrets, and non-mainnet hosts", () => {
  assert.throws(() => assertReadOnly("submit", {}), /not read-only/);
  assert.throws(() => assertReadOnly("sign", {}), /not read-only/);
  assert.throws(() => assertReadOnly("book_offers", { secret: "x" }), /refused/);
  assert.throws(() => assertReadOnly("ledger", { transactions: true }), /heavy/);
  assert.doesNotThrow(() => assertReadOnly("book_offers", { taker_gets: { currency: "XRP" } }));
  assert.throws(() => assertHost("wss://s.altnet.rippletest.net:51233"), /not an approved/);
  assert.throws(() => assertHost("https://xrplcluster.com"), /wss only/);
  assert.doesNotThrow(() => assertHost("wss://s2.ripple.com"));
});

test("L3 book: snapshot honours funded size; levels aggregate best-first", () => {
  const b = new L3Book(pair);
  b.loadSnapshot(
    [{ index: "A1", Account: "rA", Sequence: 1, TakerGets: "100000000", TakerPays: { ...RL, value: "79" } },
      { index: "A2", Account: "rB", Sequence: 2, TakerGets: "50000000", TakerPays: { ...RL, value: "39.5" }, taker_gets_funded: "20000000", taker_pays_funded: { ...RL, value: "15.8" } }],
    [{ index: "B1", Account: "rC", Sequence: 3, TakerGets: { ...RL, value: "78" }, TakerPays: "100000000" }], 10);
  const asks = b.levels("a", 5);
  assert.deepStrictEqual(asks[0], [0.79, 120, 2]);
  assert.deepStrictEqual(b.levels("b", 5)[0], [0.78, 100, 1]);
});

test("metadata parse: new / partial / fill / cancel / removed, and AMM balances", () => {
  const tx = { Account: "rT" };
  const meta = { AffectedNodes: [
    { CreatedNode: { LedgerEntryType: "Offer", LedgerIndex: "N1", NewFields: { Account: "rM", Sequence: 9, TakerGets: "10000000", TakerPays: { ...RL, value: "7.9" } } } },
    { ModifiedNode: { LedgerEntryType: "Offer", LedgerIndex: "P1", FinalFields: { Account: "rP", Sequence: 4, TakerGets: { ...RL, value: "39" }, TakerPays: "50000000" }, PreviousFields: { TakerGets: { ...RL, value: "78" }, TakerPays: "100000000" } } },
    { DeletedNode: { LedgerEntryType: "Offer", LedgerIndex: "F1", FinalFields: { Account: "rF", Sequence: 5, TakerGets: "0", TakerPays: { ...RL, value: "0" } }, PreviousFields: { TakerGets: "10000000", TakerPays: { ...RL, value: "7.9" } } } },
    { DeletedNode: { LedgerEntryType: "Offer", LedgerIndex: "C1", FinalFields: { Account: "rT", Sequence: 6, TakerGets: "10000000", TakerPays: { ...RL, value: "8" } } } },
    { DeletedNode: { LedgerEntryType: "Offer", LedgerIndex: "R1", FinalFields: { Account: "rZ", Sequence: 7, TakerGets: "10000000", TakerPays: { ...RL, value: "8" } } } },
    { ModifiedNode: { LedgerEntryType: "AccountRoot", FinalFields: { Account: "rAMM", Balance: "2000000000" } } },
    { ModifiedNode: { LedgerEntryType: "RippleState", FinalFields: { Balance: { currency: RL.currency, issuer: "rrrrrrrrrrrrrrrrrrrrBZbvji", value: "-1500" }, LowLimit: { issuer: RL.issuer }, HighLimit: { issuer: "rAMM" } } } },
  ] };
  const ev = parseOfferEvents(tx, meta, [pair], 11);
  assert.deepStrictEqual(ev.map((e) => e.op), ["new", "part", "fill", "cxl", "rm"]);
  assert.strictEqual(ev[1].s, "b"); assert.strictEqual(ev[1].d, 50);
  const amm = parseAmmBalances(meta, new Set(["rAMM"]));
  assert.strictEqual(amm.rAMM.XRP, 2000);
  assert.strictEqual(amm.rAMM[`${RL.currency}.${RL.issuer}`], 1500);
});
