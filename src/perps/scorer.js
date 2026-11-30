"use strict";

/**
 * Nightly scorer + weekly bandit for the PERPS PRACTICE SANDBOX (stand-in margin engine, house practice, not revenue).
 *
 * Per cell and CT day: return, annualized Sharpe of hourly equity returns, max drawdown, liquidations
 * (stand-in engine event journal), funding PnL (positive = received), fees, orders, fills.
 * Weekly: Thompson-sampling bandit over cells (Beta(wins+a, losses+b) on daily return sign) maps to risk
 * weights in [min_weight, max_weight]; the supervisor multiplies each cell's notional budget by its weight.
 * Leverage is never changed by the bandit, and XRP is not moved between wallets.
 */

const fs = require("node:fs");
const path = require("node:path");

function readJsonl(file) {
  try { return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean); } catch (_) { return []; }
}

function ctDayOf(ts) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
}

function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return `${d.getUTCFullYear()}-W${String(Math.ceil(((d - yearStart) / 86400000 + 1) / 7)).padStart(2, "0")}`;
}

function maxDrawdown(series) {
  let peak = -Infinity; let mdd = 0;
  for (const v of series) { if (v > peak) peak = v; if (peak > 0) mdd = Math.max(mdd, 1 - v / peak); }
  return mdd;
}

function sharpe(hourly) {
  const r = [];
  for (let i = 1; i < hourly.length; i += 1) if (hourly[i - 1] > 0) r.push(hourly[i] / hourly[i - 1] - 1);
  if (r.length < 2) return null;
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
  return sd > 0 ? (m / sd) * Math.sqrt(24 * 365) : null;
}

/** Score one CT day from journal rows (+ engine events for liquidations). Pure given its inputs. */
function scoreDay(policy, day, journalRows, engineEvents) {
  const cells = {};
  for (const cell of policy.cells) cells[cell.id] = { cell: cell.id, strategy: cell.strategy, leverage: cell.leverage, address: null, eq: [], hourly: new Map(), first: null, last: null, orders: 0, fills: 0, dep: 0 };
  for (const row of journalRows) {
    if (!row.cell || !cells[row.cell] || !row.account || ctDayOf(row.ts) !== day) continue;
    const c = cells[row.cell];
    c.address = row.address || c.address;
    // deposit-adjusted equity: a collateral increase (capital injection) is valued at mark x haircut and
    // removed, so neither the daily return nor the bandit ever treats a deposit as performance
    if (c.last && c.last.account && (row.account.xrp || 0) !== (c.last.account.xrp || 0)) {
      const mk = Number((row.market && (row.market.mark || row.market.index)) || 0);
      c.dep += ((row.account.xrp || 0) - (c.last.account.xrp || 0)) * mk * Number((policy.caps && policy.caps.collateral_haircut) || 0.9);
    }
    c.eq.push(row.account.equity - c.dep);
    c.hourly.set(row.ts.slice(0, 13), row.account.equity - c.dep);
    if (!c.first) c.first = row; c.last = row;
    for (const o of row.orders || []) { if (o.status !== "skipped") c.orders += 1; c.fills += (o.trades || []).length; }
  }
  const byAddr = {};
  for (const c of Object.values(cells)) if (c.address) byAddr[c.address] = c;
  const liq = {};
  for (const ev of engineEvents) if (ev.event === "liquidation" && byAddr[ev.user_id] && ctDayOf(ev.ts * 1000) === day) liq[ev.user_id] = (liq[ev.user_id] || 0) + 1;
  const out = [];
  for (const c of Object.values(cells)) {
    if (!c.first) { out.push({ cell: c.cell, strategy: c.strategy, leverage: c.leverage, samples: 0 }); continue; }
    const a0 = c.first.account; const a1 = c.last.account;
    out.push({
      cell: c.cell, strategy: c.strategy, leverage: c.leverage, samples: c.eq.length,
      equity_start: +a0.equity.toFixed(6), equity_end: +a1.equity.toFixed(6),
      return: a0.equity > 0 ? +((a1.equity - c.dep) / a0.equity - 1).toFixed(6) : null,
      deposit_equity_value: +c.dep.toFixed(6),
      sharpe_annualized_hourly: (() => { const s = sharpe([...c.hourly.values()]); return s === null ? null : +s.toFixed(3); })(),
      max_drawdown: +maxDrawdown(c.eq).toFixed(6),
      liquidations: liq[c.address] || 0,
      funding_pnl: +(-(a1.funding_paid - a0.funding_paid)).toFixed(6),
      fees: +(a1.fees - a0.fees).toFixed(6),
      orders: c.orders, fills: c.fills,
      paused: c.last.decision === "paused" || /flattened and paused/.test(String(c.last.decision || "")),
    });
  }
  return { day, generated_at: new Date().toISOString(), label: "PERPS PRACTICE SANDBOX — stand-in margin engine (no SGX), XRPL Testnet, house practice; not revenue", cells: out };
}

function toMarkdown(card) {
  const lines = [`# Perps practice scorecard — ${card.day} (CT)`, "", `> ${card.label}`, "",
    "| cell | strategy | lev | return | Sharpe (ann., hourly) | max DD | liquidations | funding PnL | fees | orders | fills |",
    "|---|---|---|---|---|---|---|---|---|---|---|"];
  for (const c of card.cells) {
    if (!c.samples) { lines.push(`| ${c.cell} | ${c.strategy} | ${c.leverage}x | — | — | — | — | — | — | — | — |`); continue; }
    const pct = (x) => (x === null ? "—" : `${(x * 100).toFixed(2)}%`);
    lines.push(`| ${c.cell}${c.paused ? " (paused)" : ""} | ${c.strategy} | ${c.leverage}x | ${pct(c.return)} | ${c.sharpe_annualized_hourly ?? "—"} | ${pct(c.max_drawdown)} | ${c.liquidations} | ${c.funding_pnl.toFixed(4)} | ${c.fees.toFixed(4)} | ${c.orders} | ${c.fills} |`);
  }
  return `${lines.join("\n")}\n`;
}

function writeScorecard(policy, day) {
  const card = scoreDay(policy, day, readJsonl(policy.journal), readJsonl(policy.engine_events));
  fs.mkdirSync(policy.scorecard_dir, { recursive: true });
  fs.writeFileSync(path.join(policy.scorecard_dir, `${day}.json`), JSON.stringify(card, null, 1));
  fs.writeFileSync(path.join(policy.scorecard_dir, `${day}.md`), toMarkdown(card));
  fs.writeFileSync(path.join(policy.scorecard_dir, "latest.md"), toMarkdown(card));
  return card;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function gamma(k, rnd) { // Marsaglia–Tsang, k >= 1 (boost for k < 1)
  if (k < 1) return gamma(k + 1, rnd) * rnd() ** (1 / k);
  const d = k - 1 / 3; const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x; let v;
    do { const u1 = rnd() || 1e-12; const u2 = rnd(); x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2); v = 1 + c * x; } while (v <= 0);
    v = v ** 3; const u = rnd();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

function betaSample(a, b, rnd) { const x = gamma(a, rnd); const y = gamma(b, rnd); return x / (x + y); }

/** Weekly reallocation from the last 7 daily scorecards. Deterministic per ISO week. */
function banditWeights(policy, cards, week) {
  const bp = policy.bandit || { min_weight: 0.2, max_weight: 1, prior_alpha: 1, prior_beta: 1 };
  const seed = [...week].reduce((h, ch) => Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0, 2166136261);
  const rnd = mulberry32(seed);
  const stats = {}; const theta = {};
  for (const cell of policy.cells) {
    let wins = 0; let losses = 0;
    for (const card of cards) { const c = card.cells.find((x) => x.cell === cell.id); if (!c || c.return === null || c.return === undefined) continue; if (c.return > 0 && !c.liquidations) wins += 1; else losses += 1; }
    stats[cell.id] = { wins, losses };
    theta[cell.id] = betaSample(bp.prior_alpha + wins, bp.prior_beta + losses, rnd);
  }
  const top = Math.max(...Object.values(theta));
  const weights = {};
  for (const [id, t] of Object.entries(theta)) weights[id] = +(bp.min_weight + (bp.max_weight - bp.min_weight) * (top > 0 ? t / top : 1)).toFixed(4);
  return { week, method: "thompson-beta(daily return > 0 and no liquidation)", stats, theta, weights };
}

function banditReallocate(policy, now) {
  const files = fs.existsSync(policy.scorecard_dir) ? fs.readdirSync(policy.scorecard_dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().slice(-7) : [];
  const cards = files.map((f) => JSON.parse(fs.readFileSync(path.join(policy.scorecard_dir, f), "utf8")));
  const alloc = banditWeights(policy, cards, isoWeek(now || new Date()));
  alloc.generated_at = new Date().toISOString();
  alloc.days_used = files.map((f) => f.slice(0, 10));
  fs.mkdirSync(policy.state_dir, { recursive: true });
  fs.writeFileSync(path.join(policy.state_dir, "allocation.json"), JSON.stringify(alloc, null, 1));
  return alloc;
}

if (require.main === module) {
  const { loadPolicy } = require("./risk");
  const policy = loadPolicy(process.env.PERPS_POLICY || path.join(__dirname, "..", "..", "policy", "perps-sandbox.json"));
  const i = process.argv.indexOf("--day");
  const day = i >= 0 ? process.argv[i + 1] : ctDayOf(Date.now());
  const card = writeScorecard(policy, day);
  process.stdout.write(toMarkdown(card));
  if (process.argv.includes("--bandit")) process.stdout.write(`${JSON.stringify(banditReallocate(policy, new Date()).weights)}\n`);
}

module.exports = { scoreDay, toMarkdown, writeScorecard, banditWeights, banditReallocate, isoWeek, maxDrawdown, sharpe, ctDayOf, readJsonl };
