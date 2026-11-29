"use strict";

/**
 * PERPS PRACTICE SANDBOX client (XRPL Testnet only).
 *
 * JS port of perp_trader.py. Talks to the LemonTree xrpl-perp-dex orchestrator that runs on
 * the box at 127.0.0.1:3000 in front of a STAND-IN margin engine (no SGX). Nothing here is
 * revenue: every account is a house practice wallet.
 *
 * Auth (upstream orchestrator/src/auth.rs): headers X-XRPL-Address / -PublicKey / -Signature /
 * -Timestamp. Signature = secp256k1 ECDSA (DER, low-S) over SHA256(body || ts) for requests with
 * a body and SHA256(uri || ts) for body-less GETs.
 */

const crypto = require("node:crypto");

const MARKET = "XRP-USD-PERP";
const N = BigInt("0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141");
const HALF_N = N >> 1n;

function derLen(buf, i) {
  const b = buf[i];
  if (b < 0x80) return [b, i + 1];
  const n = b & 0x7f;
  let len = 0;
  for (let k = 0; k < n; k += 1) len = (len << 8) | buf[i + 1 + k];
  return [len, i + 1 + n];
}

function intBytes(v) {
  let hex = v.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  let b = Buffer.from(hex, "hex");
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return b;
}

/** Re-encode a DER ECDSA signature with s <= n/2 (k256 verifiers reject high-S). */
function lowS(der) {
  if (der[0] !== 0x30) throw new Error("not a DER sequence");
  let [, i] = derLen(der, 1);
  if (der[i] !== 0x02) throw new Error("bad DER r");
  let rl; [rl, i] = derLen(der, i + 1);
  const r = BigInt(`0x${der.subarray(i, i + rl).toString("hex") || "0"}`); i += rl;
  if (der[i] !== 0x02) throw new Error("bad DER s");
  let sl; [sl, i] = derLen(der, i + 1);
  let s = BigInt(`0x${der.subarray(i, i + sl).toString("hex") || "0"}`);
  if (s > HALF_N) s = N - s;
  const rb = intBytes(r); const sb = intBytes(s);
  const body = Buffer.concat([Buffer.from([0x02, rb.length]), rb, Buffer.from([0x02, sb.length]), sb]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

/** Build a signing identity from raw secp256k1 key material (hex). */
function identityFromKeys(privateKeyHex, publicKeyHex, address) {
  const d = Buffer.from(privateKeyHex.slice(-64), "hex");
  const ecdh = crypto.createECDH("secp256k1");
  ecdh.setPrivateKey(d);
  const unc = ecdh.getPublicKey(null, "uncompressed");
  const compressed = ecdh.getPublicKey("hex", "compressed").toUpperCase();
  if (publicKeyHex && publicKeyHex.toUpperCase() !== compressed) throw new Error("public key does not match private key");
  const key = crypto.createPrivateKey({
    key: { kty: "EC", crv: "secp256k1", d: d.toString("base64url"), x: unc.subarray(1, 33).toString("base64url"), y: unc.subarray(33).toString("base64url") },
    format: "jwk",
  });
  return { address, publicKey: compressed, key };
}

/** Identity from an XRPL family seed. Refuses ed25519 (the upstream verifier is secp256k1). */
function identityFromSeed(seed) {
  const { Wallet } = require("xrpl");
  const w = Wallet.fromSeed(seed, { algorithm: "ecdsa-secp256k1" });
  if (/^ED/i.test(w.publicKey)) throw new Error("ed25519 keys are not accepted by the perp API");
  return identityFromKeys(w.privateKey, w.publicKey, w.classicAddress);
}

function signHeaders(identity, signedBytes, ts) {
  const stamp = String(ts || Math.floor(Date.now() / 1000));
  const der = crypto.sign("sha256", Buffer.concat([Buffer.from(signedBytes), Buffer.from(stamp)]), identity.key);
  return {
    "Content-Type": "application/json",
    "X-XRPL-Address": identity.address,
    "X-XRPL-PublicKey": identity.publicKey,
    "X-XRPL-Signature": lowS(der).toString("hex"),
    "X-XRPL-Timestamp": stamp,
  };
}

function fp8(n) {
  if (!Number.isFinite(n)) throw new Error("non-finite amount");
  return n.toFixed(8);
}

class PerpClient {
  constructor(opts) {
    this.api = (opts.api || "http://127.0.0.1:3000").replace(/\/$/, "");
    this.identity = opts.identity || null;
    this.fetch = opts.fetch || globalThis.fetch;
    this.timeoutMs = opts.timeoutMs || 15000;
  }

  get address() { return this.identity && this.identity.address; }

  async request(method, path, body) {
    const data = body === undefined ? "" : JSON.stringify(body);
    const headers = this.identity ? signHeaders(this.identity, data || path, undefined) : { "Content-Type": "application/json" };
    const res = await this.fetch(this.api + path, { method, headers, body: data || undefined, signal: AbortSignal.timeout(this.timeoutMs) });
    let json;
    try { json = await res.json(); } catch (_) { json = {}; }
    return { status: res.status, ok: res.ok && json.status !== "error", body: json };
  }

  order({ side, size, price, leverage, type, tif }) {
    if (side !== "long" && side !== "short") throw new Error("side must be long|short");
    if (!(size > 0)) throw new Error("size must be > 0");
    const lev = Number(leverage);
    if (!Number.isInteger(lev) || lev < 1 || lev > 20) throw new Error("leverage must be 1-20");
    const b = { user_id: this.address, market: MARKET, side, type: type || "limit", size: fp8(size), leverage: lev, time_in_force: tif || "gtc" };
    if (price !== undefined && price !== null) b.price = fp8(price);
    return this.request("POST", "/v1/orders", b);
  }

  cancelAll() { return this.request("DELETE", `/v1/orders?user_id=${this.address}`, { user_id: this.address }); }
  balance() { return this.request("GET", `/v1/account/balance?user_id=${this.address}`); }
  openOrders() { return this.request("GET", `/v1/orders?user_id=${this.address}`); }
  orderbook() { return this.request("GET", `/v1/markets/${MARKET}/orderbook`); }
  ticker() { return this.request("GET", `/v1/markets/${MARKET}/ticker`); }
}

/** XRPL JSON-RPC server_info network_id. The supervisor refuses to run unless it is 1 (Testnet). */
async function xrplNetworkId(url, fetchImpl) {
  const f = fetchImpl || globalThis.fetch;
  const res = await f(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method: "server_info", params: [{}] }), signal: AbortSignal.timeout(15000) });
  const json = await res.json();
  const info = json && json.result && json.result.info;
  return info && Number.isInteger(info.network_id) ? info.network_id : null;
}

module.exports = { PerpClient, identityFromSeed, identityFromKeys, signHeaders, lowS, xrplNetworkId, MARKET, fp8 };
