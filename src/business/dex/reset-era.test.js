"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const anchors = require("../../director/anchors");
const bounds = require("./bounds");
const market = require("./market");
const resetEra = require("./reset-era");
const rlusd = require("./rlusd");
const taker = require("./taker");
const quoter = require("./quoter");

const NEW_AMM = "r38vkKCnm1rewThLdzuhfNSzcZJkMgVUhi";
const LP = "0330E60FAE706EAD2C7D511D790B07A6F3B89931";

function pool(account) {
  return {
    result: {
      validated: true,
      amm: {
        account,
        amount: "53765332",
        amount2: { currency: anchors.AETH_HEX, issuer: anchors.WALLETS.W0.address, value: "4913.542951524584" },
        lp_token: { currency: LP, issuer: account, value: "513957.3721182528" },
        trading_fee: 500,
      },
    },
  };
}

function lines(account) {
  return {
    result: {
      validated: true,
      account: bounds.ACCOUNT,
      lines: [
        { account: anchors.WALLETS.W0.address, currency: anchors.AETH_HEX, balance: "5026.457048475416" },
        { account, currency: LP, balance: "509773.3657734317" },
      ],
    },
  };
}

test("post-reset: the DEX pool allowlist is the rebuilt AETH/XRP AMM", () => {
  assert.equal(anchors.AMM, NEW_AMM);
  assert.equal(resetEra.attestation().amm, NEW_AMM);
  const parsed = market.parsePool(pool(NEW_AMM), lines(NEW_AMM));
  assert.equal(parsed.account, NEW_AMM);
  assert.equal(parsed.xrp, 53765332n);
});

test("post-reset: the retired pre-reset AMM is refused as POOL", () => {
  assert.notEqual(resetEra.RETIRED_AMM, NEW_AMM);
  assert.throws(() => market.parsePool(pool(resetEra.RETIRED_AMM), lines(resetEra.RETIRED_AMM)), (error) => error.code === "POOL");
});

test("post-reset: release attests rebuilt labor MPT and CDS domain ids", () => {
  const body = resetEra.attestation();
  assert.equal(body.labor_mpt_issuance_id, "0000370EA4C3F993CB1B29762088E9F1DB80AC36119504ED");
  assert.equal(body.cds_domain_id, "99349A0CDE603F76CFB9131684EE1AC02F5D6A740BD71064F509C46BBDFD774D");
  assert.equal(body.ledger_era, "post-reset-2026-11-25");
  assert.equal(body.rlusd_default, "off");
  assert.equal(/seed|secret/i.test(JSON.stringify(body)), false);
});

test("post-reset: RLUSD legs stay off unless FOUNDRY_DEX_RLUSD=yes, team cap stays 3.5 XRP", async () => {
  for (const env of [{}, { FOUNDRY_DEX_RLUSD: "no" }]) {
    assert.equal(await rlusd.tick(env), null);
    assert.equal(await taker.tick(env), null);
    assert.equal(await quoter.tick(env), null);
  }
  assert.equal(bounds.TEAM_RLUSD_CAP_DROPS, 3500000n);
  assert.equal(bounds.teamCapDrops({}), 3500000n);
  assert.equal(bounds.teamCapDrops({ FOUNDRY_DEX_RLUSD_TEAM_CAP_DROPS: "3500001" }), null);
});
