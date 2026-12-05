#!/usr/bin/env node
"use strict";

/**
 * Cell-to-cell collateral TRANSFER for the PERPS PRACTICE SANDBOX (XRPL Testnet, stand-in margin engine,
 * house practice, not revenue). Moves native-XRP collateral from one cell's engine balance to another's.
 *
 *   node src/perps/transfer.js --from MM_10X --to MM_5X --xrp 5 --key <idempotency-key> [--apply]
 *
 * Without --apply it only prints the plan and the guard results.
 *
 * - It is a TRANSFER: never PnL, never a capital_injection. The journal gets one `transfer` event (no `cell`
 *   field, so tick/row consumers ignore it) and the scorecard lists it separately and nets the collateral
 *   change out of profit exactly like a deposit/withdrawal.
 * - Settlement is engine/escrow bookkeeping only. Every cell's collateral sits in the one sandbox escrow, so
 *   moving a claim between two cells moves nothing on-ledger. No signing, no seeds, no W0, no RPC submit.
 * - Lifetime peak (the drawdown baseline): the source's peak is shifted down and the destination's up by the
 *   transferred collateral's equity value (xrp x mark x haircut). The supervisor applies it in the very tick
 *   that first sees the new collateral balance (see applyTransferPeak), so drawdown never sees a phantom
 *   loss or gain, and never double-counts.
 * - Guards: PERP-PAUSE absent; neither cell paused; amount positive, <= 10, <= 6 decimals; source stays >= the
 *   25 XRP donor floor; destination stays <= the per-cell cap (50); idempotency key; all-or-nothing.
 *   The engine enforces the same limits again, under its own lock.
 * - No blind retries: an error is reported once; an ambiguous failure triggers one lookup by key, nothing more.
 */

const fs = require("node:fs");
const path = require("node:path");
const risk = require("./risk");

const LABEL = "sandbox: stand-in margin engine; house practice, not revenue";
const DONOR_FLOOR_XRP = 25;
const PENDING_FILE = "transfers-pending.json";
const PENDING_MAX_AGE_MS = 14 * 24 * 3600 * 1000;
const DEFAULT_WALLETS = "/workspace/perp-sandbox/state/cell-wallets.public.json";
const KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const EPS = 1e-6;

function loadJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { return fallback; } }
function saveJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  fs.renameSync(tmp, file);
}
function num(x) { const n = Number(x); return Number.isFinite(n) ? n : 0; }
const r6 = (x) => Math.round(x * 1e6) / 1e6;

/** "5", "5.0", "0.25" -> {str, n}; refuses signs, exponents, junk, zero and more than 6 decimals. */
function parseAmount(raw) {
  const s = String(raw === undefined || raw === null ? "" : raw).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) return null;
  const n = Number(s);
  if (!(n > 0)) return null;
  return { str: s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s, n };
}

/** Equity value of moving `xrp` of collateral at `mark` (engine valuation: xrp x mark x haircut). */
function collateralValue(xrp, mark, haircut) { return r6(xrp * mark * haircut); }

/**
 * Pure guard check. `src` / `dst` = { id, xrp, paused }. Returns { ok, reasons }.
 * killed = PERP-PAUSE present. cap = per-cell collateral cap. All guards are evaluated; none short-circuit.
 */
function checkGuards({ from, to, amount, key, killed, src, dst, floor, cap, maxXrp }) {
  const reasons = [];
  if (killed) reasons.push("PERP-PAUSE is present");
  if (!from || !to) reasons.push("from and to cells are required");
  if (from && to && from === to) reasons.push("source and destination are the same cell");
  if (!KEY_RE.test(String(key || ""))) reasons.push("idempotency key required (8-128 chars of A-Za-z0-9._:-)");
  if (!amount) reasons.push("amount must be a positive decimal with at most 6 decimals");
  if (amount && maxXrp && amount.n > maxXrp) reasons.push(`amount above the ${maxXrp} XRP per-transfer cap`);
  if (src && src.paused) reasons.push(`${src.id} is paused`);
  if (dst && dst.paused) reasons.push(`${dst.id} is paused`);
  if (amount && src && src.xrp - amount.n < (floor === undefined ? DONOR_FLOOR_XRP : floor) - EPS) reasons.push(`${src.id} would drop below the ${floor === undefined ? DONOR_FLOOR_XRP : floor} XRP donor floor (${r6(src.xrp)} - ${amount.n})`);
  if (amount && dst && cap !== undefined && dst.xrp + amount.n > cap + EPS) reasons.push(`${dst.id} would exceed the ${cap} XRP per-cell cap (${r6(dst.xrp)} + ${amount.n})`);
  return { ok: reasons.length === 0, reasons };
}

function pendingPath(policy) { return path.join(policy.state_dir, PENDING_FILE); }

/** Supervisor-side: shift a cell's lifetime peak when its collateral first reaches the post-transfer balance. */
function applyTransferPeak(ctx, cellId, acct, mark, st, row) {
  const policy = ctx.policy; const state = ctx.state;
  const file = pendingPath(policy);
  if (!fs.existsSync(file)) return;
  const pend = loadJson(file, { entries: [] });
  const haircut = num(policy.caps && policy.caps.collateral_haircut) || 0.9;
  state.transfers_applied = state.transfers_applied || {};
  for (const e of pend.entries || []) {
    for (const side of ["from", "to"]) {
      const s = e[side];
      if (!s || s.cell !== cellId) continue;
      const tag = `${e.key}:${side}`;
      if (state.transfers_applied[tag]) continue;
      if (Math.abs(acct.xrp - num(s.xrp_after)) > EPS || Math.abs(acct.xrp - num(s.xrp_before)) <= EPS) continue;
      const value = collateralValue(num(e.xrp), mark, haircut) * (side === "from" ? -1 : 1);
      const before = st.peak;
      if (st.peak > 0) st.peak = Math.max(0, r6(st.peak + value));
      state.transfers_applied[tag] = { at: ctx.now.toISOString(), peak_before: before, peak_after: st.peak, equity_value: value, mark };
      const keys = Object.keys(state.transfers_applied);
      if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete state.transfers_applied[k];
      (row.transfer_peak_shift = row.transfer_peak_shift || []).push({ key: e.key, side, peak_before: before, peak_after: st.peak, equity_value: value });
    }
  }
}

function engineBase(policy, env) {
  const e = env || {};
  if (e.PERPS_ENGINE_BASE) return String(e.PERPS_ENGINE_BASE).replace(/\/$/, "");
  return new URL(policy.engine_status).origin;
}

async function jget(f, url) { const r = await f(url, { signal: AbortSignal.timeout(10000) }); return { status: r.status, body: await r.json() }; }
async function jpost(f, url, body) {
  const r = await f(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

function cellAddress(policy, id, env, wallets) {
  const file = (env && env.PERPS_CELL_WALLETS) || policy.cell_wallets_file || DEFAULT_WALLETS;
  const w = wallets || loadJson(file, null);
  return w && w.cells && w.cells[id] ? w.cells[id] : null;
}

function appendJournal(file, row) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, `${JSON.stringify(row)}\n`); }

function journalHasTransfer(policy, key) {
  const ledger = path.join(policy.state_dir, "transfers.jsonl");
  try { return fs.readFileSync(ledger, "utf8").split("\n").some((l) => l && JSON.parse(l).key === key); } catch (_) { return false; }
}

/**
 * Run (or plan) one transfer. deps: { env, fetch, now, wallets }. Returns a report object; never throws on a
 * refused guard (report.ok=false). Never retries.
 */
async function transfer(args, deps) {
  const d = deps || {};
  const env = d.env || {};
  const f = d.fetch || globalThis.fetch;
  const now = d.now ? d.now() : new Date();
  const policy = d.policy || risk.loadPolicy(env.PERPS_POLICY || path.join(__dirname, "..", "..", "policy", "perps-sandbox.json"));
  if (env.PERPS_JOURNAL) policy.journal = env.PERPS_JOURNAL;
  if (env.PERPS_STATE_DIR) policy.state_dir = env.PERPS_STATE_DIR;
  if (env.PERPS_KILL_FILE) policy.kill_file = env.PERPS_KILL_FILE;
  if (env.PERPS_ENGINE_STATUS) policy.engine_status = env.PERPS_ENGINE_STATUS;
  const report = { label: LABEL, mode: args.apply ? "apply" : "plan", from: args.from, to: args.to, key: args.key, settlement: "engine/escrow bookkeeping only; no on-ledger transaction, no signing" };
  const ids = policy.cells.map((c) => c.id);
  if (!ids.includes(args.from) || !ids.includes(args.to)) { report.ok = false; report.reasons = ["unknown cell id"]; return report; }
  const amount = parseAmount(args.xrp);
  const base = engineBase(policy, env);
  const state = loadJson(path.join(policy.state_dir, "supervisor-state.json"), { cells: {} });
  const addrFrom = cellAddress(policy, args.from, env, d.wallets); const addrTo = cellAddress(policy, args.to, env, d.wallets);
  if (!addrFrom || !addrTo) { report.ok = false; report.reasons = ["cell address not found"]; return report; }
  const [bs, bd, price] = await Promise.all([jget(f, `${base}/v1/perp/balance?user_id=${addrFrom}`), jget(f, `${base}/v1/perp/balance?user_id=${addrTo}`), jget(f, policy.engine_status)]);
  if (!(bs.body && bs.body.data) || !(bd.body && bd.body.data)) { report.ok = false; report.reasons = ["engine balance unavailable"]; return report; }
  const A = bs.body.data; const B = bd.body.data;
  const cap = num(policy.caps && policy.caps.max_deposit_xrp_per_cell) || 50;
  const src = { id: args.from, xrp: num(A.xrp_balance), paused: !!(state.cells[args.from] && state.cells[args.from].paused) };
  const dst = { id: args.to, xrp: num(B.xrp_balance), paused: !!(state.cells[args.to] && state.cells[args.to].paused) };
  const killed = fs.existsSync(policy.kill_file);
  const guards = checkGuards({ from: args.from, to: args.to, amount, key: args.key, killed, src, dst, floor: DONOR_FLOOR_XRP, cap, maxXrp: 10 });
  const mark = num(price.body && price.body.mark_price);
  const haircut = num(policy.caps && policy.caps.collateral_haircut) || 0.9;
  report.before = { from: { cell: args.from, xrp: src.xrp, equity: num(A.equity), peak: (state.cells[args.from] || {}).peak }, to: { cell: args.to, xrp: dst.xrp, equity: num(B.equity), peak: (state.cells[args.to] || {}).peak } };
  report.guards = guards; report.amount_xrp = amount ? amount.n : null;
  if (amount && mark > 0) report.equity_value = collateralValue(amount.n, mark, haircut);
  if (!guards.ok) { report.ok = false; report.reasons = guards.reasons; return report; }
  if (!args.apply) { report.ok = true; report.applied = false; return report; }

  // Intent first (so the supervisor can shift the peak the moment it sees the new balance), then the engine call.
  const pFile = pendingPath(policy);
  const pend = loadJson(pFile, { entries: [] });
  pend.entries = (pend.entries || []).filter((e) => now.getTime() - Date.parse(e.created_at) < PENDING_MAX_AGE_MS);
  let entry = pend.entries.find((e) => e.key === args.key);
  if (!entry) {
    entry = { key: args.key, xrp: amount.n, created_at: now.toISOString(),
      from: { cell: args.from, address: addrFrom, xrp_before: src.xrp, xrp_after: r6(src.xrp - amount.n) },
      to: { cell: args.to, address: addrTo, xrp_before: dst.xrp, xrp_after: r6(dst.xrp + amount.n) } };
    pend.entries.push(entry); saveJson(pFile, pend);
  }
  const dropIntent = () => { const p2 = loadJson(pFile, { entries: [] }); p2.entries = (p2.entries || []).filter((e) => e.key !== args.key); saveJson(pFile, p2); };
  let res;
  try {
    res = await jpost(f, `${base}/v1/mock/transfer`, { idempotency_key: args.key, from_user: addrFrom, to_user: addrTo, xrp_amount: amount.str, donor_floor: DONOR_FLOOR_XRP, dest_cap: cap, label: args.label || `cell transfer ${args.from} -> ${args.to} (not PnL, not capital_injection)` });
  } catch (e) {
    // ambiguous: do ONE lookup by key, never resubmit
    let found = null;
    try { found = (await jget(f, `${base}/v1/mock/transfer?key=${encodeURIComponent(args.key)}`)).body; } catch (_) { /* unknown */ }
    if (found && found.found) res = { status: 200, body: { status: "success", replay: true, applied: false, transfer: found.transfer } };
    else { report.ok = false; report.reasons = [`engine call failed (${String(e.message || e).slice(0, 120)}); outcome unknown, lookup ${found ? "found nothing" : "failed"}; NOT retried. Intent kept so a later look can reconcile.`]; return report; }
  }
  if (!(res.status === 200 && res.body && res.body.status === "success")) { dropIntent(); report.ok = false; report.reasons = [`engine refused: ${String((res.body && res.body.message) || res.status).slice(0, 200)}`]; return report; }
  const t = res.body.transfer;
  report.ok = true; report.applied = !!res.body.applied; report.replay = !!res.body.replay; report.engine = t;
  // journal + ledger, once per key
  if (!journalHasTransfer(policy, args.key)) {
    const row = { ts: now.toISOString(), event: "transfer", key: args.key, from_cell: args.from, to_cell: args.to, from_address: addrFrom, to_address: addrTo, xrp: num(t.xrp), mark: num(t.mark), collateral_value: num(t.collateral_value),
      before: t.before, after: t.after,
      decision: "cell-to-cell collateral transfer (not profit, not loss, not capital_injection, not revenue)",
      note: args.note || "owner-approved cell transfer; scorecard nets collateral changes out of profit; peak baseline shifted by the supervisor",
      settlement: "engine/escrow bookkeeping only; no on-ledger transaction", label: LABEL, sandbox: true };
    appendJournal(policy.journal, row);
    fs.mkdirSync(policy.state_dir, { recursive: true });
    fs.appendFileSync(path.join(policy.state_dir, "transfers.jsonl"), `${JSON.stringify({ key: args.key, ts: row.ts, from_cell: args.from, to_cell: args.to, xrp: row.xrp })}\n`);
    report.journalled = true;
  } else report.journalled = false;
  return report;
}

function argOf(argv, name, dflt) { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt; }

async function main(argv, deps) {
  const a = argv || [];
  const args = { from: argOf(a, "--from"), to: argOf(a, "--to"), xrp: argOf(a, "--xrp"), key: argOf(a, "--key"), label: argOf(a, "--label"), note: argOf(a, "--note"), apply: a.includes("--apply") };
  const out = (deps && deps.stdout) || ((s) => process.stdout.write(s));
  const report = await transfer(args, Object.assign({ env: process.env }, deps || {}));
  out(`${JSON.stringify(report, null, 1)}\n`);
  return report.ok ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((c) => { if (c) process.exit(c); }).catch((e) => { process.stderr.write(`${String(e.message || e)}\n`); process.exit(1); });
}

module.exports = { transfer, main, checkGuards, parseAmount, collateralValue, applyTransferPeak, pendingPath, DONOR_FLOOR_XRP, PENDING_FILE, LABEL };
