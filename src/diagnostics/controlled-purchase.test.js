"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const xrpl = require("xrpl");
const anchors = require("../director/anchors");
const config = require("../missions/config");
const { control, view } = require("../missions/engine");
const { releasePassedWindow } = require("../missions/submit");
const { invoiceIdField } = require("../missions/x402-deliver");
const { buildSignaturePayload } = require("../x402-outbound-guard");
const { writePrivateAccount, writeHandover } = require("./account-file");
const { startSeller, SANCTIONS_PAYEE, assertDiagnosticPort, DIAGNOSTIC_PORT, TESTNET_WS, fulfill } = require("./controlled-seller");
const { isolatedEnv } = require("../test-support/child-harness");
const {
  PERMANENT_HOLD,
  PHRASE,
  REAUTHORIZE_PHRASE,
  officialScheme,
  consumeAttempt,
  inspectUncertain,
  ledgerEndpoint,
  reauthorizeAttempt,
  runControlledPurchase,
} = require("./controlled-purchase");

const TOKEN = "mission-internal-16";
const NOW = "2026-11-06T18:00:00.000Z";
const NOV8 = "2026-11-08T18:00:00.000Z";
const NOV9 = "2026-11-09T18:00:00.000Z";
const DIAG_TOKEN = "diagnostic-token-32-characters-min";
const HOUSE = anchors.WALLETS.W0.address;

function tmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "diag-purchase-"));
  const ledger = path.join(home, "ledger");
  fs.mkdirSync(ledger);
  fs.writeFileSync(path.join(home, "worker.json"), JSON.stringify({ asleep: true }));
  return { home, ledger };
}

function seedLegacy(ledger, drops) {
  const mission = {
    id: PERMANENT_HOLD,
    status: "uncertain",
    hold: "unsubmitted",
    budget: { budget_drops: "1747", payment_drops: "1737", network_fee_drops: "10" },
    day: "2026-11-06",
    retry_blocked: true,
    signed: true,
    seller: SANCTIONS_PAYEE,
    claim: { account: "rLegacySequenceHoldAccount1", amount: "1737", fee: "10" },
    updated_at: NOW,
  };
  const lines = [
    { type: "mission.upsert", at: NOW, mission },
    { type: "budget.reserved", at: NOW, mission_id: mission.id, day: "2026-11-06", budget_drops: "1747", components: mission.budget },
    { type: "budget.uncertain", at: NOW, mission_id: mission.id, day: "2026-11-06", drops: "1747", settlement: "submit_unknown", live: true },
  ];
  if (drops) {
    lines.push({ type: "budget.spent", at: NOW, mission_id: "msnspent0000000001", day: "2026-11-06", drops, live: false });
  }
  fs.appendFileSync(path.join(ledger, "events.jsonl"), `${lines.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

function baseEnv(home, ledger, seller, payee, extra) {
  return Object.assign({
    FOUNDRY_MISSION_HOME: home,
    FOUNDRY_MISSION_LEDGER: ledger,
    FOUNDRY_DIAGNOSTIC_PHRASE: PHRASE,
    FOUNDRY_DIAGNOSTIC_TOKEN: DIAG_TOKEN,
    FOUNDRY_DIAGNOSTIC_SELLER: seller,
    FOUNDRY_DIAGNOSTIC_PAYEE: payee,
    FOUNDRY_DIAGNOSTIC_PAYMENT_DROPS: "10",
    FOUNDRY_DIAGNOSTIC_FEE_DROPS: "10",
    FOUNDRY_DIAGNOSTIC_XRPL_WSS: "wss://testnet.xrpl-labs.com",
  }, extra || {});
}

function arm(home, payer, payee) {
  const account = path.join(home, "buyer.json");
  const handover = path.join(home, "handover.json");
  writePrivateAccount(account, payer);
  writeHandover(handover, { buyer: payer.address, seller: payee });
  return {
    FOUNDRY_DIAGNOSTIC_ACCOUNT_FILE: account,
    FOUNDRY_DIAGNOSTIC_HANDOVER: handover,
    FOUNDRY_DIAGNOSTIC_LIVE: "yes",
  };
}

function socketClient(networkId, seq) {
  return {
    async request() {
      return { result: { info: { network_id: networkId == null ? 1 : networkId, validated_ledger: { seq: seq || 10000 } } } };
    },
  };
}

function ledgerRpc(buyer, seller, sequence) {
  return async (url, init) => {
    assert.equal(new URL(url).hostname, "testnet.xrpl-labs.com");
    const body = JSON.parse(init.body);
    if (body.method === "server_info") {
      return new Response(JSON.stringify({ result: { info: { network_id: 1, validated_ledger: { seq: 10000 } } } }), { status: 200 });
    }
    if (body.method === "account_info") {
      const account = body.params[0].account;
      return new Response(JSON.stringify({
        result: { validated: true, account_data: { Account: account, Sequence: account === buyer ? sequence : 1, Balance: "20000000" } },
      }), { status: 200 });
    }
    return new Response("{}", { status: 500 });
  };
}

function proof(payTo, found) {
  return async (url, init) => {
    assert.equal(url, "https://testnet.xrpl-labs.com");
    const body = JSON.parse(init.body);
    assert.equal(body.method, "tx");
    if (!found) return new Response(JSON.stringify({ result: { error: "txnNotFound", validated: false } }), { status: 200 });
    return new Response(JSON.stringify({
      result: {
        validated: true,
        hash: body.params[0].transaction,
        Destination: payTo,
        Amount: "10",
        meta: { TransactionResult: "tesSUCCESS" },
      },
    }), { status: 200 });
  };
}

function schemeFor(hashBox) {
  return {
    verify: async () => ({ isValid: true, payer: hashBox.payer || null }),
    settle: async (payload) => {
      hashBox.settles = (hashBox.settles || 0) + 1;
      hashBox.hash = xrpl.hashes.hashSignedTx(payload.payload.signedTxBlob).toUpperCase();
      return { success: true, transaction: hashBox.hash, payer: hashBox.payer || null };
    },
  };
}

describe("controlled purchase", () => {
  it("previews the shared cap, including the Nov 6 hold on later Chicago days", async () => {
    assert.equal(DIAGNOSTIC_PORT, 8795);
    assert.throws(() => assertDiagnosticPort(8794), (error) => error.code === "BIND");
    assert.throws(() => assertDiagnosticPort(8788), (error) => error.code === "BIND");
    const { home, ledger } = tmpHome();
    control(ledger, { action: "activate", confirm: config.ACTIVATE_PHRASE, token: TOKEN, now: NOW }, { token: TOKEN });
    seedLegacy(ledger);
    const before = fs.readFileSync(path.join(ledger, "events.jsonl"));
    const payee = xrpl.Wallet.generate().address;
    const hashBox = { settles: 0, payer: payee };
    const armed = await startSeller({ payTo: payee, scheme: schemeFor(hashBox) });
    try {
      const vendor = await fetch(`${armed.url}?shape=vendor`);
      const vendorBody = JSON.parse(Buffer.from(vendor.headers.get("payment-required"), "base64").toString("utf8"));
      assert.equal(Object.prototype.hasOwnProperty.call(vendorBody.accepts[0].extra, "areFeesSponsored"), false);
      const payer = xrpl.Wallet.generate();
      const tx = {
        TransactionType: "Payment",
        Account: payer.address,
        Destination: payee,
        Amount: "10",
        Fee: "10",
        Sequence: 10,
        LastLedgerSequence: 10020,
        SourceTag: vendorBody.accepts[0].extra.sourceTag,
        InvoiceID: invoiceIdField(vendorBody.accepts[0].extra.invoiceId),
      };
      const payload = buildSignaturePayload({
        required: { resource: { url: armed.url } },
        accept: vendorBody.accepts[0],
        txBlob: payer.sign(tx).tx_blob,
      });
      const rejected = await fetch(armed.url, {
        method: "POST",
        headers: { "payment-signature": Buffer.from(JSON.stringify(payload)).toString("base64") },
        body: "{}",
      });
      assert.equal(rejected.status, 402);
      assert.equal(hashBox.settles, 0);
      for (const instant of [NOW, NOV8, NOV9]) {
        const report = await runControlledPurchase(baseEnv(home, ledger, armed.url, payee), { now: instant });
        assert.equal(report.live, false);
        assert.equal(report.attempt_consumed, false);
        assert.equal(report.daily_used, "1747");
        assert.equal(report.legacy_drops, "1747");
        assert.equal(report.settled, false);
      }
      assert.equal(fs.readFileSync(path.join(ledger, "events.jsonl")).equals(before), true);
      assert.equal(fs.existsSync(path.join(home, "diagnostic-attempt.jsonl")), false);
      assert.equal(fs.existsSync(path.join(home, "diagnostic-attempt.lock")), false);
    } finally {
      await armed.close();
    }
  });

  it("refuses a reset ledger, the worker port, a house payee, and a fee-inclusive cap breach", async () => {
    const { home, ledger } = tmpHome();
    control(ledger, { action: "activate", confirm: config.ACTIVATE_PHRASE, token: TOKEN, now: NOW }, { token: TOKEN });
    const payee = xrpl.Wallet.generate().address;
    const seller = "http://127.0.0.1:8795/paid";
    await assert.rejects(() => runControlledPurchase(baseEnv(home, ledger, seller, payee), { now: NOW }), (error) => error.code === "CAP");
    const substitute = tmpHome();
    control(substitute.ledger, { action: "activate", confirm: config.ACTIVATE_PHRASE, token: TOKEN, now: NOW }, { token: TOKEN });
    fs.appendFileSync(path.join(substitute.ledger, "events.jsonl"), `${[
      JSON.stringify({ type: "mission.upsert", at: NOW, mission: { id: PERMANENT_HOLD, hold: "uncertain", signed: true, seller: SANCTIONS_PAYEE, updated_at: NOW } }),
      JSON.stringify({ type: "budget.uncertain", at: NOW, mission_id: "msnunrelated0000001", day: "2026-11-06", drops: "1747", settlement: "submit_unknown", live: true }),
    ].join("\n")}\n`);
    await assert.rejects(() => runControlledPurchase(baseEnv(substitute.home, substitute.ledger, seller, payee), { now: NOV8 }), (error) => error.code === "CAP");
    await assert.rejects(() => runControlledPurchase(baseEnv(substitute.home, substitute.ledger, seller, payee), { now: NOV9 }), (error) => error.code === "CAP");
    seedLegacy(ledger);
    fs.writeFileSync(path.join(home, "worker.json"), JSON.stringify({ asleep: false }));
    await assert.rejects(() => runControlledPurchase(baseEnv(home, ledger, seller, payee), { now: NOW }), (error) => error.code === "ASLEEP");
    fs.writeFileSync(path.join(home, "worker.json"), JSON.stringify({ asleep: true }));
    await assert.rejects(
      () => runControlledPurchase(baseEnv(home, ledger, "https://api.stablecoingateways.com/paid", payee), { now: NOW }),
      (error) => error.code === "HOST"
    );
    await assert.rejects(
      () => runControlledPurchase(baseEnv(home, ledger, "http://127.0.0.1:8794/paid", payee), { now: NOW }),
      (error) => error.code === "BIND"
    );
    await assert.rejects(
      () => runControlledPurchase(baseEnv(home, ledger, seller, HOUSE), { now: NOW }),
      (error) => error.code === "W0"
    );
    await assert.rejects(
      () => runControlledPurchase(baseEnv(home, ledger, seller, payee, { FOUNDRY_MISSION_EXECUTE: "yes" }), { now: NOW }),
      (error) => error.code === "AUTH"
    );
    fs.appendFileSync(path.join(ledger, "events.jsonl"), `${JSON.stringify({
      type: "budget.uncertain",
      at: NOW,
      mission_id: PERMANENT_HOLD,
      day: "2026-11-06",
      drops: "4998243",
      settlement: "submit_unknown",
      live: true,
    })}\n`);
    await assert.rejects(() => runControlledPurchase(baseEnv(home, ledger, seller, payee), { now: NOV8 }), (error) => error.code === "CAP");
    await assert.rejects(() => runControlledPurchase(baseEnv(home, ledger, seller, payee), { now: NOV9 }), (error) => error.code === "CAP");
    assert.equal(fs.existsSync(path.join(home, "diagnostic-attempt.jsonl")), false);
  });

  it("does not consume the attempt when the ledger read fails, and blocks a second run after a crash", async () => {
    const { home, ledger } = tmpHome();
    control(ledger, { action: "activate", confirm: config.ACTIVATE_PHRASE, token: TOKEN, now: NOW }, { token: TOKEN });
    seedLegacy(ledger);
    const payer = xrpl.Wallet.generate();
    const payee = xrpl.Wallet.generate().address;
    const seller = await startSeller({ payTo: payee, scheme: schemeFor({}) });
    const legacy = JSON.stringify(view(ledger, NOW).missions[PERMANENT_HOLD]);
    try {
      await assert.rejects(
        () => runControlledPurchase(Object.assign(baseEnv(home, ledger, seller.url, payee), arm(home, payer, payee)), {
          now: NOW,
          socketClient: socketClient(),
          fetch: async () => { throw Object.assign(new Error("timeout"), { code: "ABORT" }); },
        }),
        (error) => error.code === "ABORT"
      );
      assert.equal(fs.existsSync(path.join(home, "diagnostic-attempt.jsonl")), false);
      assert.equal(fs.existsSync(path.join(home, "diagnostic-attempt.lock")), false);
      const loose = path.join(home, "loose.json");
      fs.writeFileSync(loose, JSON.stringify({ address: payer.address, seed: payer.seed }), { mode: 0o644 });
      await assert.rejects(
        () => runControlledPurchase(baseEnv(home, ledger, seller.url, payee, {
          FOUNDRY_DIAGNOSTIC_LIVE: "yes",
          FOUNDRY_DIAGNOSTIC_ACCOUNT_FILE: loose,
          FOUNDRY_DIAGNOSTIC_HANDOVER: path.join(home, "handover.json"),
        }), { now: NOW }),
        (error) => error.code === "AUTH"
      );
      assert.equal(fs.existsSync(path.join(home, "diagnostic-attempt.lock")), false);
      fs.appendFileSync(path.join(ledger, "events.jsonl"), `${JSON.stringify({
        type: "mission.upsert",
        at: NOW,
        mission: { id: "msncurrent000000001", hold: "unsubmitted", signed: false, unsigned_tx: { Account: payer.address } },
      })}\n`);
      await assert.rejects(
        () => runControlledPurchase(baseEnv(home, ledger, seller.url, payee, {
          FOUNDRY_DIAGNOSTIC_LIVE: "yes",
          FOUNDRY_DIAGNOSTIC_ACCOUNT_FILE: path.join(home, "buyer.json"),
          FOUNDRY_DIAGNOSTIC_HANDOVER: path.join(home, "handover.json"),
        }), {
          now: NOW,
          ledgerFetch: ledgerRpc(payer.address, payee, 10),
        socketClient: socketClient(),
        }),
        (error) => error.code === "ACCOUNT"
      );
      assert.equal(fs.existsSync(path.join(home, "diagnostic-attempt.lock")), false);
    } finally {
      await seller.close();
    }

    const second = tmpHome();
    control(second.ledger, { action: "activate", confirm: config.ACTIVATE_PHRASE, token: TOKEN, now: NOW }, { token: TOKEN });
    seedLegacy(second.ledger);
    const seller2 = await startSeller({ payTo: payee, scheme: schemeFor({ payer: payer.address }) });
    try {
      await assert.rejects(
        () => runControlledPurchase(Object.assign(baseEnv(second.home, second.ledger, seller2.url, payee), arm(second.home, payer, payee)), {
          now: NOW,
          ledgerFetch: ledgerRpc(payer.address, payee, 10),
        socketClient: socketClient(),
          beforeSign: async () => { throw Object.assign(new Error("crash"), { code: "CRASH" }); },
        }),
        (error) => error.code === "CRASH"
      );
      assert.equal(fs.existsSync(path.join(second.home, "diagnostic-attempt.lock")), true);
      assert.equal(JSON.stringify(view(second.ledger, NOW).missions[PERMANENT_HOLD]), legacy);
      await assert.rejects(
        () => runControlledPurchase(baseEnv(second.home, second.ledger, seller2.url, payee, {
          FOUNDRY_DIAGNOSTIC_LIVE: "yes",
          FOUNDRY_DIAGNOSTIC_ACCOUNT_FILE: path.join(second.home, "buyer.json"),
          FOUNDRY_DIAGNOSTIC_HANDOVER: path.join(second.home, "handover.json"),
        }), { now: NOW }),
        (error) => error.code === "NO_RETRY"
      );
    } finally {
      await seller2.close();
    }
  });

  it("settles only after the seller receipt and an independent validated proof", async () => {
    const empty = officialScheme({ FOUNDRY_DIAGNOSTIC_XRPL_WSS: TESTNET_WS });
    assert.equal(empty.options.wsUrlByNetwork["xrpl:1"], TESTNET_WS);
    assert.throws(() => empty.options.clientFactory("wss://s.altnet.rippletest.net:51233"), (error) => error.code === "HOST");
    assert.throws(() => empty.options.clientFactory("wss://s1.ripple.com:443"), (error) => error.code === "HOST");
    const client = empty.options.clientFactory(TESTNET_WS);
    assert.equal(client.connection.config.timeout, 8000);
    assert.equal(client.connection.config.connectionTimeout, 5000);
    const payer = xrpl.Wallet.generate();
    const payee = xrpl.Wallet.generate().address;
    const hashBox = { payer: payer.address, settles: 0 };
    const { home, ledger } = tmpHome();
    control(ledger, { action: "activate", confirm: config.ACTIVATE_PHRASE, token: TOKEN, now: NOW }, { token: TOKEN });
    seedLegacy(ledger);
    const seller = await startSeller({ payTo: payee, scheme: schemeFor(hashBox), boundary: "supplied_scheme" });
    const legacy = JSON.stringify(view(ledger, NOW).missions[PERMANENT_HOLD]);
    try {
      const unproven = await runControlledPurchase(Object.assign(baseEnv(home, ledger, seller.url, payee), arm(home, payer, payee)), {
        now: NOW,
        ledgerFetch: ledgerRpc(payer.address, payee, 10),
        socketClient: socketClient(),
        proofFetch: proof(payee, false),
      });
      assert.equal(unproven.settled, false);
      assert.equal(unproven.reason, "not_validated");
      assert.equal(unproven.vendor_signed, false);
      assert.equal(hashBox.settles, 1);
      const mission = view(ledger, NOW).missions[unproven.mission_id];
      assert.equal(mission.hold, "uncertain");
      assert.equal(mission.seller, payee);
      assert.equal(JSON.stringify(view(ledger, NOW).missions[PERMANENT_HOLD]), legacy);
      assert.equal(JSON.stringify(unproven).includes(payer.seed), false);
    } finally {
      await seller.close();
    }

    const fresh = tmpHome();
    control(fresh.ledger, { action: "activate", confirm: config.ACTIVATE_PHRASE, token: TOKEN, now: NOW }, { token: TOKEN });
    seedLegacy(fresh.ledger);
    const proved = { payer: payer.address, settles: 0 };
    const seller2 = await startSeller({ payTo: payee, scheme: schemeFor(proved), boundary: "supplied_scheme" });
    try {
      const result = await runControlledPurchase(Object.assign(baseEnv(fresh.home, fresh.ledger, seller2.url, payee, {
        FOUNDRY_DIAGNOSTIC_SIMULATE: "yes",
        FOUNDRY_DIAGNOSTIC_SIM_RPC: "http://127.0.0.1:9",
      }), arm(fresh.home, payer, payee)), {
        now: NOW,
        ledgerFetch: ledgerRpc(payer.address, payee, 11),
        socketClient: socketClient(),
        proofFetch: proof(payee, true),
      });
      assert.equal(result.settled, true);
      assert.equal(result.ledger_proof, "validated");
      assert.equal(result.network_boundary, "testnet");
      assert.equal(result.official_settle, "supplied_scheme");
      assert.equal(fs.readFileSync(path.join(__dirname, "controlled-purchase.js"), "utf8").includes("FOUNDRY_DIAGNOSTIC_SIMULATE"), false);
      assert.equal(result.vendor_signed, false);
      assert.equal(proved.settles, 1);
      const state = view(fresh.ledger, NOW);
      assert.equal(state.missions[result.mission_id].hold, "spent");
      assert.equal(state.missions[result.mission_id].complete, true);
      assert.equal(state.missions[result.mission_id].status, "complete");
      assert.equal(state.missions[result.mission_id].settlement, "xrpl_validated");
      assert.equal(state.missions[PERMANENT_HOLD].hold, "uncertain");
      assert.equal(state.days["2026-11-06"].uncertain, "1747");
      assert.equal(state.days["2026-11-06"].spent, "20");
      assert.equal(JSON.stringify(result).includes(payer.seed), false);
    } finally {
      await seller2.close();
    }
  });

  it("keeps the allowlisted seller reason and does not release on a read-only lookup", async () => {
    const payer = xrpl.Wallet.generate();
    const payee = xrpl.Wallet.generate().address;
    const secret = "sEdSecretValueShouldNotAppear000";
    const { home, ledger } = tmpHome();
    control(ledger, { action: "activate", confirm: config.ACTIVATE_PHRASE, token: TOKEN, now: NOW }, { token: TOKEN });
    seedLegacy(ledger);
    const legacy = JSON.stringify(view(ledger, NOW).missions[PERMANENT_HOLD]);
    const seller = await startSeller({
      payTo: payee,
      scheme: {
        verify: async () => ({ isValid: false, invalidReason: "invalid_exact_xrpl_payload_sequence_not_current", invalidMessage: secret }),
        settle: async () => { throw new Error(secret); },
      },
    });
    try {
      const failed = await runControlledPurchase(Object.assign(baseEnv(home, ledger, seller.url, payee), arm(home, payer, payee)), {
        now: NOW,
        ledgerFetch: ledgerRpc(payer.address, payee, 10),
        socketClient: socketClient(),
      });
      assert.equal(failed.settled, false);
      assert.equal(failed.reason, "invalid_exact_xrpl_payload_sequence_not_current");
      assert.equal(failed.seller_stage, "seller_verify");
      assert.equal(failed.seller_http_status, 402);
      const stored = view(ledger, NOW).missions[failed.mission_id];
      assert.equal(stored.hold, "uncertain");
      assert.equal(stored.seller_invalid_reason, "invalid_exact_xrpl_payload_sequence_not_current");
      const text = fs.readFileSync(path.join(ledger, "events.jsonl"), "utf8") + JSON.stringify(failed);
      assert.equal(text.includes(secret), false);
      assert.equal(text.includes("signedTxBlob"), false);
      assert.equal(JSON.stringify(view(ledger, NOW).missions[PERMANENT_HOLD]), legacy);
      const before = fs.readFileSync(path.join(ledger, "events.jsonl"));
      const looked = await inspectUncertain({
        FOUNDRY_MISSION_LEDGER: ledger,
        FOUNDRY_DIAGNOSTIC_MISSION: failed.mission_id,
      }, { now: NOW, proofFetch: proof(payee, false) });
      assert.equal(looked.release_allowed, false);
      assert.equal(looked.attempt_reset, false);
      assert.equal(looked.settled, false);
      assert.equal(looked.ledger_proof, "not_validated");
      assert.equal(fs.readFileSync(path.join(ledger, "events.jsonl")).equals(before), true);
      const dynamic = await fulfill({
        x402Version: 2,
        accepted: { scheme: "exact", network: "xrpl:1", asset: "XRP", amount: "10", payTo: payee, maxTimeoutSeconds: 600, extra: { invoiceId: "diag-controlled-1-official", sourceTag: 7, areFeesSponsored: false } },
        payload: { signedTxBlob: "00" },
      }, {
        official: { scheme: "exact", network: "xrpl:1", asset: "XRP", amount: "10", payTo: payee, maxTimeoutSeconds: 600, extra: { invoiceId: "diag-controlled-1-official", sourceTag: 7, areFeesSponsored: false } },
        vendor: { extra: {} },
      }, {
        verify: async () => ({ isValid: true, payer: payee }),
        settle: async () => ({ success: false, transaction: "", errorReason: "transaction_failed: tecUNFUNDED_PAYMENT", errorMessage: secret }),
      }, "testnet");
      assert.equal(dynamic.body.invalid_reason, "transaction_failed");
      assert.equal(dynamic.body.error_reason, "transaction_failed: tecUNFUNDED_PAYMENT");
      assert.equal(dynamic.body.error_message, null);
      assert.equal(JSON.stringify(dynamic.body).includes(secret), false);
    } finally {
      await seller.close();
    }
  });

  it("grants one new attempt only after the diagnostic claim is reconciled", async () => {
    const payer = xrpl.Wallet.generate();
    const payee = xrpl.Wallet.generate().address;
    const { home, ledger } = tmpHome();
    control(ledger, { action: "activate", confirm: config.ACTIVATE_PHRASE, token: TOKEN, now: NOW }, { token: TOKEN });
    seedLegacy(ledger);
    const seller = await startSeller({
      payTo: payee,
      scheme: {
        verify: async () => ({ isValid: false, invalidReason: "invalid_exact_xrpl_payload_sequence_not_current", invalidMessage: "sequence is not current" }),
        settle: async () => { throw new Error("settle must not run"); },
      },
    });
    const token = "reauthorize-token-32-characters-min";
    const paymentToken = DIAG_TOKEN;
    const base = {
      FOUNDRY_MISSION_HOME: home,
      FOUNDRY_MISSION_LEDGER: ledger,
      FOUNDRY_DIAGNOSTIC_REAUTHORIZE_PHRASE: REAUTHORIZE_PHRASE,
      FOUNDRY_DIAGNOSTIC_REAUTHORIZE_TOKEN: token,
      FOUNDRY_DIAGNOSTIC_TOKEN: paymentToken,
      FOUNDRY_DIAGNOSTIC_PAYMENT_DROPS: "10",
      FOUNDRY_DIAGNOSTIC_FEE_DROPS: "10",
    };
    try {
      const failed = await runControlledPurchase(Object.assign(baseEnv(home, ledger, seller.url, payee), arm(home, payer, payee)), {
        now: NOW,
        ledgerFetch: ledgerRpc(payer.address, payee, 10),
        socketClient: socketClient(),
      });
      const legacy = JSON.stringify(view(ledger, NOW).missions[PERMANENT_HOLD]);
      assert.equal(failed.seller_error_reason, "invalid_exact_xrpl_payload_sequence_not_current");
      assert.equal(failed.seller_error_message, "sequence is not current");
      assert.equal(view(ledger, NOW).missions[failed.mission_id].seller_http_status, 402);
      const firstLine = fs.readFileSync(path.join(home, "diagnostic-attempt.jsonl"), "utf8").split("\n")[0];
      await assert.rejects(async () => reauthorizeAttempt(base, { now: NOW }), (error) => error.code === "NO_RETRY");
      await assert.rejects(
        async () => reauthorizeAttempt(Object.assign({}, base, { FOUNDRY_DIAGNOSTIC_REAUTHORIZE_PHRASE: "nope" }), { now: NOW }),
        (error) => error.code === "AUTH"
      );
      await assert.rejects(
        async () => reauthorizeAttempt(Object.assign({}, base, { FOUNDRY_DIAGNOSTIC_REAUTHORIZE_TOKEN: paymentToken }), { now: NOW }),
        (error) => error.code === "AUTH"
      );
      releasePassedWindow(ledger, {
        mission_id: failed.mission_id,
        now: NOW,
        validatedLedger: 10021,
        hashFound: false,
        creationProven: true,
        historyCoversCreationThroughLast: true,
      });
      assert.equal(view(ledger, NOW).missions[failed.mission_id].hold, "released");
      const granted = reauthorizeAttempt(base, { now: NOW });
      assert.equal(granted.granted, true);
      assert.equal(granted.generation, 1);
      assert.equal(granted.attempt_reset, false);
      assert.equal(granted.legacy_drops, "1747");
      assert.equal(fs.existsSync(path.join(home, "diagnostic-attempt.lock")), true);
      const lines = fs.readFileSync(path.join(home, "diagnostic-attempt.jsonl"), "utf8").trim().split("\n");
      assert.equal(lines[0], firstLine);
      assert.equal(JSON.parse(lines[1]).type, "attempt.granted");
      assert.equal(JSON.stringify(view(ledger, NOW).missions[PERMANENT_HOLD]), legacy);
      await assert.rejects(async () => reauthorizeAttempt(base, { now: NOW }), (error) => error.code === "NO_RETRY");
      const used = consumeAttempt(home, NOW);
      assert.equal(used.generation, 1);
      assert.equal(used.type, "attempt.used");
      const second = reauthorizeAttempt(base, { now: NOW });
      assert.equal(second.generation, 2);
      const usedAgain = consumeAttempt(home, NOW);
      assert.equal(usedAgain.generation, 2);
      const kept = fs.readFileSync(path.join(home, "diagnostic-attempt.jsonl"), "utf8").trim().split("\n");
      assert.equal(kept[0], firstLine);
      assert.equal(kept.length, 5);
      await assert.rejects(async () => consumeAttempt(home, NOW), (error) => error.code === "NO_RETRY");
      assert.equal(fs.readFileSync(path.join(home, "diagnostic-attempt.jsonl"), "utf8").trim().split("\n")[0], firstLine);
      fs.appendFileSync(path.join(ledger, "events.jsonl"), `${JSON.stringify({
        type: "budget.uncertain",
        at: NOW,
        mission_id: PERMANENT_HOLD,
        day: "2026-11-06",
        drops: "4998243",
        settlement: "submit_unknown",
        live: true,
      })}\n`);
      await assert.rejects(async () => reauthorizeAttempt(base, { now: NOV9 }), (error) => error.code === "CAP");
      assert.equal(fs.readFileSync(path.join(home, "diagnostic-attempt.jsonl"), "utf8").trim().split("\n").length, 5);
    } finally {
      await seller.close();
    }
  });

  it("checks the port-443 socket before signing and refuses mainnet or port 51233", async () => {
    assert.throws(() => officialScheme({ FOUNDRY_DIAGNOSTIC_XRPL_WSS: "wss://s.altnet.rippletest.net:51233" }), (error) => error.code === "HOST");
    assert.throws(() => officialScheme({ FOUNDRY_DIAGNOSTIC_XRPL_WSS: "wss://s1.ripple.com" }), (error) => error.code === "MAINNET");
    assert.equal(ledgerEndpoint({ FOUNDRY_DIAGNOSTIC_XRPL_WSS: "wss://testnet.honeycluster.io" }), "https://testnet.honeycluster.io");
    assert.equal(ledgerEndpoint({
      FOUNDRY_DIAGNOSTIC_XRPL_WSS: "wss://testnet.xrpl-labs.com",
      FOUNDRY_MISSION_RECONCILE_RPC: "https://testnet.honeycluster.io",
    }), "https://testnet.honeycluster.io");
    const { home, ledger } = tmpHome();
    control(ledger, { action: "activate", confirm: config.ACTIVATE_PHRASE, token: TOKEN, now: NOW }, { token: TOKEN });
    seedLegacy(ledger);
    const payer = xrpl.Wallet.generate();
    const payee = xrpl.Wallet.generate().address;
    const seller = await startSeller({ payTo: payee, scheme: schemeFor({}) });
    try {
      await assert.rejects(
        () => runControlledPurchase(Object.assign(baseEnv(home, ledger, seller.url, payee, {
          FOUNDRY_DIAGNOSTIC_XRPL_WSS: "wss://testnet.honeycluster.io",
        }), arm(home, payer, payee)), {
          now: NOW,
          socketClient: socketClient(0, 1),
        }),
        (error) => error.code === "MAINNET"
      );
      assert.equal(fs.existsSync(path.join(home, "diagnostic-attempt.lock")), false);
      assert.equal(fs.existsSync(path.join(home, "diagnostic-attempt.jsonl")), false);
    } finally {
      await seller.close();
    }
  });

  it("keeps an ambiguous attempt and lets only one of two processes take the lock", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "diag-lock-"));
    const file = path.join(home, "diagnostic-attempt.jsonl");
    fs.writeFileSync(file, "{\"type\":\"attempt.used\"");
    const before = fs.readFileSync(file);
    await assert.rejects(async () => consumeAttempt(home, NOV8), (error) => error.code === "NO_RETRY");
    assert.equal(fs.readFileSync(file).equals(before), true);
    assert.equal(fs.existsSync(path.join(home, "diagnostic-attempt.mutex")), true);
    await assert.rejects(async () => consumeAttempt(home, NOV8), (error) => error.code === "NO_RETRY");
    assert.equal(fs.readFileSync(file).equals(before), true);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "diag-race-"));
    const { spawn } = require("child_process");
    const root = path.resolve(__dirname, "..", "..");
    const run = () => new Promise((resolve) => {
      const child = spawn(process.execPath, ["-e", "try { require('./src/diagnostics/controlled-purchase').consumeAttempt(process.env.DIAG_HOME, '2026-11-08T18:00:00.000Z'); process.exit(0); } catch (error) { process.stderr.write(error.code || 'ERR'); process.exit(1); }"], {
        cwd: root,
        env: isolatedEnv({ DIAG_HOME: other }),
      });
      let err = "";
      child.stderr.on("data", (chunk) => { err += chunk; });
      child.on("close", (status) => resolve({ status, err }));
    });
    const [left, right] = await Promise.all([run(), run()]);
    const statuses = [left.status, right.status].sort();
    assert.deepEqual(statuses, [0, 1]);
    const loser = left.status === 0 ? right : left;
    assert.equal(loser.err, "NO_RETRY");
    const lines = fs.readFileSync(path.join(other, "diagnostic-attempt.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
  });
});

describe("public report seed detection", () => {
  const { assertPublic, containsSeed } = require("./controlled-purchase");
  // A real Testnet-format classic address whose body contains "sEd". The key
  // was discarded at generation; this is only a public address.
  const ADDRESS_WITH_SED = "rBMsqPsEdBoC9UFKw8TeYjTparzxhYHWtE";

  it("does not mistake an address containing sEd for a seed", () => {
    assert.equal(xrpl.isValidClassicAddress(ADDRESS_WITH_SED), true);
    assert.equal(containsSeed(JSON.stringify({ payee: ADDRESS_WITH_SED })), false);
    assert.deepEqual(assertPublic({ payee: ADDRESS_WITH_SED }), { payee: ADDRESS_WITH_SED });
  });

  it("still rejects ed25519 and secp256k1 seeds wherever they start a token", () => {
    const ed = xrpl.Wallet.generate();
    const family = xrpl.Wallet.generate(xrpl.ECDSA.secp256k1);
    for (const seed of [ed.seed, family.seed]) {
      for (const report of [{ seed }, { error: `failed: ${seed}` }, { note: `k=${seed}` }, { list: [seed] }]) {
        assert.throws(() => assertPublic(report), (error) => error.code === "REDACT");
      }
    }
    assert.throws(() => assertPublic({ blob: "signedTxBlob" }), (error) => error.code === "REDACT");
    assert.throws(() => assertPublic({ header: "PAYMENT-SIGNATURE" }), (error) => error.code === "REDACT");
  });
});
