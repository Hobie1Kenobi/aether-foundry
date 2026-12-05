"use strict";

/**
 * Shared public Coinbase XRP-USD reference feed (plus optional Kraken REST).
 * READ-ONLY: no account, no API key, no orders. Used by the alpha recorder and SHADOW_MM_HS08CB.
 *
 * Why this exists: on 2026-12-04 13:36 CT the recorder's Coinbase ticker WebSocket went silent
 * (no close/error) after a ~52 s event-loop stall. The last tick (0.7798/0.7799) sat in memory
 * for 26+ hours while REST and Kraken stayed fresh. startCexWs subscribed only to "ticker",
 * had no heartbeat, and had no staleness watchdog, so it never reconnected.
 *
 * This feed:
 *  - subscribes to ticker + heartbeat (Coinbase sends a heartbeat every ~1 s);
 *  - force-reconnects with exponential backoff if no message arrives for stallMs (default 8 s)
 *    or no ticker arrives for tickerStallMs (default 20 s) even if heartbeats continue;
 *  - keeps REST (and optional Kraken) as a clearly-flagged fallback;
 *  - exposes health counters (silent_stalls, reconnects, ws_idle_ms, source).
 */

const WebSocket = require("ws");

const CB_WS = "wss://ws-feed.exchange.coinbase.com";
const CB_REST = "https://api.exchange.coinbase.com/products/XRP-USD/ticker";
const KR_REST = "https://api.kraken.com/0/public/Ticker?pair=XRPUSD";
const DEFAULTS = {
  restMs: 1500,
  stallMs: 8000,
  tickerStallMs: 20000,
  backoffStartMs: 1000,
  backoffMaxMs: 30000,
  watchdogMs: 1000,
  kraken: false,
  product: "XRP-USD",
  userAgent: "aether-cex-feed",
};

function startCexFeed(opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  const health = {
    ws_connected: false, ws_ticks: 0, heartbeats: 0, rest_ticks: 0, kr_ticks: 0,
    reconnects: 0, silent_stalls: 0, ticker_stalls: 0, rest_fallbacks: 0,
    last_open_at: 0, last_close_at: 0, last_error: null, last_source: null,
  };
  const wsQuote = { bid: null, ask: null, at: 0, lastMessageAt: 0, lastTickerAt: 0, lastHeartbeatAt: 0 };
  const restQuote = { bid: null, ask: null, at: 0 };
  const krQuote = { bid: null, ask: null, at: 0 };
  const state = { stopped: false, backoff: o.backoffStartMs, opening: false };
  let ws = null; let openTimer = null; let watchdogTimer = null; let restTimer = null;

  const apply = (slot, bid, ask, at) => {
    if (!(bid > 0) || !(ask >= bid)) return false;
    slot.bid = bid; slot.ask = ask; slot.at = at || now();
    return true;
  };

  const openWs = () => {
    if (state.stopped || state.opening) return;
    state.opening = true;
    const WS = o.WebSocket || WebSocket;
    try { ws = o.WebSocket ? new WS(CB_WS) : new WS(CB_WS, { handshakeTimeout: 10000 }); }
    catch (e) { state.opening = false; health.last_error = String(e && e.message || e).slice(0, 120); scheduleReconnect("construct"); return; }
    const mine = ws;
    ws.on("open", () => {
      if (ws !== mine || state.stopped) return;
      state.opening = false;
      health.ws_connected = true;
      health.last_open_at = now();
      wsQuote.lastMessageAt = now();
      try { ws.send(JSON.stringify({ type: "subscribe", product_ids: [o.product], channels: ["ticker", "heartbeat"] })); } catch (_) { /* ignore */ }
    });
    ws.on("message", (buf) => {
      if (ws !== mine) return;
      let j; try { j = JSON.parse(buf); } catch (_) { return; }
      const t = now();
      wsQuote.lastMessageAt = t;
      if (j.type === "heartbeat") { health.heartbeats += 1; wsQuote.lastHeartbeatAt = t; return; }
      if (j.type === "ticker" && j.best_bid) {
        if (apply(wsQuote, Number(j.best_bid), Number(j.best_ask), t)) {
          health.ws_ticks += 1;
          wsQuote.lastTickerAt = t;
          state.backoff = o.backoffStartMs;
        }
      }
    });
    ws.on("close", () => {
      if (ws !== mine) return;
      health.ws_connected = false; health.last_close_at = now(); state.opening = false;
      if (!state.stopped) scheduleReconnect("close");
    });
    ws.on("error", (e) => {
      if (ws !== mine) return;
      health.last_error = String((e && e.message) || e || "error").slice(0, 120);
      try { ws.terminate(); } catch (_) { /* ignore */ }
    });
  };

  const scheduleReconnect = (why) => {
    if (state.stopped || openTimer) return;
    health.reconnects += 1;
    const wait = state.backoff;
    state.backoff = Math.min(state.backoff * 2, o.backoffMaxMs);
    log(`cex-feed reconnect in ${wait}ms after ${why}`);
    openTimer = setTimeout(() => { openTimer = null; if (!state.stopped) openWs(); }, wait);
    if (openTimer.unref) openTimer.unref();
  };

  const forceReconnect = (why) => {
    log(`cex-feed ${why}`);
    health.ws_connected = false;
    state.opening = false;
    try { if (ws) ws.terminate(); } catch (_) { /* ignore */ }
    if (!state.stopped) scheduleReconnect(why);
  };

  const watch = () => {
    if (state.stopped || !health.ws_connected) return;
    const t = now();
    const origin = wsQuote.lastMessageAt || health.last_open_at || t;
    const msgAge = t - origin;
    const tickOrigin = wsQuote.lastTickerAt || health.last_open_at || t;
    const tickAge = t - tickOrigin;
    if (msgAge > o.stallMs) {
      health.silent_stalls += 1;
      forceReconnect(`silent stall (${msgAge}ms without heartbeat/ticker)`);
    } else if (tickAge > o.tickerStallMs) {
      health.ticker_stalls += 1;
      forceReconnect(`ticker stall (${tickAge}ms without ticker)`);
    }
  };

  const pack = (s, t) => (s.at && s.bid > 0 ? { bid: s.bid, ask: s.ask, at: s.at, age: t - s.at } : null);

  const pick = (maxAgeMs) => {
    const t = now();
    const wsP = pack(wsQuote, t); const restP = pack(restQuote, t); const krP = o.kraken ? pack(krQuote, t) : null;
    const fresh = (p) => p && p.age <= maxAgeMs;
    if (fresh(wsP)) return Object.assign(wsP, { source: "ws" });
    if (fresh(restP)) return Object.assign(restP, { source: "rest" });
    if (fresh(krP)) return Object.assign(krP, { source: "kraken" });
    const cands = [
      wsP && Object.assign(wsP, { source: "ws" }),
      restP && Object.assign(restP, { source: "rest" }),
      krP && Object.assign(krP, { source: "kraken" }),
    ].filter(Boolean).sort((a, b) => a.age - b.age);
    return cands[0] || { bid: null, ask: null, at: 0, age: null, source: null };
  };

  const quote = (qopts) => {
    const maxAge = (qopts && qopts.maxAgeMs) !== undefined ? qopts.maxAgeMs : 15000;
    const p = pick(maxAge);
    const t = now();
    if (p.source && p.source !== "ws" && health.last_source === "ws") health.rest_fallbacks += 1;
    if (p.source) health.last_source = p.source;
    return {
      bid: p.bid, ask: p.ask,
      mid: p.bid > 0 ? (p.bid + p.ask) / 2 : null,
      age_ms: p.age === null || p.age === undefined ? null : p.age,
      source: p.source,
      ws_idle_ms: wsQuote.lastTickerAt ? t - wsQuote.lastTickerAt : (health.last_open_at ? t - health.last_open_at : null),
      ws_connected: health.ws_connected,
      fallback: !!(p.source && p.source !== "ws"),
    };
  };

  const snapshot = () => {
    const t = now();
    const arr = (s) => (s.at && s.bid > 0 ? [s.bid, s.ask, t - s.at] : undefined);
    const q = quote({ maxAgeMs: 15000 });
    const out = { cbw: arr(wsQuote), cb: arr(restQuote) };
    if (o.kraken) out.kr = arr(krQuote);
    out.h = { src: q.source, idle: q.ws_idle_ms == null ? null : Math.round(q.ws_idle_ms), stall: health.silent_stalls, tst: health.ticker_stalls, rec: health.reconnects, fb: health.rest_fallbacks, wt: health.ws_ticks, hb: health.heartbeats };
    return out;
  };

  const healthView = () => {
    const q = quote({ maxAgeMs: 15000 });
    return Object.assign({}, health, {
      ts: new Date(now()).toISOString(),
      source: q.source, age_ms: q.age_ms, ws_idle_ms: q.ws_idle_ms, mid: q.mid, fallback: q.fallback,
    });
  };

  const restOnce = async () => {
    if (state.stopped) return;
    const get = async (url) => {
      const r = await (o.fetch || globalThis.fetch)(url, { signal: AbortSignal.timeout(4000), headers: { "user-agent": o.userAgent } });
      if (!r.ok) throw new Error(String(r.status));
      return r.json();
    };
    try { const j = await get(CB_REST); if (apply(restQuote, Number(j.bid), Number(j.ask))) health.rest_ticks += 1; } catch (_) { /* reference only */ }
    if (o.kraken) {
      try {
        const j = await get(KR_REST);
        const x = j.result && j.result.XXRPZUSD;
        if (x && apply(krQuote, Number(x.b[0]), Number(x.a[0]))) health.kr_ticks += 1;
      } catch (_) { /* reference only */ }
    }
  };

  if (!o.offline) {
    openWs();
    restTimer = setInterval(() => { restOnce().catch(() => {}); }, o.restMs);
    if (restTimer.unref) restTimer.unref();
    restOnce().catch(() => {});
    if (o.watchdogMs > 0) {
      watchdogTimer = setInterval(watch, o.watchdogMs);
      if (watchdogTimer.unref) watchdogTimer.unref();
    }
  }

  return {
    quote, snapshot, watch, health: healthView, restOnce,
    apply(bid, ask, source) {
      const t = now();
      if (source === "rest") apply(restQuote, bid, ask, t);
      else if (source === "kraken") apply(krQuote, bid, ask, t);
      else { apply(wsQuote, bid, ask, t); wsQuote.lastTickerAt = t; wsQuote.lastMessageAt = t; }
    },
    stop() {
      state.stopped = true;
      try { ws && ws.terminate(); } catch (_) { /* ignore */ }
      if (openTimer) clearTimeout(openTimer);
      if (watchdogTimer) clearInterval(watchdogTimer);
      if (restTimer) clearInterval(restTimer);
    },
    _ws() { return ws; },
    _health: health,
  };
}

/** Back-compat wrapper used by SHADOW_MM_HS08CB (no Kraken). */
function startCoinbase(opts) {
  return startCexFeed(Object.assign({ kraken: false, userAgent: "aether-shadow-mm" }, opts || {}));
}

module.exports = { startCexFeed, startCoinbase, CB_WS, CB_REST, KR_REST, DEFAULTS };
