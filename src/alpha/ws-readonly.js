"use strict";

/**
 * READ-ONLY XRPL MAINNET WebSocket client for the alpha recorder.
 * Only the commands in READ_COMMANDS can be sent, only to approved public mainnet hosts, and any
 * param that looks like a key/secret/blob is refused before anything leaves the box. There is no
 * submit/sign path. After connecting it checks server_info network_id === 0 (mainnet) before use.
 */

const WebSocket = require("ws");
const { EventEmitter } = require("node:events");

const READ_COMMANDS = Object.freeze(["server_info", "subscribe", "unsubscribe", "book_offers", "amm_info", "account_info", "ping", "ledger", "ripple_path_find"]);
const ALLOWED_HOSTS = Object.freeze(["xrplcluster.com", "s1.ripple.com", "s2.ripple.com", "xrpl.ws"]);
const FORBIDDEN_PARAM = /^(secret|seed|seed_hex|passphrase|key_type|tx_blob|tx_json|private_key|offline|signers?)$/i;

function assertReadOnly(cmd, params) {
  if (!READ_COMMANDS.includes(cmd)) throw new Error(`alpha ws: command "${cmd}" is not read-only; refused`);
  const walk = (v) => {
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if (FORBIDDEN_PARAM.test(k)) throw new Error(`alpha ws: param "${k}" refused (no keys, no signing)`);
      walk(x);
    }
  };
  walk(params);
  if (cmd === "ledger" && params && (params.transactions || params.full || params.accounts)) throw new Error("alpha ws: heavy ledger request refused");
}
function assertHost(url) {
  const u = new URL(url);
  if (u.protocol !== "wss:") throw new Error("alpha ws: wss only");
  if (!ALLOWED_HOSTS.includes(u.hostname.toLowerCase())) throw new Error(`alpha ws: host ${u.hostname} not an approved mainnet host`);
  return url;
}

class ReadOnlyWs extends EventEmitter {
  constructor(url, opts) {
    super();
    this.url = assertHost(url);
    this.timeoutMs = (opts && opts.timeoutMs) || 15000;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }
  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, { handshakeTimeout: 10000, maxPayload: 64 * 1024 * 1024 });
      this.ws = ws;
      let opened = false;
      ws.on("open", async () => {
        opened = true;
        try {
          const si = await this.request("server_info", {});
          const nid = si.info && si.info.network_id;
          if (nid !== undefined && nid !== 0) throw new Error(`network_id ${nid} is not mainnet 0; refused`);
          this.serverInfo = si.info;
          resolve(this);
        } catch (e) { this.close(); reject(e); }
      });
      ws.on("message", (buf) => {
        let m; try { m = JSON.parse(buf); } catch (_) { return; }
        if (m.type === "response" && m.id !== undefined && this.pending.has(m.id)) {
          const p = this.pending.get(m.id); this.pending.delete(m.id); clearTimeout(p.t);
          if (m.status === "success") p.resolve(m.result); else p.reject(Object.assign(new Error(`${p.cmd}: ${m.error || "error"} ${m.error_message || ""}`.trim()), { rpcError: m.error }));
          return;
        }
        this.emit("stream", m);
      });
      ws.on("error", (e) => { if (!opened) reject(e); else this.emit("error", e); });
      ws.on("close", () => {
        for (const p of this.pending.values()) { clearTimeout(p.t); p.reject(new Error("socket closed")); }
        this.pending.clear();
        this.emit("close");
      });
    });
  }
  request(cmd, params) {
    assertReadOnly(cmd, params);
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return reject(new Error("socket not open"));
      const id = this.nextId++;
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`${cmd} timeout`)); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, t, cmd });
      this.ws.send(JSON.stringify(Object.assign({ id, command: cmd }, params || {})));
    });
  }
  close() { try { this.ws && this.ws.terminate(); } catch (_) { /* ignore */ } }
}

module.exports = { ReadOnlyWs, READ_COMMANDS, ALLOWED_HOSTS, assertReadOnly, assertHost };
