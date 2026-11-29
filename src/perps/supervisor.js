"use strict";

/**
 * PERPS PRACTICE SANDBOX supervisor (XRPL Testnet only, stand-in margin engine, no SGX).
 *
 * Modelled on src/business/dex/supervisor.js: default-off (FOUNDRY_PERPS_SUPERVISOR=yes to run),
 * one decision per cell each interval, journal every decision, tests call tick() directly.
 * Twelve house wallets (4 strategies x 2x/5x/10x) trade against each other; nothing here is revenue.
 *
 * Hard rules (policy/perps-sandbox.json):
 *   - refuses to start, and skips every tick, unless XRPL server_info network_id === 1
 *   - kill file present -> no new orders (resting MM quotes are cancelled)
 *   - notional <= equity x leverage; leverage fixed per cell; reduce legs at 20x
 *   - 50% drawdown from the cell's high-water -> flatten + pause (resume: --resume CELL)
 *   - daily order cap per cell; a cell holding more than 50 XRP of collateral does not trade
 * Seeds: read by path from PERPS_SECRETS_FILE, only PERP_CELL_<ID>_SEED keys. Never logged.
 */

const fs = require("node:fs");
const path = require("node:path");
const { PerpClient, identityFromSeed, xrplNetworkId } = require("./client");
const risk = require("./risk");
const scorer = require("./scorer");
const STRATEGIES = {
  trend: require("./strategies/trend"),
  meanrev: require("./strategies/meanrev"),
  carry: require("./strategies/carry"),
  mm: require("./strategies/mm"),
};

const LABEL = "sandbox: stand-in margin engine; house practice, not revenue";
const MIN_INTERVAL_MS = 30000;
const HISTORY_MAX = 600;

function readCellSeeds(file, cells) {
  const out = {};
  const text = fs.readFileSync(file, "utf8");
  for (const line of text.split("\n")) {
    const m = /^PERP_CELL_([A-Z0-9_]+)_SEED=(.+)$/.exec(line.trim());
    if (m && cells.some((c) => c.id === m[1])) out[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
  return out;
}

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { return fallback; }
}

function saveJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  fs.renameSync(tmp, file);
}

function appendJournal(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}

function num(x) { const n = Number(x); return Number.isFinite(n) ? n : 0; }

function accountFrom(body) {
  const d = (body && body.data) || {};
  const positions = d.positions || [];
  return {
    equity: num(d.equity !== undefined ? d.equity : num(d.available_margin) + num(d.used_margin)),
    available: num(d.available_margin), used: num(d.used_margin), upnl: num(d.unrealized_pnl),
    realized: num(d.realized_pnl), fees: num(d.fees_paid), funding_paid: num(d.funding_paid),
    xrp: num(d.xrp_balance), positions, netSize: risk.netSize(positions),
  };
}

async function marketSnapshot(ctx) {
  const f = ctx.fetch || globalThis.fetch;
  const st = await (await f(ctx.policy.engine_status, { signal: AbortSignal.timeout(10000) })).json();
  const ob = (await ctx.publicClient.orderbook()).body || {};
  const bestBid = ob.bids && ob.bids.length ? num(ob.bids[0][0]) : 0;
  const bestAsk = ob.asks && ob.asks.length ? num(ob.asks[0][0]) : 0;
  return { mark: num(st.mark_price), index: num(st.index_price), bestBid, bestAsk, price_ts: st.price_timestamp || null };
}

async function submit(client, cellState, cap, order, results) {
  if (cellState.orders_today >= cap) { results.push(Object.assign({}, order, { status: "skipped", error: "daily order cap" })); return false; }
  cellState.orders_today += 1;
  let r;
  try { r = await client.order(order); } catch (e) { results.push(Object.assign({}, order, { status: "error", error: String(e.message || e).slice(0, 200) })); return true; }
  const b = r.body || {};
  results.push(Object.assign({}, order, {
    http: r.status, status: r.ok ? (b.order_status || "ok") : "rejected", order_id: b.order_id,
    filled: b.filled, failed_fills: b.failed_fills, trades: (b.trades || []).map((t) => ({ id: t.trade_id, price: t.price, size: t.size, maker: t.maker_user_id, taker: t.taker_user_id })),
    error: r.ok ? undefined : String(b.message || "").slice(0, 200),
  }));
  return true;
}

async function cellTick(ctx, cell, market, killed) {
  const { policy, state, now } = ctx;
  const client = ctx.clients[cell.id];
  const st = state.cells[cell.id] || (state.cells[cell.id] = { peak: 0, day: null, orders_today: 0, paused: false, quote_ref: null, quote_net: null });
  const day = risk.ctDay(now);
  if (st.day !== day) { st.day = day; st.orders_today = 0; }
  const row = { ts: now.toISOString(), cell: cell.id, strategy: cell.strategy, leverage: cell.leverage, address: client.address, label: LABEL, sandbox: true,
    market: { mark: market.mark, index: market.index, bid: market.bestBid, ask: market.bestAsk } };
  const bal = await client.balance();
  const acct = accountFrom(bal.body);
  row.account = { equity: acct.equity, net: acct.netSize, xrp: acct.xrp, used: acct.used, upnl: acct.upnl, realized: acct.realized, fees: acct.fees, funding_paid: acct.funding_paid, positions: acct.positions.length };
  row.orders = [];
  if (acct.xrp > policy.caps.max_deposit_xrp_per_cell) { row.decision = "over_deposit_cap"; return row; }
  if (!(acct.equity > 0) && acct.positions.length === 0) { row.decision = "unfunded"; return row; }
  if (acct.equity > st.peak) st.peak = acct.equity;
  row.peak = st.peak;
  row.drawdown = +risk.drawdown(st.peak, acct.equity).toFixed(4);
  if (st.paused) { row.decision = "paused"; return row; }
  if (killed) {
    if (cell.strategy === "mm") { await client.cancelAll(); st.quote_ref = null; }
    row.decision = "killed (PERP-PAUSE present)"; return row;
  }
  const book = { bestBid: market.bestBid, bestAsk: market.bestAsk };
  if (row.drawdown >= policy.caps.drawdown_flatten_pause) {
    await client.cancelAll();
    for (const o of risk.planFlatten({ net: acct.netSize, mark: market.mark, book, policy })) await submit(client, st, Number.MAX_SAFE_INTEGER, o, row.orders);
    st.paused = true; st.paused_at = row.ts; st.quote_ref = null;
    row.decision = `drawdown ${row.drawdown} >= ${policy.caps.drawdown_flatten_pause}: flattened and paused`;
    return row;
  }
  const cap = policy.caps.daily_order_cap_per_cell;
  if (st.orders_today >= cap) {
    if (cell.strategy === "mm") { await client.cancelAll(); st.quote_ref = null; }
    row.decision = "daily order cap reached"; return row;
  }
  const weight = (state.allocation && state.allocation.weights && state.allocation.weights[cell.id]) || 1;
  const budget = risk.budgetFor(cell, acct, policy, weight);
  row.budget = { notional: +budget.notional.toFixed(4), hard_cap: +budget.hardCap.toFixed(4), weight };
  const strat = STRATEGIES[cell.strategy];
  const d = strat.decide({ cell, params: policy.strategy_params[cell.strategy], market: Object.assign({ history: state.history }, market), budget, account: acct });
  row.reason = d.reason;
  if (d.kind === "target") {
    const target = risk.clampTarget(d.target, market.mark, budget.hardCap);
    row.target = target === null ? null : +target.toFixed(4);
    const plan = risk.planTakerOrders({ net: acct.netSize, target, mark: market.mark, book, cell, policy });
    row.plan = plan.note;
    for (const o of plan.orders) await submit(client, st, cap, o, row.orders);
    row.decision = plan.orders.length ? "trade" : "hold";
    return row;
  }
  // market maker
  const ref = market.index > 0 ? market.index : market.mark;
  const moved = st.quote_ref ? Math.abs(ref - st.quote_ref) / st.quote_ref : Infinity;
  const invChanged = st.quote_net === null || Math.abs(acct.netSize - st.quote_net) >= policy.caps.min_order_size_xrp;
  const resting = await client.openOrders();
  const nResting = Array.isArray(resting.body && resting.body.orders) ? resting.body.orders.length : null;
  if (moved < (d.requote_move || 0.001) && !invChanged && nResting) { row.decision = "quotes fresh"; row.resting = nResting; return row; }
  await client.cancelAll();
  for (const q of d.quotes) {
    if (q.size < policy.caps.min_order_size_xrp) continue;
    await submit(client, st, cap, { side: q.side, size: +q.size.toFixed(4), price: q.price, leverage: q.reduces ? policy.caps.reduce_order_leverage : cell.leverage, tif: "gtc", leg: q.reduces ? "quote-reduce" : "quote" }, row.orders);
  }
  st.quote_ref = ref; st.quote_net = acct.netSize;
  row.decision = "requoted";
  return row;
}

async function tick(ctx) {
  const { policy } = ctx;
  ctx.now = ctx.clock ? ctx.clock() : new Date();
  const killed = fs.existsSync(policy.kill_file);
  let netId = null;
  try { netId = await xrplNetworkId(policy.xrpl_rpc, ctx.fetch); } catch (e) { netId = null; }
  if (netId !== policy.network_id_required) {
    const row = { ts: ctx.now.toISOString(), decision: "refused: network", network_id: netId, label: LABEL, sandbox: true };
    appendJournal(policy.journal, row);
    return [row];
  }
  let market;
  try { market = await marketSnapshot(ctx); } catch (e) {
    const row = { ts: ctx.now.toISOString(), decision: "degraded: market data", error: String(e.message || e).slice(0, 200), label: LABEL, sandbox: true };
    appendJournal(policy.journal, row);
    return [row];
  }
  const state = ctx.state;
  if (market.index > 0) { state.history.push(market.index); if (state.history.length > HISTORY_MAX) state.history.splice(0, state.history.length - HISTORY_MAX); }
  const rows = [];
  for (const cell of policy.cells) {
    if (!ctx.clients[cell.id]) continue;
    let row;
    try { row = await cellTick(ctx, cell, market, killed); } catch (e) {
      row = { ts: ctx.now.toISOString(), cell: cell.id, decision: "error", error: String(e.message || e).slice(0, 200), label: LABEL, sandbox: true };
    }
    appendJournal(policy.journal, row);
    rows.push(row);
    // the book changed if this cell traded; refresh best prices for the next cell
    if (row.orders && row.orders.length) { try { Object.assign(market, await marketSnapshot(ctx)); } catch (_) { /* keep */ } }
  }
  saveJson(ctx.stateFile, state);
  if (ctx.scoring !== false) maybeScore(ctx);
  return rows;
}

function maybeScore(ctx) {
  const { policy, state } = ctx;
  const today = risk.ctDay(ctx.now);
  if (!state.last_scored_day) { state.last_scored_day = today; saveJson(ctx.stateFile, state); return; }
  if (state.last_scored_day === today) return;
  const day = state.last_scored_day;
  try { scorer.writeScorecard(policy, day); } catch (e) { appendJournal(policy.journal, { ts: ctx.now.toISOString(), decision: "scorer error", error: String(e.message || e).slice(0, 200), sandbox: true }); }
  const week = scorer.isoWeek(ctx.now);
  if (state.last_bandit_week !== week) {
    try { state.allocation = scorer.banditReallocate(policy, ctx.now); state.last_bandit_week = week; } catch (e) { /* journalled by scorer */ }
  }
  state.last_scored_day = today;
  saveJson(ctx.stateFile, state);
}

async function warmHistory(state, fetchImpl) {
  if (state.history.length >= 30) return;
  try {
    const f = fetchImpl || globalThis.fetch;
    const k = await (await f("https://api.binance.us/api/v3/klines?symbol=XRPUSDT&interval=1m&limit=120", { signal: AbortSignal.timeout(10000) })).json();
    const closes = k.filter((_, i) => i % 2 === 1).map((r) => Number(r[4])).filter((x) => x > 0);
    state.history = closes.concat(state.history).slice(-HISTORY_MAX);
  } catch (_) { /* strategies warm up live instead */ }
}

function buildContext(env, deps) {
  const options = deps || {};
  const policy = options.policy || risk.loadPolicy(env.PERPS_POLICY || path.join(__dirname, "..", "..", "policy", "perps-sandbox.json"));
  if (env.PERPS_JOURNAL) policy.journal = env.PERPS_JOURNAL;
  if (env.PERPS_STATE_DIR) policy.state_dir = env.PERPS_STATE_DIR;
  if (env.PERPS_KILL_FILE) policy.kill_file = env.PERPS_KILL_FILE;
  if (env.PERPS_API) policy.api = env.PERPS_API;
  if (env.PERPS_ENGINE_STATUS) policy.engine_status = env.PERPS_ENGINE_STATUS;
  if (env.PERPS_XRPL_RPC) policy.xrpl_rpc = env.PERPS_XRPL_RPC;
  if (env.PERPS_SCORECARD_DIR) policy.scorecard_dir = env.PERPS_SCORECARD_DIR;
  if (env.PERPS_ENGINE_EVENTS) policy.engine_events = env.PERPS_ENGINE_EVENTS;
  risk.validatePolicy(policy);
  const stateFile = path.join(policy.state_dir, "supervisor-state.json");
  const state = loadJson(stateFile, { cells: {}, history: [] });
  state.cells = state.cells || {}; state.history = state.history || [];
  state.allocation = loadJson(path.join(policy.state_dir, "allocation.json"), state.allocation || null);
  const clients = {};
  if (options.clients) Object.assign(clients, options.clients);
  else if (env.PERPS_SECRETS_FILE) {
    const seeds = readCellSeeds(env.PERPS_SECRETS_FILE, policy.cells);
    for (const cell of policy.cells) if (seeds[cell.id]) clients[cell.id] = new PerpClient({ api: policy.api, identity: identityFromSeed(seeds[cell.id]) });
  }
  return { policy, state, stateFile, clients, publicClient: options.publicClient || new PerpClient({ api: policy.api }), fetch: options.fetch, clock: options.clock, scoring: options.scoring };
}

function health(ctx, env) {
  const rows = [];
  try { for (const l of fs.readFileSync(ctx.policy.journal, "utf8").trim().split("\n").slice(-12)) rows.push(JSON.parse(l)); } catch (_) { /* none */ }
  return { role: "perps-sandbox-supervisor", label: LABEL, dormant: env.FOUNDRY_PERPS_SUPERVISOR !== "yes", cells_with_keys: Object.keys(ctx.clients).length,
    killed: fs.existsSync(ctx.policy.kill_file), paused: Object.entries(ctx.state.cells).filter(([, s]) => s.paused).map(([k]) => k), last: rows.map((r) => ({ cell: r.cell, decision: r.decision, ts: r.ts })) };
}

async function main(argv, deps) {
  const args = argv || [];
  const options = deps || {};
  const env = options.env || {};
  const write = options.stdout || ((s) => process.stdout.write(s));
  const ctx = buildContext(env, options);
  const ri = args.indexOf("--resume");
  if (ri >= 0) {
    const id = args[ri + 1];
    if (ctx.state.cells[id]) { ctx.state.cells[id].paused = false; ctx.state.cells[id].peak = 0; saveJson(ctx.stateFile, ctx.state); }
    write(`${JSON.stringify({ resumed: id })}\n`);
    return 0;
  }
  if (env.FOUNDRY_PERPS_SUPERVISOR !== "yes") { write(`${JSON.stringify(health(ctx, env))}\n`); return 0; }
  const netId = await xrplNetworkId(ctx.policy.xrpl_rpc, ctx.fetch).catch(() => null);
  if (netId !== ctx.policy.network_id_required) { write(`${JSON.stringify({ error_code: "NETWORK", network_id: netId })}\n`); return 3; }
  if (!Object.keys(ctx.clients).length) { write(`${JSON.stringify({ error_code: "NO_CELL_KEYS" })}\n`); return 2; }
  if (!options.clients) await warmHistory(ctx.state, ctx.fetch);
  const summarize = (rows) => write(`${new Date().toISOString()} ${rows.map((r) => `${r.cell || "-"}:${r.decision}${r.orders && r.orders.length ? `(${r.orders.length} orders)` : ""}`).join(" ")}\n`);
  if (args.includes("--once") || options.once) { summarize(await tick(ctx)); return 0; }
  const interval = Math.max(MIN_INTERVAL_MS, Number(env.PERPS_INTERVAL_MS || ctx.policy.interval_ms));
  let stopped = false;
  if (options.stop) options.stop(() => { stopped = true; });
  while (!stopped) {
    try { summarize(await tick(ctx)); } catch (e) { write(`tick error: ${String(e.message || e).slice(0, 200)}\n`); }
    await new Promise((r) => setTimeout(r, interval));
  }
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2), { env: process.env }).then((code) => { if (code) process.exit(code); }).catch((e) => { process.stderr.write(`${String(e.message || e)}\n`); process.exit(1); });
}

module.exports = { tick, cellTick, main, buildContext, readCellSeeds, accountFrom, health, LABEL };
