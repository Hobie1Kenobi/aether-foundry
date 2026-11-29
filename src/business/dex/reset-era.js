"use strict";

/**
 * Post-reset (XRPL Testnet reset 2026-11-25) public ids the DEX release is built for.
 * Addresses and ids only. No seeds, no Wallet, no signing.
 * The pool allowlist itself is anchors.AMM; this module records what a release attests to.
 */

const anchors = require("../../director/anchors");

const RESET_DAY = "2026-11-25";
const RETIRED_AMM = "r4nTCaJ83W7HX3dHMrLrWTWCkFBeRSrS4w";
const LABOR_MPT_ISSUANCE_ID = "0000370EA4C3F993CB1B29762088E9F1DB80AC36119504ED";
const CDS_DOMAIN_ID = "99349A0CDE603F76CFB9131684EE1AC02F5D6A740BD71064F509C46BBDFD774D";
// The official RLUSD/XRP pool did not come back after the reset. RLUSD legs stay off
// unless FOUNDRY_DEX_RLUSD=yes is set on purpose; the release attests that default.
const RLUSD_DEFAULT = "off";

function attestation() {
  return {
    ledger_era: `post-reset-${RESET_DAY}`,
    amm: anchors.AMM,
    retired_amm: RETIRED_AMM,
    labor_mpt_issuance_id: LABOR_MPT_ISSUANCE_ID,
    cds_domain_id: CDS_DOMAIN_ID,
    rlusd_default: RLUSD_DEFAULT,
  };
}

module.exports = {
  RESET_DAY,
  RETIRED_AMM,
  LABOR_MPT_ISSUANCE_ID,
  CDS_DOMAIN_ID,
  RLUSD_DEFAULT,
  attestation,
};
