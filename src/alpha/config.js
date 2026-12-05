"use strict";

/**
 * Alpha desk config: the mainnet markets the read-only recorder watches.
 * MAINNET READ-ONLY. Nothing in src/alpha signs, submits, or loads a key.
 */

const RLUSD = { currency: "524C555344000000000000000000000000000000", issuer: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De", name: "RLUSD" };
const USD_BS = { currency: "USD", issuer: "rvYAfWj5gh67oV6fW32ZzP3Aw4Eubs59B", name: "USD.Bitstamp" };
const USD_GH = { currency: "USD", issuer: "rhub8VRN55s94qWKDv6jmDy1pUykJzF3wq", name: "USD.GateHub" };
const EUR_GH = { currency: "EUR", issuer: "rhub8VRN55s94qWKDv6jmDy1pUykJzF3wq", name: "EUR.GateHub" };
const XRP = { currency: "XRP", name: "XRP" };

const ASSETS = { XRP, RLUSD, USD_BS, USD_GH, EUR_GH };

/** Pair id -> base/quote. Price is always quote per 1 base. */
const PAIRS = [
  { id: "XRP/RLUSD", base: "XRP", quote: "RLUSD" },
  { id: "XRP/USD.BS", base: "XRP", quote: "USD_BS" },
  { id: "XRP/USD.GH", base: "XRP", quote: "USD_GH" },
  { id: "RLUSD/USD.BS", base: "RLUSD", quote: "USD_BS" },
  { id: "RLUSD/USD.GH", base: "RLUSD", quote: "USD_GH" },
  { id: "USD.BS/USD.GH", base: "USD_BS", quote: "USD_GH" },
];

/** Bridge scanner pairs: the recorder's six plus GateHub EUR (the only EUR IOU with a real book, checked 2026-12-05). */
const BRIDGE_PAIRS = PAIRS.concat([
  { id: "XRP/EUR.GH", base: "XRP", quote: "EUR_GH" },
  { id: "RLUSD/EUR.GH", base: "RLUSD", quote: "EUR_GH" },
  { id: "USD.GH/EUR.GH", base: "USD_GH", quote: "EUR_GH" },
  { id: "USD.BS/EUR.GH", base: "USD_BS", quote: "EUR_GH" },
]);
const BRIDGE_WSS = ["wss://xrplcluster.com", "wss://s2.ripple.com"];

const MAINNET_WSS = ["wss://xrplcluster.com", "wss://s2.ripple.com", "wss://s1.ripple.com", "wss://xrpl.ws"];
const OPS = "/workspace/foundry-ops";
const DATA_DIR = `${OPS}/alpha-data`;

/** Canonical key for an asset: "XRP" or "CUR.issuer". */
function assetKey(a) { return !a || a.currency === "XRP" ? "XRP" : `${a.currency}.${a.issuer}`; }
function amountKey(amt) { return typeof amt === "string" ? "XRP" : `${amt.currency}.${amt.issuer}`; }
function amountValue(amt) { return typeof amt === "string" ? Number(amt) / 1e6 : Number(amt.value); }
function toBookSpec(a) { return a.currency === "XRP" ? { currency: "XRP" } : { currency: a.currency, issuer: a.issuer }; }

module.exports = { ASSETS, PAIRS, BRIDGE_PAIRS, BRIDGE_WSS, EUR_GH, MAINNET_WSS, OPS, DATA_DIR, assetKey, amountKey, amountValue, toBookSpec, XRP, RLUSD, USD_BS, USD_GH };
