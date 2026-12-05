"use strict";

/**
 * ALPHA ORDER-BOOK RECORDER -- XRPL MAINNET, READ-ONLY. No keys, no signing, no submits, ever.
 *
 * Streams full depth for the pairs in config.js:
 *  - L3: every offer (Account, Sequence, price, size) from book_offers snapshots, kept live from the
 *        books/accounts transaction streams (create / partial fill / fill / cancel / removed events).
 *  - L2: aggregated top-N levels per side, written once per validated ledger.
 *  - AMM pool balances + trading fee per pair (amm_info at start/rotating resync, deltas from metadata).
 *  - Issuer TransferRate (account_info, hourly).
 *  - Public CEX XRP/USD best bid/ask (Coinbase, Kraken) as a lead-lag reference only.
 * Output: /workspace/foundry-ops/alpha-data/raw/rec-YYYYMMDD-HH.jsonl (hourly, gzip when closed, size capped).
 * Default-off: ALPHA_RECORDER_RUN=yes runs it. Kill switch: /workspace/foundry-ops/ALPHA-PAUSE (stops recording).
 */

const fs = require("node:fs");
const path = require("node:path");
const C = require("./config");
const { ReadOnlyWs } = require("./ws-readonly");
const { L3Book, parseOfferEvents, parseAmmBalances, sig } = require("./book");
const { RotatingJsonl } = require("./store");
const WebSocket = require("ws");

const LEVELS = Number(process.env.ALPHA_LEVELS || 30);
const RESYNC_EVERY_LEDGER = 3; // one pair re-snapshotted every 3 ledgers (rotating; public servers rate-limit)
const FLUSH_DELAY_MS = 1500; // wait for the ledger's tx burst before writing its L2 state
const BOOK_LIMIT = 200;
const AMM_RESYNC_EVERY = 40;
const CEX_EVERY_MS = 3000;
const STALL_MS = 30000;
const KILL = path.join(C.OPS, "ALPHA-PAUSE");
const RIPPLE_EPOCH = 946684800;

function pairsResolved(list) {
  return (list || C.PAIRS).map((p) => Object.assign({}, p, { baseA: C.ASSETS[p.base], quoteA: C.ASSETS[p.quote], baseKey: C.assetKey(C.ASSETS[p.base]), quoteKey: C.assetKey(C.ASSETS[p.quote]) }));
}

class Recorder {
  constructor(opts) {
    const o = opts || {};
    this.hosts = o.hosts || C.MAINNET_WSS;
    this.hostIdx = 0;
    this.dir = o.dir || path.join(C.DATA_DIR, "raw");
    this.out = o.writer || new RotatingJsonl(this.dir, { prefix: "rec", capMb: Number(process.env.ALPHA_CAP_MB || 4000) });
    this.statusFile = o.statusFile || path.join(C.DATA_DIR, "recorder-status.json");
    this.pairs = pairsResolved(o.pairs);
    this.books = new Map(this.pairs.map((p) => [p.id, new L3Book(p)]));
    this.amm = {}; // pairId -> {acct, b, q, fee}
    this.ammByAcct = new Map();
    this.cex = {};
    this.seen = new Map();
    this.pending = {};
    this.recent = []; // recent tx events for snapshot replay
    this.resyncIdx = 0; this.ledgerCount = 0;
    this.lastLedgerAt = 0; this.lastLedger = 0;
    this.stats = { started: new Date().toISOString(), ledgers: 0, txs: 0, events: 0, reconnects: 0, errors: 0 };
    this.log = o.log || ((s) => process.stdout.write(`${new Date().toISOString()} ${s}\n`));
  }

  async connect() {
    for (let i = 0; i < this.hosts.length; i += 1) {
      const url = this.hosts[(this.hostIdx + i) % this.hosts.length];
      try {
        const ws = new ReadOnlyWs(url);
        await ws.connect();
        this.hostIdx = (this.hostIdx + i) % this.hosts.length;
        this.ws = ws; this.host = url;
        this.log(`connected ${url} network_id=${ws.serverInfo && ws.serverInfo.network_id} ledger=${ws.serverInfo && ws.serverInfo.validated_ledger && ws.serverInfo.validated_ledger.seq}`);
        return ws;
      } catch (e) { this.log(`connect ${url} failed: ${e.message}`); }
    }
    throw new Error("all mainnet hosts failed");
  }

  async bootstrap() {
    const ws = this.ws;
    ws.on("stream", (m) => { try { this.onStream(m); } catch (e) { this.stats.errors += 1; this.log(`stream err ${e.message}`); } });
    // Issuers' transfer rates.
    const issuers = {};
    for (const a of Object.values(C.ASSETS)) {
      if (!a.issuer) continue;
      try { const r = await ws.request("account_info", { account: a.issuer, ledger_index: "validated" }); issuers[a.name] = { issuer: a.issuer, transfer_rate: r.account_data.TransferRate ? r.account_data.TransferRate / 1e9 : 1, flags: r.account_data.Flags }; }
      catch (e) { issuers[a.name] = { issuer: a.issuer, error: e.message }; }
    }
    this.issuers = issuers;
    for (const p of this.pairs) await this.fetchAmm(p);
    this.out.write({ t: "meta", ts: new Date().toISOString(), host: this.host, issuers, amm: this.amm, pairs: this.pairs.map((p) => ({ id: p.id, base: p.baseKey, quote: p.quoteKey })), levels: LEVELS });
    // Subscribe first, then snapshot (events newer than the snapshot ledger get replayed).
    const books = this.pairs.map((p) => ({ taker_gets: C.toBookSpec(p.baseA), taker_pays: C.toBookSpec(p.quoteA), both: true }));
    const accounts = [...this.ammByAcct.keys()];
    await ws.request("subscribe", Object.assign({ streams: ["ledger"], books }, accounts.length ? { accounts } : {}));
    for (const p of this.pairs) { await this.snapshot(p); await new Promise((r) => setTimeout(r, 1500)); }
    this.lastLedgerAt = Date.now();
  }

  async fetchAmm(p) {
    try {
      const r = await this.ws.request("amm_info", { asset: C.toBookSpec(p.baseA), asset2: C.toBookSpec(p.quoteA), ledger_index: "validated" });
      const a = r.amm;
      const val = (x) => C.amountValue(x);
      const keyOf = (x) => C.amountKey(x);
      const b = keyOf(a.amount) === p.baseKey ? val(a.amount) : val(a.amount2);
      const q = keyOf(a.amount) === p.baseKey ? val(a.amount2) : val(a.amount);
      this.amm[p.id] = { acct: a.account, b, q, fee: a.trading_fee, L: r.ledger_index };
      this.ammByAcct.set(a.account, p);
    } catch (e) {
      if (!this.amm[p.id]) this.amm[p.id] = null;
    }
  }

  async snapshot(p) {
    const get = async (gets, pays) => {
      let offers = []; let marker; let ledger;
      for (let page = 0; page < 1; page += 1) {
        const r = await this.ws.request("book_offers", Object.assign({ taker_gets: C.toBookSpec(gets), taker_pays: C.toBookSpec(pays), limit: BOOK_LIMIT, ledger_index: ledger || "validated" }, marker ? { marker } : {}));
        ledger = r.ledger_index; offers = offers.concat(r.offers || []); marker = r.marker;
        if (!marker) break;
      }
      return { offers, ledger };
    };
    const asks = await get(p.baseA, p.quoteA);
    const bids = await get(p.quoteA, p.baseA);
    const L = Math.min(asks.ledger, bids.ledger);
    const bk = this.books.get(p.id);
    // Reconstruction check: does our stream-maintained top of book match the server's snapshot?
    const before = bk.snapLedger ? { b: bk.levels("b", 3), a: bk.levels("a", 3) } : null;
    bk.loadSnapshot(asks.offers, bids.offers, L);
    if (before && L === this.flushedLedger) {
      const after = { b: bk.levels("b", 3), a: bk.levels("a", 3) };
      const same = (x, y) => x.length === y.length && x.every((l, i) => Math.abs(l[0] / y[i][0] - 1) < 1e-6 && Math.abs(l[1] - y[i][1]) <= 1e-6 * Math.max(1, l[1]));
      const ok = same(before.b, after.b) && same(before.a, after.a);
      this.stats.recon_checks = (this.stats.recon_checks || 0) + 1;
      if (ok) this.stats.recon_match = (this.stats.recon_match || 0) + 1;
    }
    for (const ev of this.recent) if (ev.p === p.id && ev.L > L) bk.apply(ev);
    bk.snapLedger = Math.max(L, this.flushedLedger || 0);
    this.out.write({ t: "snap", L, p: p.id, ts: new Date().toISOString(), o: [...bk.offers.entries()].map(([idx, o]) => [idx.slice(0, 16), o.s, sig(o.px), sig(o.sz, 8), o.acct, o.seq]) });
  }

  onStream(m) {
    if (m.type === "ledgerClosed") return this.onLedger(m);
    if (m.type !== "transaction" || !m.validated) return;
    const tx = m.transaction || m.tx_json || {};
    const h = m.hash || tx.hash;
    if (this.seen.has(h)) return;
    this.seen.set(h, m.ledger_index);
    this.stats.txs += 1;
    const L = m.ledger_index;
    this.maxTxLedger = Math.max(this.maxTxLedger || 0, L);
    const evs = parseOfferEvents(tx, m.meta, this.pairs, L);
    const ammCh = parseAmmBalances(m.meta, new Set(this.ammByAcct.keys()));
    const ammOut = {};
    for (const [acct, ch] of Object.entries(ammCh)) {
      const p = this.ammByAcct.get(acct);
      ammOut[p.id] = [ch[p.baseKey] !== undefined ? sig(ch[p.baseKey], 10) : null, ch[p.quoteKey] !== undefined ? sig(ch[p.quoteKey], 10) : null, ch.__fee !== undefined ? ch.__fee : null];
    }
    (this.pending[L] = this.pending[L] || []).push({ evs, ammOut, seq: tx.Sequence || 0, ti: m.meta && m.meta.TransactionIndex });
    if (!evs.length && !Object.keys(ammOut).length) return;
    this.stats.events += evs.length;
    const r = (m.meta && m.meta.TransactionResult) || m.engine_result;
    this.out.write({ t: "tx", L, h: String(h).slice(0, 16), tt: tx.TransactionType, a: tx.Account, r, fee: Number(tx.Fee || 0), fl: tx.Flags,
      ev: evs.map((e) => [e.p, e.s, e.op, e.acct, e.seq, sig(e.px), sig(e.sz, 8), e.d !== undefined ? sig(e.d, 8) : (e.was !== undefined ? sig(e.was, 8) : 0), e.idx.slice(0, 16)]),
      amm: Object.keys(ammOut).length ? ammOut : undefined });
  }

  /** Apply buffered tx effects for every ledger <= L, in ledger + TransactionIndex order. */
  applyPending(L) {
    for (const k of Object.keys(this.pending).map(Number).sort((a, b) => a - b)) {
      if (k > L) break;
      const items = this.pending[k].sort((a, b) => (a.ti || 0) - (b.ti || 0));
      delete this.pending[k];
      for (const it of items) {
        for (const ev of it.evs) {
          const bk = this.books.get(ev.p);
          if (k > bk.snapLedger) bk.apply(ev);
          this.recent.push(ev);
        }
        for (const [id, ch] of Object.entries(it.ammOut)) {
          const st = this.amm[id]; if (!st) continue;
          if (ch[0] !== null) st.b = ch[0];
          if (ch[1] !== null) st.q = ch[1];
          if (ch[2] !== null) st.fee = ch[2];
          st.L = k;
        }
      }
    }
    if (this.recent.length > 6000) this.recent = this.recent.slice(-3000);
    this.flushedLedger = Math.max(this.flushedLedger || 0, L);
  }

  onLedger(m) {
    this.lastLedgerAt = Date.now();
    // CEX reference as of the moment this ledger close reached us (not the later flush).
    const at = Date.now(); m.__cex = {};
    for (const [k, v] of Object.entries(this.cex)) m.__cex[k] = [v.bid, v.ask, at - v.at];
    setTimeout(() => { try { this.flushLedger(m); } catch (e) { this.stats.errors += 1; this.log(`flush err ${e.message}`); } }, FLUSH_DELAY_MS);
  }

  flushLedger(m) {
    const now = Date.now();
    if (fs.existsSync(KILL)) { if (!this.paused) this.log("ALPHA-PAUSE present: recording paused"); this.paused = true; return; }
    this.paused = false;
    // FLUSH_DELAY_MS after ledgerClosed(L) every tx of L has arrived (servers differ on ordering).
    const L = m.ledger_index;
    this.applyPending(L);
    const nowRipple = Math.floor(now / 1000) - RIPPLE_EPOCH;
    const bk = {};
    for (const p of this.pairs) {
      const b = this.books.get(p.id);
      bk[p.id] = { b: b.levels("b", LEVELS, nowRipple), a: b.levels("a", LEVELS, nowRipple) };
    }
    const amm = {};
    for (const [id, st] of Object.entries(this.amm)) if (st) amm[id] = [sig(st.b, 10), sig(st.q, 10), st.fee];
    const cex = m.__cex || {};
    this.out.write({ t: "led", L, ct: m.ledger_time, rx: now, n: m.txn_count, fb: m.fee_base, bk, amm, cex });
    this.stats.ledgers += 1; this.lastLedger = L; this.ledgerCount += 1;
    if (this.seen.size > 20000) { for (const [h, l] of this.seen) if (l < L - 50) this.seen.delete(h); }
    // Rotating resync keeps L3 state honest (funding changes are not visible in the stream).
    if (this.ledgerCount % RESYNC_EVERY_LEDGER === 0) {
      const p = this.pairs[this.resyncIdx % this.pairs.length]; this.resyncIdx += 1;
      this.snapshot(p).catch((e) => { this.stats.errors += 1; this.log(`snapshot ${p.id} ${e.message}`); });
    }
    if (this.ledgerCount % AMM_RESYNC_EVERY === 0) {
      const p = this.pairs[(this.ledgerCount / AMM_RESYNC_EVERY) % this.pairs.length];
      this.fetchAmm(p).catch(() => {});
    }
    if (this.ledgerCount % 5 === 0) this.writeStatus();
  }

  writeStatus() {
    const s = Object.assign({}, this.stats, { ts: new Date().toISOString(), host: this.host, last_ledger: this.lastLedger, paused: !!this.paused,
      label: "mainnet READ-ONLY recorder; no keys, no orders", offers: Object.fromEntries([...this.books].map(([id, b]) => [id, b.offers.size])),
      amm: Object.fromEntries(Object.entries(this.amm).map(([k, v]) => [k, v ? v.acct : null])), cex: Object.keys(this.cex) });
    try { fs.writeFileSync(`${this.statusFile}.tmp`, JSON.stringify(s, null, 1)); fs.renameSync(`${this.statusFile}.tmp`, this.statusFile); } catch (_) { /* ignore */ }
  }

  async pollCex() {
    const get = async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(4000), headers: { "user-agent": "aether-alpha-recorder" } }); if (!r.ok) throw new Error(String(r.status)); return r.json(); };
    try { const j = await get("https://api.exchange.coinbase.com/products/XRP-USD/ticker"); this.cex.cb = { bid: Number(j.bid), ask: Number(j.ask), at: Date.now() }; } catch (_) { /* reference only */ }
    try { const j = await get("https://api.kraken.com/0/public/Ticker?pair=XRPUSD"); const x = j.result && j.result.XXRPZUSD; if (x) this.cex.kr = { bid: Number(x.b[0]), ask: Number(x.a[0]), at: Date.now() }; } catch (_) { /* reference only */ }
  }

  /** Coinbase public XRP-USD ticker over WebSocket (reference only; no account, no orders). */
  startCexWs() {
    let ws;
    const open = () => {
      try { ws = new WebSocket("wss://ws-feed.exchange.coinbase.com", { handshakeTimeout: 10000 }); } catch (_) { return setTimeout(open, 15000); }
      ws.on("open", () => ws.send(JSON.stringify({ type: "subscribe", product_ids: ["XRP-USD"], channels: ["ticker"] })));
      ws.on("message", (buf) => { let j; try { j = JSON.parse(buf); } catch (_) { return; } if (j.type === "ticker" && j.best_bid) this.cex.cbw = { bid: Number(j.best_bid), ask: Number(j.best_ask), at: Date.now() }; });
      ws.on("close", () => setTimeout(open, 5000));
      ws.on("error", () => { try { ws.terminate(); } catch (_) { /* ignore */ } });
    };
    open();
  }

  async run() {
    this.startCexWs();
    let stopped = false;
    process.on("SIGTERM", () => { stopped = true; this.out.close(); process.exit(0); });
    process.on("SIGINT", () => { stopped = true; this.out.close(); process.exit(0); });
    const cexTimer = setInterval(() => { if (!this.paused) this.pollCex().catch(() => {}); }, CEX_EVERY_MS);
    cexTimer.unref();
    while (!stopped) {
      try {
        await this.connect();
        const closed = new Promise((res) => this.ws.once("close", res));
        await this.bootstrap();
        const stall = setInterval(() => { if (Date.now() - this.lastLedgerAt > STALL_MS) { this.log("stall: no ledger for 30s; reconnecting"); this.ws.close(); } }, 5000);
        await closed;
        clearInterval(stall);
      } catch (e) { this.stats.errors += 1; this.log(`session error: ${e.message}`); if (this.ws) this.ws.close(); if (/tooBusy|rate limit/.test(e.message)) await new Promise((r) => setTimeout(r, 12000)); }
      this.stats.reconnects += 1;
      this.out.write({ t: "gap", ts: new Date().toISOString(), after_ledger: this.lastLedger, host: this.host });
      this.hostIdx = (this.hostIdx + 1) % this.hosts.length;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

if (require.main === module) {
  if (process.env.ALPHA_RECORDER_RUN !== "yes") { process.stdout.write("alpha recorder is default-off; set ALPHA_RECORDER_RUN=yes\n"); process.exit(0); }
  new Recorder().run();
}

module.exports = { Recorder, pairsResolved };
