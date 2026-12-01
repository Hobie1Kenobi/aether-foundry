"use strict";

/**
 * READ-ONLY XRPL MAINNET JSON-RPC client for the shadow market maker.
 *
 * This module can only call the read methods in READ_METHODS against the public mainnet hosts in
 * MAINNET_HOSTS. There is no submit, sign, wallet, or seed path anywhere in src/shadow-mm, and any
 * other method (or any params carrying a secret/seed/tx_blob field) throws before a request is sent.
 */

const READ_METHODS = Object.freeze(["server_info", "book_offers", "amm_info", "account_tx", "account_info"]);
const MAINNET_HOSTS = Object.freeze(["https://xrplcluster.com", "https://s2.ripple.com", "https://s1.ripple.com"]);
const ALLOWED_HOSTNAMES = Object.freeze(["xrplcluster.com", "s1.ripple.com", "s2.ripple.com"]);
const FORBIDDEN_PARAM = /^(secret|seed|seed_hex|passphrase|key_type|tx_blob|tx_json|private_key)$/i;

function assertReadOnly(method, params) {
  if (!READ_METHODS.includes(method)) throw new Error(`shadow-mm rpc: method "${method}" is not a read-only method; refused`);
  const walk = (v) => {
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if (FORBIDDEN_PARAM.test(k)) throw new Error(`shadow-mm rpc: param "${k}" refused (no keys, no signing)`);
      walk(x);
    }
  };
  walk(params);
}

function assertMainnetHost(url) {
  const h = new URL(url).hostname.toLowerCase();
  if (!ALLOWED_HOSTNAMES.includes(h)) throw new Error(`shadow-mm rpc: host ${h} is not an approved public mainnet host`);
  return url;
}

class ReadOnlyRpc {
  constructor(opts) {
    const o = opts || {};
    this.hosts = (o.hosts && o.hosts.length ? o.hosts : MAINNET_HOSTS).map(assertMainnetHost);
    this.fetch = o.fetch || globalThis.fetch;
    this.timeoutMs = o.timeoutMs || 15000;
    this.lastHost = null;
  }

  /** One read call; tries each host in order and returns `result` from the first that answers. */
  async call(method, params) {
    assertReadOnly(method, params);
    let lastErr = null;
    for (const host of this.hosts) {
      try {
        const res = await this.fetch(host, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ method, params: [params || {}] }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const body = await res.json();
        const r = body && body.result;
        if (!r) throw new Error(`no result from ${host}`);
        if (r.status === "error" || r.error) {
          const e = new Error(`${method} ${r.error || "error"}: ${r.error_message || ""}`.trim());
          e.rpcError = r.error;
          // A well-formed ledger answer (e.g. actNotFound) is authoritative: do not fail over.
          if (r.error && r.error !== "tooBusy" && r.error !== "noNetwork" && r.error !== "notReady") throw Object.assign(e, { final: true });
          throw e;
        }
        this.lastHost = host;
        return r;
      } catch (e) {
        if (e && e.final) throw e;
        lastErr = e;
      }
    }
    throw lastErr || new Error("all mainnet hosts failed");
  }
}

module.exports = { ReadOnlyRpc, READ_METHODS, MAINNET_HOSTS, ALLOWED_HOSTNAMES, assertReadOnly, assertMainnetHost };
