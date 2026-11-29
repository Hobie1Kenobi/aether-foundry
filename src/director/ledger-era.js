"use strict";

/**
 * XRPL Testnet ledger indexes after the 2026-11-25 reset.
 * The wiped chain's last recorded tip is lab/reset-2026-11-25/pre-reset-snapshot.json.
 * A fresh chain is below that tip. Rebuild detect uses the same 5_000_000 ceiling
 * (src/reset/rebuild.js): the pre-reset ledger was ~22.55M, and a post-reset
 * ledger near 95k and rising stays under 5_000_000 for a long time.
 * Xahau was not reset.
 */

const fs = require("fs");
const path = require("path");

const RESET_MAX_LEDGER = 5000000;
const PRE_RESET_REL = path.join("lab", "reset-2026-11-25", "pre-reset-snapshot.json");

function repoRoot() {
  return path.resolve(__dirname, "../..");
}

function preResetValidatedLedger(root) {
  const file = path.join(root || repoRoot(), PRE_RESET_REL);
  const snap = JSON.parse(fs.readFileSync(file, "utf8"));
  const seq = snap && snap.server && snap.server.validated_ledger && snap.server.validated_ledger.seq;
  if (!Number.isInteger(seq) || seq <= RESET_MAX_LEDGER) {
    throw new Error("pre-reset snapshot omitted a wiped-chain validated_ledger.seq");
  }
  return seq;
}

function xrplLedgerCeiling(root) {
  return Math.min(RESET_MAX_LEDGER, preResetValidatedLedger(root));
}

function xrplLedgerInForce(index, root) {
  return Number.isInteger(index) && index >= 1 && index < xrplLedgerCeiling(root);
}

module.exports = {
  RESET_MAX_LEDGER,
  PRE_RESET_REL,
  preResetValidatedLedger,
  xrplLedgerCeiling,
  xrplLedgerInForce,
};
