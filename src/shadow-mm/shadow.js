"use strict";

/**
 * MAINNET SHADOW MARKET MAKER (XRP/RLUSD) -- read-only, simulated, no orders, not revenue.
 *
 * Owner-approved (t366u) as step 1 of: shadow 2-4 weeks -> graduation bar (positive after fees, max
 * drawdown < 5%, >= 14 days) -> ~100 XRP real pilot ONLY with explicit later owner approval.
 *
 * Every tick it reads the live XRPL mainnet XRP/RLUSD CLOB (book_offers, both sides), the XRP/RLUSD
 * AMM (amm_info) and the AMM's account_tx since the last quotes, then runs src/shadow-mm/sim.js for
 * each virtual 1000 XRP variant and appends one journal row. It never submits, signs, or loads a key:
 * the only network client is ReadOnlyRpc, which refuses anything but read methods.
 *
 * Default-off: SHADOW_MM_RUN=yes runs the loop; --once runs one tick; otherwise prints health.
 * Kill switch: the file /workspace/foundry-ops/SHADOW-PAUSE stops all simulation (journaled as paused).\n * HS20/HS30/HS40 stay on this 90s loop. SHADOW_MM_HS08CB is driven per validated ledger by src/shadow-mm/fast.js.
 */

const fs = require("node:fs");
const path = require("node:path");
const { ReadOnlyRpc } = require("./rpc");
const market = require("./market");
const sim = require("./sim");
const { planNextDeadline } = require("../perps/supervisor");

const LABEL = "mainnet shadow, simulated, no orders, not revenue";
const OPS = "/workspace/foundry-ops";
const SLEEP_CHUNK_MS = 5000;
const MAX_TX_PAGES = 5;

function loadJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { return fallback; } }
function saveJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(obj, null, 1));
  fs.renameSync(`${file}.tmp`, file);
}
function appendJournal(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}

function loadPolicy(file) {
  const p = JSON.parse(fs.readFileSync(file || path.join(__dirname, "..", "..", "policy", "shadow-mm-mainnet.json"), "utf8"));
  if (p.network_id_required !== 0) throw new Error("shadow-mm policy must require mainnet network_id 0");
  if (!(p.interval_ms >= 60000 && p.interval_ms <= 120000)) throw new Error("shadow-mm interval must be 60-120s");
  return p;
}

const CB_URL = "https://api.exchange.coinbase.com/products/XRP-USD/ticker";
/** Public Coinbase XRP-USD best bid/ask: a READ-ONLY price reference (no account, no orders). Returns mid or null. */
async function fetchCoinbaseMid(fetchFn) {
  try {
    const r = await (fetchFn || globalThis.fetch)(CB_URL, { signal: AbortSignal.timeout(4000), headers: { "user-agent": "aether-shadow-mm" } });
    if (!r.ok) return null;
    const j = await r.json();
    const b = Number(j.bid); const a = Number(j.ask);
    return b > 0 && a >= b ? (a + b) / 2 : null;
  } catch (_) { return null; }
}
function median(xs) { const s = xs.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; }

function buildContext(env, options) {
  const o = options || {};
  const e = env || {};
  const policy = o.policy || loadPolicy(e.SHADOW_MM_POLICY);
  const journal = e.SHADOW_MM_JOURNAL || path.join(OPS, "shadow-mm", "journal.jsonl");
  const stateFile = e.SHADOW_MM_STATE || path.join(OPS, "shadow-mm", "state.json");
  const killFile = e.SHADOW_MM_KILL_FILE || path.join(OPS, "SHADOW-PAUSE");
  const rpc = o.rpc || new ReadOnlyRpc({ hosts: policy.rpc_hosts, fetch: o.fetch });
  const cb = o.cb !== undefined ? o.cb : (o.rpc ? null : () => fetchCoinbaseMid());
  return { policy, journal, stateFile, killFile, rpc, cb, state: loadJson(stateFile, { variants: {} }), clock: o.clock, intervalMs: policy.interval_ms };
}

function gapMeta(ctx, now) {
  const prev = ctx.state.last_tick_at ? Date.parse(ctx.state.last_tick_at) : NaN;
  const mono = Number(process.hrtime.bigint() / 1000000n);
  const gap = Number.isFinite(prev) ? (now.getTime() - prev) / 1000 : null;
  const monoGap = ctx.lastMono !== undefined ? (mono - ctx.lastMono) / 1000 : null;
  ctx.lastMono = mono;
  const late = gap !== null && gap * 1000 > ctx.intervalMs * 1.5;
  return { gap_seconds: gap === null ? null : +gap.toFixed(3), mono_gap_seconds: monoGap === null ? null : +monoGap.toFixed(3),
    missed_ticks: late ? Math.max(0, Math.round((gap * 1000) / ctx.intervalMs) - 1) : 0, late };
}

async function ammTxSince(rpc, account, minLedger, maxLedger) {
  const rows = [];
  let marker;
  let truncated = false;
  for (let page = 0; page < MAX_TX_PAGES; page += 1) {
    const r = await rpc.call("account_tx", Object.assign({ account, ledger_index_min: minLedger, ledger_index_max: maxLedger, forward: true, limit: 200 }, marker ? { marker } : {}));
    rows.push(...(r.transactions || []));
    marker = r.marker;
    if (!marker) break;
    if (page === MAX_TX_PAGES - 1) truncated = true;
  }
  return { rows, truncated };
}

async function readMarket(ctx, nowMs) {
  const { rpc, policy } = ctx;
  const info = (await rpc.call("server_info", {})).info || {};
  const vl = info.validated_ledger || {};
  const feeDrops = Math.max(policy.tx_fee_floor_drops, Math.ceil(Number(vl.base_fee_xrp || 0.00001) * 1e6 * Number(info.load_factor || 1)));
  const xrp = { currency: "XRP" };
  const rl = { currency: policy.pair.quote_currency_hex, issuer: policy.pair.quote_issuer };
  const nowRipple = market.toRipple(nowMs);
  const asksR = await rpc.call("book_offers", { taker_gets: xrp, taker_pays: rl, limit: policy.book_limit, ledger_index: "validated" });
  const ledger = asksR.ledger_index || vl.seq;
  const bidsR = await rpc.call("book_offers", { taker_gets: rl, taker_pays: xrp, limit: policy.book_limit, ledger_index: ledger });
  const ammR = await rpc.call("amm_info", { asset: xrp, asset2: rl, ledger_index: ledger });
  const asks = market.parseBook(asksR.offers, "ask", nowRipple);
  const bids = market.parseBook(bidsR.offers, "bid", nowRipple);
  const snap = market.snapshot({ asks, bids, amm: ammR.amm, ledger, nowMs });
  return { info, network_id: info.network_id, feeDrops, asks, bids, snap, ammAccount: ammR.amm && ammR.amm.account, host: rpc.lastHost };
}

async function tick(ctx) {
  const { policy, state } = ctx;
  const now = ctx.clock ? ctx.clock() : new Date();
  const g = gapMeta(ctx, now);
  ctx.lastGap = g;
  state.last_tick_at = now.toISOString();
  const base = { ts: now.toISOString(), label: LABEL, mainnet: true, simulated: true, orders_placed: 0, gap_seconds: g.gap_seconds, mono_gap_seconds: g.mono_gap_seconds, missed_ticks: g.missed_ticks };
  if (fs.existsSync(ctx.killFile)) {
    for (const v of Object.values(state.variants)) { v.quotes = []; v.quote_ref = null; }
    const row = Object.assign(base, { decision: "paused", reason: `kill file ${ctx.killFile} present` });
    appendJournal(ctx.journal, row); saveJson(ctx.stateFile, state);
    return row;
  }
  let m;
  try { m = await readMarket(ctx, now.getTime()); } catch (e) {
    const row = Object.assign(base, { decision: "error", error: String(e.message || e).slice(0, 200) });
    appendJournal(ctx.journal, row); saveJson(ctx.stateFile, state);
    return row;
  }
  if (m.network_id !== undefined && m.network_id !== policy.network_id_required) {
    const row = Object.assign(base, { decision: "refused: network", network_id: m.network_id });
    appendJournal(ctx.journal, row); saveJson(ctx.stateFile, state);
    return row;
  }
  if (!(m.snap.mid > 0)) {
    const row = Object.assign(base, { decision: "error", error: "no mid price", market: m.snap });
    appendJournal(ctx.journal, row); saveJson(ctx.stateFile, state);
    return row;
  }
  // Fill evidence: AMM post-trade path since the earliest live quote's ledger.
  const placed = Object.values(state.variants).flatMap((v) => v.quotes || []).map((q) => q.placed_ledger).filter((x) => x > 0);
  let path_ = { n: 0, min: null, max: null, points: [] };
  let truncated = false;
  if (placed.length && m.ammAccount) {
    const minL = Math.min(...placed) + 1;
    if (minL <= m.snap.ledger) {
      const t = await ammTxSince(ctx.rpc, m.ammAccount, minL, m.snap.ledger).catch(() => ({ rows: [], truncated: true }));
      truncated = t.truncated;
      path_ = market.ammPath(t.rows, m.ammAccount, policy.pair.quote_currency_hex, null);
    }
  }
  const obs = { asks: m.asks, bids: m.bids, amm_points: path_.points, now_ripple: m.snap.ripple_time };
  // Coinbase anchor for variants with ref "coinbase": fair = CB mid x rolling median(DEX mid / CB mid).
  // Until 10 basis samples exist (or if Coinbase is unreachable) such a variant quotes off the DEX mid and says so.
  let cbMid = null; let refMid = null; let refSource = null;
  if (policy.variants.some((v) => v.ref === "coinbase" && v.cadence !== "ledger")) {
    cbMid = ctx.cb ? await ctx.cb() : null;
    state.cb_basis = state.cb_basis || [];
    if (cbMid) { state.cb_basis.push(m.snap.mid / cbMid); if (state.cb_basis.length > 200) state.cb_basis.shift(); }
    if (cbMid && state.cb_basis.length >= 10) { refMid = +(cbMid * median(state.cb_basis)).toFixed(6); refSource = "coinbase"; }
    else refSource = cbMid ? "dex_mid (warming up basis)" : "dex_mid (coinbase unavailable)";
  }
  const variants = [];
  // HS08CB (cadence: ledger) is driven by src/shadow-mm/fast.js on every validated ledger, not this 90s loop.
  for (const v of policy.variants.filter((x) => x.cadence !== "ledger")) {
    if (!state.variants[v.id]) state.variants[v.id] = sim.newVariant(v, m.snap.mid, policy, now.toISOString());
    const isCb = v.ref === "coinbase";
    const out = sim.stepVariant(state.variants[v.id], m.snap, obs, policy, { fee_drops: m.feeDrops, ref_mid: isCb ? refMid : null });
    if (isCb) Object.assign(out, { ref_source: refSource, coinbase_mid: cbMid, anchor_mid: refMid });
    variants.push(out);
  }
  const r6 = (x) => (x === null ? null : +x.toFixed(6));
  const row = Object.assign(base, { decision: "simulated", ledger: m.snap.ledger, rpc_host: m.host, fee_drops: m.feeDrops,
    market: m.snap, amm_path: { swaps: path_.n, min: r6(path_.min), max: r6(path_.max), truncated }, variants });
  appendJournal(ctx.journal, row);
  saveJson(ctx.stateFile, state);
  return row;
}

function summarize(row) {
  if (row.decision !== "simulated") return `${row.ts} ${row.decision}${row.error ? ` ${row.error}` : ""}`;
  const v = row.variants.map((x) => `${x.id}:eq=${x.equity_xrp.toFixed(3)} edge=${x.edge_vs_hold_xrp.toFixed(4)} fills=${x.fill_count_total}${x.fills.length ? `(+${x.fills.length})` : ""}`).join(" ");
  return `${row.ts} L${row.ledger} mid=${row.market.mid} spread=${row.market.spread_bps}bps amm_swaps=${row.amm_path.swaps} ${v}`;
}

function health(ctx) {
  let last = null;
  try { const l = fs.readFileSync(ctx.journal, "utf8").trim().split("\n"); last = JSON.parse(l[l.length - 1]); } catch (_) { /* none */ }
  return { role: "mainnet-shadow-mm", label: LABEL, killed: fs.existsSync(ctx.killFile), last_ts: last && last.ts, last_decision: last && last.decision };
}

async function main(argv, deps) {
  const args = argv || [];
  const o = deps || {};
  const env = o.env || {};
  const write = o.stdout || ((s) => process.stdout.write(s));
  const ctx = buildContext(env, o);
  if (args.includes("--once")) { write(`${summarize(await tick(ctx))}\n`); return 0; }
  if (env.SHADOW_MM_RUN !== "yes") { write(`${JSON.stringify(health(ctx))}\n`); return 0; }
  const interval = ctx.intervalMs;
  let stopped = false;
  if (o.stop) o.stop(() => { stopped = true; });
  // Per-ledger HS08CB loop (owner-approved t374u). Same process, same SHADOW-PAUSE, no keys.
  let fast = null;
  if (!o.noFast) {
    try {
      const { startFast } = require("./fast");
      fast = startFast({ env, policy: ctx.policy, killFile: ctx.killFile, log: write, sharedStateFile: ctx.stateFile });
    } catch (e) { write(`hs08cb fast start error: ${String(e.message || e).slice(0, 200)}\n`); }
  }
  const wallNow = o.wallNow || (() => Date.now());
  const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let deadline = wallNow();
  while (!stopped) {
    const started = wallNow();
    try {
      const row = await tick(ctx);
      const gg = ctx.lastGap;
      if (gg && gg.late) write(`${new Date(wallNow()).toISOString()} gap: ${gg.gap_seconds}s since last tick, ~${gg.missed_ticks} tick(s) missed; one catch-up tick, nothing replayed\n`);
      write(`${summarize(row)}\n`);
    } catch (e) { write(`tick error: ${String(e.message || e).slice(0, 200)}\n`); }
    deadline = planNextDeadline(deadline, wallNow(), interval, started).next;
    while (!stopped) {
      const left = deadline - wallNow();
      if (left <= 0) break;
      await sleep(Math.min(left, SLEEP_CHUNK_MS));
    }
  }
  if (fast && fast.stop) try { fast.stop(); } catch (_) { /* ignore */ }
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2), { env: process.env }).then((c) => { if (c) process.exit(c); }).catch((e) => { process.stderr.write(`${String(e.message || e)}\n`); process.exit(1); });
}

module.exports = { tick, main, buildContext, loadPolicy, readMarket, summarize, health, LABEL };
