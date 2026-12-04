"use strict";

/**
 * SHADOW_MM_HS08CB per-ledger loop -- MAINNET READ-ONLY, simulated, no orders, not revenue.
 *
 * Owner-approved t374u: this variant re-quotes on every validated ledger (~3-5 s), not every 90 s,
 * so it can follow the ~1-ledger Coinbase lead. HS20/HS30/HS40 stay on the 90 s loop in shadow.js.
 * Fills use the L3 model in fill-l3.js (queue position, partial fills, landing-ledger half-weight).
 * Coinbase XRP-USD comes from the public websocket ticker, with REST fallback every ~1.5 s.
 * If the Coinbase price is older than 5 s, or the DEX/Coinbase gap is past the dislocation limit,
 * quotes are pulled rather than quoted blind. SHADOW-PAUSE stops this loop too.
 *
 * No keys, no signing, no submits. The only XRPL client is src/alpha/ws-readonly.js (network_id 0).
 * Compact hourly-rotated journal under foundry-ops/shadow-mm/hs08cb/ (gzip + size cap).
 * The 14-day graduation clock is NOT reset; scorecard uses the earliest HS08CB tick (the short
 * 90 s journal, then this ledger journal).
 */

const fs = require("node:fs");
const path = require("node:path");
const WebSocket = require("ws");
const { ReadOnlyWs } = require("../alpha/ws-readonly");
const { L3Book, parseOfferEvents, parseAmmBalances, sig } = require("../alpha/book");
const { RotatingJsonl } = require("../alpha/store");
const C = require("../alpha/config");
const sim = require("./sim");
const { fillQuotes, queueAhead } = require("./fill-l3");

const ID = "SHADOW_MM_HS08CB";
const PAIR_ID = "XRP/RLUSD";
const LABEL = "mainnet shadow, simulated, no orders, not revenue";
const OPS = "/workspace/foundry-ops";
const CB_WS = "wss://ws-feed.exchange.coinbase.com";
const CB_REST = "https://api.exchange.coinbase.com/products/XRP-USD/ticker";

function loadJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { return fallback; } }
function saveJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(obj, null, 1));
  fs.renameSync(`${file}.tmp`, file);
}
function median(xs) { if (!xs.length) return null; const s = xs.slice().sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }
function pairSpec(policy) {
  const q = { currency: policy.pair.quote_currency_hex, issuer: policy.pair.quote_issuer, name: "RLUSD" };
  const baseA = C.XRP; const quoteA = q;
  return { id: PAIR_ID, base: "XRP", quote: "RLUSD", baseA, quoteA, baseKey: "XRP", quoteKey: C.assetKey(q) };
}

/** Public Coinbase XRP-USD mid. Websocket first; REST fallback. Read-only, no account. */
function startCoinbase(opts) {
  const o = opts || {};
  const restMs = o.restMs || 1500;
  const state = { mid: null, at: 0, source: null, stopped: false };
  let ws;
  const apply = (bid, ask, source) => {
    if (!(bid > 0) || !(ask >= bid)) return;
    state.mid = (bid + ask) / 2; state.at = Date.now(); state.source = source;
  };
  const openWs = () => {
    if (state.stopped) return;
    try { ws = o.WebSocket ? new o.WebSocket(CB_WS) : new WebSocket(CB_WS, { handshakeTimeout: 10000 }); }
    catch (_) { setTimeout(openWs, 8000); return; }
    ws.on("open", () => { try { ws.send(JSON.stringify({ type: "subscribe", product_ids: ["XRP-USD"], channels: ["ticker"] })); } catch (_) { /* ignore */ } });
    ws.on("message", (buf) => {
      let j; try { j = JSON.parse(buf); } catch (_) { return; }
      if (j.type === "ticker" && j.best_bid) apply(Number(j.best_bid), Number(j.best_ask), "ws");
    });
    ws.on("close", () => { if (!state.stopped) setTimeout(openWs, 4000); });
    ws.on("error", () => { try { ws.terminate(); } catch (_) { /* ignore */ } });
  };
  const rest = async () => {
    if (state.stopped) return;
    if (state.at && Date.now() - state.at < restMs) return;
    try {
      const r = await (o.fetch || globalThis.fetch)(CB_REST, { signal: AbortSignal.timeout(4000), headers: { "user-agent": "aether-shadow-mm" } });
      if (!r.ok) return;
      const j = await r.json();
      apply(Number(j.bid), Number(j.ask), state.source === "ws" && Date.now() - state.at < restMs ? "ws" : "rest");
    } catch (_) { /* reference only */ }
  };
  if (!o.offline) { openWs(); const t = setInterval(rest, restMs); if (t.unref) t.unref(); state._timer = t; rest(); }
  return {
    quote() { return { mid: state.mid, age_ms: state.mid ? Date.now() - state.at : null, source: state.source }; },
    apply, // tests
    stop() { state.stopped = true; try { ws && ws.terminate(); } catch (_) { /* ignore */ } if (state._timer) clearInterval(state._timer); },
  };
}

function cfgOf(policy, env) {
  const c = Object.assign({
    journal_dir: path.join(OPS, "shadow-mm", "hs08cb"),
    journal_prefix: "hs08cb",
    journal_cap_mb: 500,
    state_file: path.join(OPS, "shadow-mm", "hs08cb-state.json"),
    cb_stale_ms: 5000,
    cb_dislocation_pull: 0.01,
    cb_dislocation_resume: 0.008,
    cb_basis_min: 10,
    flush_delay_ms: 1500,
    landing_weight: 0.5,
  }, policy.hs08cb || {});
  if (env && env.SHADOW_MM_HS08CB_DIR) c.journal_dir = env.SHADOW_MM_HS08CB_DIR;
  if (env && env.SHADOW_MM_HS08CB_STATE) c.state_file = env.SHADOW_MM_HS08CB_STATE;
  return c;
}

function seedState(cfg, policy, sharedStateFile, mid, nowIso) {
  const st = loadJson(cfg.state_file, null);
  if (st && st.variant) return st;
  const shared = sharedStateFile ? loadJson(sharedStateFile, { variants: {} }) : { variants: {} };
  const vdef = policy.variants.find((v) => v.id === ID);
  const seeded = shared.variants && shared.variants[ID];
  return {
    variant: seeded || sim.newVariant(vdef, mid, policy, nowIso),
    cb_basis: (shared.cb_basis || []).slice(),
    pulled: false,
    last_ledger: 0,
    cadence_changed_at: nowIso,
    clock_note: "14-day clock not reset; first tick is the earliest HS08CB row across journals",
  };
}

/**
 * One ledger step (pure given its inputs). Mutates `state`. Returns a compact journal row.
 * input: { L, mid, best_bid, best_ask, spread_bps, ripple_time, bidLevels, askLevels, events, amm, prevAmm, cb, now, gap, fee_drops, paused }
 */
function stepLedger(state, input, policy, cfg) {
  const vdef = policy.variants.find((v) => v.id === ID);
  const nowIso = new Date(input.now).toISOString();
  const mid = input.mid;
  if (!state.variant) state.variant = sim.newVariant(vdef, mid || 1, policy, nowIso);
  const st = state.variant;
  // Keep quote objects in the L3 shape (rem, ahead, placed_ledger) on st.quotes.
  if (st.quotes) for (const q of st.quotes) { if (q.rem === undefined) q.rem = q.size; if (q.placed_ledger === undefined) q.placed_ledger = q.placed_ledger; }

  const base = { t: "tick", ts: nowIso, L: input.L, label: LABEL, id: ID, mid: mid ? +mid.toFixed(6) : null, spr: input.spread_bps, orders_placed: 0 };

  if (input.paused) {
    const live = (st.quotes || []).filter((q) => (q.rem === undefined ? q.size : q.rem) > 1e-9).length;
    if (live) { st.txs += live; st.fees_xrp += live * (input.fee_drops || 12) / 1e6; st.xrp -= live * (input.fee_drops || 12) / 1e6; }
    st.quotes = [];
    const mk = mid > 0 ? sim.marks(st, mid) : { equity_xrp: null, edge_vs_hold_xrp: null, max_drawdown_pct: st.max_dd_pct || 0, pnl_xrp: null };
    return Object.assign(base, { d: "paused", reason: "SHADOW-PAUSE", ...compact(st, mk, [], input, null) });
  }

  if (!(mid > 0)) return Object.assign(base, { d: "error", reason: "no mid" });

  // 1) fills from this ledger's real L3 / AMM flow (quotes already live)
  const fills = fillQuotes(st.quotes || [], input.L, input.events || [], input.prevAmm, input.amm, cfg.landing_weight);
  for (const f of fills) sim.applyFill(st, f.side, f.price, f.size);

  // 2) Coinbase anchor
  const cb = input.cb || {};
  const age = cb.age_ms;
  let refSource = "dex_mid";
  let anchor = mid;
  if (cb.mid > 0) {
    state.cb_basis = state.cb_basis || [];
    state.cb_basis.push(mid / cb.mid);
    if (state.cb_basis.length > 200) state.cb_basis.shift();
    if (state.cb_basis.length >= (cfg.cb_basis_min || 10)) {
      anchor = +(cb.mid * median(state.cb_basis)).toFixed(6);
      refSource = "coinbase";
    } else refSource = "dex_mid (warming up basis)";
  } else refSource = "dex_mid (coinbase unavailable)";

  const stale = !(cb.mid > 0) || age === null || age > (cfg.cb_stale_ms || 5000);
  const disloc = mid > 0 && anchor > 0 ? Math.abs(anchor / mid - 1) : 0;
  const pullLim = state.pulled ? (cfg.cb_dislocation_resume || 0.008) : (cfg.cb_dislocation_pull || 0.01);
  const dislocated = refSource === "coinbase" && disloc > pullLim;
  const gap = !!input.gap;
  let decision = "rest";
  let reason = "resting";
  const feeDrops = input.fee_drops || 12;
  const requoteMove = vdef.requote_move || policy.requote_move || 0.0003;

  const live = (st.quotes || []).filter((q) => (q.rem === undefined ? q.size : q.rem) > 1e-9);
  const cancelLive = () => {
    const n = live.length;
    if (n) { st.txs += n; const fee = n * feeDrops / 1e6; st.fees_xrp += fee; st.xrp -= fee; }
    st.quotes = [];
    return n;
  };

  if (gap) {
    cancelLive(); decision = "gap"; reason = "ledger gap: quotes cancelled (missed fills unobservable)"; state.pulled = false; st.quote_ref = null;
  } else if (stale) {
    cancelLive(); decision = "pulled"; reason = `coinbase stale or missing (age_ms=${age === null ? "n/a" : age})`; state.pulled = true;
  } else if (dislocated) {
    cancelLive(); decision = "pulled"; reason = `dislocation ${(disloc * 100).toFixed(3)}% > ${(pullLim * 100).toFixed(2)}%`; state.pulled = true;
  } else {
    state.pulled = false;
    const moved = st.quote_ref ? Math.abs(anchor - st.quote_ref) / st.quote_ref : Infinity;
    const filledAny = fills.length > 0 || live.length !== (st.quotes || []).length;
    const need = !live.length || filledAny || moved > requoteMove;
    if (need) {
      const cancelled = cancelLive();
      const market = { mid, best_bid: input.best_bid, best_ask: input.best_ask, ledger: input.L, ripple_time: input.ripple_time };
      const plan = sim.planQuotes(st, market, policy, anchor);
      const newQ = [];
      for (const q of plan.quotes) {
        const levels = q.side === "bid" ? input.bidLevels : input.askLevels;
        newQ.push({
          side: q.side, price: q.price, size: q.size, rem: q.size,
          ahead: queueAhead(levels, q.price), placed_ledger: input.L,
          placed_ripple: input.ripple_time, expires_ripple: input.ripple_time + (policy.quote_expiry_seconds || 300),
        });
      }
      st.quotes = newQ;
      st.quote_ref = anchor;
      const fee = newQ.length * feeDrops / 1e6;
      st.fees_xrp += fee; st.xrp -= fee; st.txs += newQ.length;
      decision = newQ.length ? "q" : "flat";
      reason = plan.reason;
      void cancelled;
    }
  }

  const mk = sim.marks(st, mid);
  return Object.assign(base, { d: decision, reason, ...compact(st, mk, fills, input, { anchor, refSource, age, disloc, cb }) });
}

function compact(st, mk, fills, input, ref) {
  const qs = (st.quotes || []).filter((q) => (q.rem === undefined ? q.size : q.rem) > 1e-9)
    .map((q) => [q.side === "bid" ? "b" : "a", +q.price.toPrecision(7), +(q.rem === undefined ? q.size : q.rem).toFixed(4)]);
  const out = {
    eq: mk.equity_xrp, hold: mk.hold_xrp, pnl: mk.pnl_xrp, edge: mk.edge_vs_hold_xrp,
    real: mk.realized_xrp, unrl: mk.unrealized_xrp, fees: mk.fees_xrp_total,
    dd: mk.max_drawdown_pct, inv: mk.inventory_xrp, xrp: mk.xrp, rl: mk.rlusd,
    fill_n: st.fills, fill_x: +(st.fill_xrp || 0).toFixed(4), tx_n: st.txs,
    fills: fills.map((f) => [f.side[0], +f.price.toPrecision(7), +f.size.toFixed(4), f.via[0]]),
    q: qs,
  };
  if (ref) {
    out.cb = ref.cb && ref.cb.mid ? +ref.cb.mid.toFixed(6) : null;
    out.age = ref.age === null || ref.age === undefined ? null : Math.round(ref.age);
    out.src = ref.cb && ref.cb.source;
    out.anc = ref.anchor ? +ref.anchor.toFixed(6) : null;
    out.ref = ref.refSource;
    out.dis = ref.disloc !== undefined ? +ref.disloc.toFixed(5) : null;
  }
  if (input && input.cb && input.cb.source) out.src = input.cb.source;
  return out;
}

function toScorecardRow(t) {
  if (t.t === "pause" || t.d === "paused") {
    return { ts: t.ts, decision: "paused", market: { mid: t.mid, spread_bps: t.spr }, variants: t.eq ? [variantFromTick(t)] : [] };
  }
  if (t.t !== "tick" || t.d === "error") return { ts: t.ts, decision: t.d === "error" ? "error" : "simulated", market: { mid: t.mid, spread_bps: t.spr }, variants: t.eq ? [variantFromTick(t)] : [] };
  return { ts: t.ts, decision: "simulated", ledger: t.L, market: { mid: t.mid, spread_bps: t.spr }, variants: [variantFromTick(t)] };
}
function variantFromTick(t) {
  return {
    id: ID, half_spread: 0.0008, equity_xrp: t.eq, pnl_xrp: t.pnl, hold_xrp: t.hold,
    edge_vs_hold_xrp: t.edge, realized_xrp: t.real, unrealized_xrp: t.unrl, fees_xrp_total: t.fees,
    fill_count_total: t.fill_n, fill_xrp_total: t.fill_x, tx_count_total: t.tx_n,
    inventory_xrp: t.inv, max_drawdown_pct: t.dd, xrp: t.xrp, rlusd: t.rl,
    ref_source: t.ref, coinbase_mid: t.cb, anchor_mid: t.anc, coinbase_age_ms: t.age,
  };
}

/** Load compact HS08CB journal dir into scorecard-shaped rows. */
function loadFastRows(dir, prefix) {
  if (!dir || !fs.existsSync(dir)) return [];
  const { readAll } = require("../alpha/store");
  const out = [];
  try { readAll(dir, prefix || "hs08cb", (r) => { if (r && (r.t === "tick" || r.t === "pause")) out.push(toScorecardRow(r)); }); }
  catch (_) { /* empty or unreadable */ }
  return out;
}

function startFast(opts) {
  const o = opts || {};
  const env = o.env || {};
  const policy = o.policy;
  const cfg = cfgOf(policy, env);
  const killFile = o.killFile || path.join(OPS, "SHADOW-PAUSE");
  const log = o.log || ((s) => process.stdout.write(s));
  const pair = pairSpec(policy);
  const writer = o.writer || new RotatingJsonl(cfg.journal_dir, { prefix: cfg.journal_prefix, capMb: cfg.journal_cap_mb });
  const cex = o.cex || startCoinbase({ restMs: (policy.hs08cb && policy.hs08cb.cb_rest_ms) || 1500 });
  const mid0 = 0.78;
  const state = seedState(cfg, policy, o.sharedStateFile, mid0, new Date().toISOString());
  // If we inherited a 90s variant, convert its quotes to the L3 shape (or drop them: they were
  // placed under a different fill model / cadence). Dropping is cleaner; equity/clock are kept.
  if (state.variant && state.variant.quotes && state.variant.quotes.length && state.variant.quotes[0].rem === undefined) {
    state.variant.quotes = [];
    state.variant.quote_ref = null;
  }
  const book = new L3Book(pair);
  const pending = {};
  const seen = new Map();
  let prevAmm = null;
  let amm = null;
  let ammAccount = null;
  let flushedLedger = 0;
  let lastLedgerAt = 0;
  let stopped = false;
  let hostIdx = 0;
  const hosts = C.MAINNET_WSS;
  let ws = null;

  const writeStatus = () => {
    const q = cex.quote();
    const s = { ts: new Date().toISOString(), label: LABEL, id: ID, cadence: "per_validated_ledger", last_ledger: state.last_ledger,
      host: state.host, paused: fs.existsSync(killFile), equity_xrp: state.variant && state.variant.xrp, cb_age_ms: q.age_ms, cb_source: q.source,
      clock_note: state.clock_note };
    try { fs.writeFileSync(`${cfg.state_file.replace(/state\.json$/, "status.json")}.tmp`, JSON.stringify(s, null, 1));
      fs.renameSync(`${cfg.state_file.replace(/state\.json$/, "status.json")}.tmp`, cfg.state_file.replace(/state\.json$/, "status.json")); } catch (_) { /* ignore */ }
  };

  const applyPending = (L) => {
    const evs = [];
    for (const k of Object.keys(pending).map(Number).sort((a, b) => a - b)) {
      if (k > L) break;
      const items = pending[k].sort((a, b) => (a.ti || 0) - (b.ti || 0));
      delete pending[k];
      for (const it of items) {
        for (const ev of it.evs) { if (k > book.snapLedger) book.apply(ev); evs.push(ev); }
        if (it.ammCh && ammAccount) {
          const ch = it.ammCh[ammAccount];
          if (ch && amm) {
            if (ch[pair.baseKey] !== undefined) amm = [ch[pair.baseKey], amm[1], amm[2]];
            if (ch[pair.quoteKey] !== undefined) amm = [amm[0], ch[pair.quoteKey], amm[2]];
            if (ch.__fee !== undefined) amm = [amm[0], amm[1], ch.__fee];
          }
        }
      }
    }
    return evs;
  };

  const flushLedger = (m) => {
    const now = Date.now();
    const L = m.ledger_index;
    const evs = applyPending(L);
    flushedLedger = Math.max(flushedLedger, L);
    const nowRipple = Math.floor(now / 1000) - 946684800;
    const bidLevels = book.levels("b", 30, nowRipple);
    const askLevels = book.levels("a", 30, nowRipple);
    const bestBid = bidLevels.length ? bidLevels[0][0] : null;
    const bestAsk = askLevels.length ? askLevels[0][0] : null;
    const mid = bestBid && bestAsk ? (bestBid + bestAsk) / 2 : (amm && amm[0] > 0 ? amm[1] / amm[0] : null);
    const spread = mid && bestBid && bestAsk ? +(((bestAsk - bestBid) / mid) * 1e4).toFixed(2) : null;
    const gap = state.last_ledger > 0 && L !== state.last_ledger + 1;
    const feeDrops = Math.max(policy.tx_fee_floor_drops || 12, Number(m.fee_base) || 0);
    const row = stepLedger(state, {
      L, mid, best_bid: bestBid, best_ask: bestAsk, spread_bps: spread, ripple_time: nowRipple,
      bidLevels, askLevels, events: evs.map((e) => ({ s: e.s, op: e.op, px: e.px, d: e.d })),
      amm, prevAmm, cb: cex.quote(), now, gap, fee_drops: feeDrops, paused: fs.existsSync(killFile),
    }, policy, cfg);
    prevAmm = amm;
    state.last_ledger = L;
    writer.write(row);
    saveJson(cfg.state_file, { variant: state.variant, cb_basis: state.cb_basis, pulled: state.pulled, last_ledger: L, cadence_changed_at: state.cadence_changed_at, clock_note: state.clock_note });
    if (L % 5 === 0) writeStatus();
    if (row.d !== "rest" || (row.fills && row.fills.length) || L % 15 === 0) {
      log(`${row.ts} HS08CB L${L} ${row.d} mid=${row.mid} anc=${row.anc || "-"} age=${row.age}ms src=${row.src || "-"} eq=${row.eq} edge=${row.edge} fills=${row.fill_n}${row.fills && row.fills.length ? `(+${row.fills.length})` : ""} ${row.reason || ""}\n`);
    }
  };

  const onStream = (m) => {
    if (m.type === "ledgerClosed") {
      lastLedgerAt = Date.now();
      setTimeout(() => { try { flushLedger(m); } catch (e) { log(`hs08cb flush err ${String(e.message || e).slice(0, 200)}\n`); } }, cfg.flush_delay_ms);
      return;
    }
    if (m.type !== "transaction" || !m.validated) return;
    const tx = m.transaction || m.tx_json || {};
    const h = m.hash || tx.hash;
    if (seen.has(h)) return;
    seen.set(h, m.ledger_index);
    if (seen.size > 20000) { for (const [k, l] of seen) if (l < m.ledger_index - 50) seen.delete(k); }
    const evs = parseOfferEvents(tx, m.meta, [pair], m.ledger_index);
    const ammCh = ammAccount ? parseAmmBalances(m.meta, new Set([ammAccount])) : {};
    if (!evs.length && !Object.keys(ammCh).length) return;
    (pending[m.ledger_index] = pending[m.ledger_index] || []).push({ evs, ammCh, ti: m.meta && m.meta.TransactionIndex });
  };

  const session = async () => {
    for (let i = 0; i < hosts.length; i += 1) {
      const url = hosts[(hostIdx + i) % hosts.length];
      try {
        const c = new ReadOnlyWs(url);
        await c.connect();
        hostIdx = (hostIdx + i) % hosts.length;
        ws = c; state.host = url;
        log(`${new Date().toISOString()} hs08cb connected ${url} network_id=${c.serverInfo && c.serverInfo.network_id}\n`);
        return c;
      } catch (e) { log(`hs08cb connect ${url} failed: ${e.message}\n`); }
    }
    throw new Error("all mainnet hosts failed");
  };

  const bootstrap = async (c) => {
    c.on("stream", (m) => { try { onStream(m); } catch (e) { log(`hs08cb stream err ${e.message}\n`); } });
    const xrp = { currency: "XRP" };
    const rl = { currency: policy.pair.quote_currency_hex, issuer: policy.pair.quote_issuer };
    try {
      const a = await c.request("amm_info", { asset: xrp, asset2: rl, ledger_index: "validated" });
      if (a.amm) { ammAccount = a.amm.account; amm = [C.amountValue(a.amm.amount), C.amountValue(a.amm.amount2), a.amm.trading_fee]; }
    } catch (_) { /* AMM optional */ }
    await c.request("subscribe", Object.assign({ streams: ["ledger"], books: [{ taker_gets: xrp, taker_pays: rl, both: true }] }, ammAccount ? { accounts: [ammAccount] } : {}));
    const get = async (gets, pays) => {
      const r = await c.request("book_offers", { taker_gets: gets, taker_pays: pays, limit: 200, ledger_index: "validated" });
      return r;
    };
    const asks = await get(xrp, rl); const bids = await get(rl, xrp);
    const L = Math.min(asks.ledger_index, bids.ledger_index);
    book.loadSnapshot(asks.offers, bids.offers, L);
    book.snapLedger = L;
    lastLedgerAt = Date.now();
    writer.write({ t: "meta", ts: new Date().toISOString(), host: state.host, cadence: "per_validated_ledger", clock_note: state.clock_note, amm: ammAccount, label: LABEL });
  };

  const loop = async () => {
    while (!stopped) {
      try {
        const c = await session();
        const closed = new Promise((res) => c.once("close", res));
        await bootstrap(c);
        const stall = setInterval(() => { if (Date.now() - lastLedgerAt > 30000) { log("hs08cb stall: no ledger for 30s; reconnecting\n"); c.close(); } }, 5000);
        await closed;
        clearInterval(stall);
      } catch (e) {
        log(`hs08cb session error: ${String(e.message || e).slice(0, 200)}\n`);
        if (ws) try { ws.close(); } catch (_) { /* ignore */ }
        if (/tooBusy|rate limit/.test(String(e.message || e))) await new Promise((r) => setTimeout(r, 12000));
      }
      if (stopped) break;
      writer.write({ t: "gap", ts: new Date().toISOString(), after_ledger: state.last_ledger, host: state.host });
      hostIdx = (hostIdx + 1) % hosts.length;
      await new Promise((r) => setTimeout(r, 3000));
    }
  };

  loop();
  return {
    stop() { stopped = true; try { cex.stop(); } catch (_) { /* ignore */ } try { writer.close(); } catch (_) { /* ignore */ } try { ws && ws.close(); } catch (_) { /* ignore */ } },
    state, cfg,
  };
}

module.exports = { startFast, startCoinbase, stepLedger, cfgOf, seedState, loadFastRows, toScorecardRow, ID, LABEL };
