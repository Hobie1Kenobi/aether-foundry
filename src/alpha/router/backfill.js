"use strict";

/**
 * Direct-book flow backfill (READ-ONLY).
 *  1) USD IOU/IOU books: replay the recorder's raw L3 history (every consumption event with the prior ledger's books,
 *     so fair and the executable bridge are exact for each fill).
 *  2) EUR.GH IOU/IOU books (not in the recorder): account_tx over the last N days for the owners currently resting on
 *     those books, throttled over the simulate desk's guarded HTTPS Rpc. Historic books are unknown there, so edge is
 *     against TODAY's XRP-bridged parity (flagged approx).
 * Writes alpha-data/bridge/router/directflow-backfill.json (+ -rows.jsonl). Usage: node src/alpha/router/backfill.js [--days 3]
 */

const fs = require("node:fs");
const path = require("node:path");
const C = require("../config");
const { loadLedgers } = require("../replay");
const D = require("./directflow");
const S = require("../simulate");

const RIPPLE_EPOCH = 946684800;
const EUR_PAIRS = C.BRIDGE_PAIRS.filter((p) => p.base !== "XRP" && (p.base === "EUR_GH" || p.quote === "EUR_GH"));
const keyOf = (amt) => { if (typeof amt === "string") return "XRP"; for (const [k, a] of Object.entries(C.ASSETS)) if (a.currency === amt.currency && a.issuer === amt.issuer) return k; return null; };
const val = (amt) => (typeof amt === "string" ? Number(amt) / 1e6 : Number(amt.value));

/** Offer consumptions of `owner` inside one account_tx entry (another account's tx took the owner's offer). */
function consumptions(entry, owner, pairs) {
  const tx = entry.tx || entry.tx_json || entry; const meta = entry.meta || entry.metaData;
  if (!tx || !meta || typeof meta !== "object" || meta.TransactionResult !== "tesSUCCESS" || tx.Account === owner) return [];
  const out = [];
  for (const n of meta.AffectedNodes || []) {
    const x = n.ModifiedNode || n.DeletedNode; if (!x || x.LedgerEntryType !== "Offer") continue;
    const ff = x.FinalFields || {}; const pf = x.PreviousFields || {};
    if (ff.Account !== owner || !pf.TakerGets || !pf.TakerPays) continue;
    const gK = keyOf(ff.TakerGets); const pK = keyOf(ff.TakerPays); if (!gK || !pK) continue;
    const p = pairs.find((q) => (q.base === gK && q.quote === pK) || (q.base === pK && q.quote === gK)); if (!p) continue;
    const dg = val(pf.TakerGets) - val(ff.TakerGets); const dp = val(pf.TakerPays) - val(ff.TakerPays);
    if (!(dg > 0) || !(dp > 0)) continue;
    const sideA = gK === p.base; // owner gives base -> sold base
    out.push({ pair: p.id, side: sideA ? "a" : "b", owner, taker: tx.Account, tt: tx.TransactionType, L: entry.ledger_index || tx.ledger_index, ts: new Date(((tx.date || 0) + RIPPLE_EPOCH) * 1000).toISOString(),
      px: sideA ? dp / dg : dg / dp, d: sideA ? dg : dp, hash: tx.hash, recv: sideA ? p.quote : p.base });
  }
  return out;
}

async function eurBackfill(rpc, days, log) {
  const ASSET = (k) => ({ currency: C.ASSETS[k].currency, issuer: C.ASSETS[k].issuer });
  const owners = new Set();
  for (const p of EUR_PAIRS) for (const [g, q] of [[p.base, p.quote], [p.quote, p.base]]) {
    const r = await rpc.call("book_offers", { taker_gets: ASSET(g), taker_pays: ASSET(q), limit: 50 });
    for (const o of r.offers || []) owners.add(o.Account);
  }
  const info = await rpc.call("server_info", {}); const cur = info.info && info.info.validated_ledger && info.info.validated_ledger.seq;
  const minL = cur ? cur - Math.round((days * 86400) / 3.9) : -1;
  const px = {}; for (const k of ["RLUSD", "USD_BS", "USD_GH", "EUR_GH"]) px[k] = await S.xrpPrice(rpc, k); // IOU per XRP now
  const rows = []; const perOwner = {};
  for (const owner of [...owners].slice(0, 15)) {
    let marker; let pages = 0; let n = 0; let truncated = false;
    do {
      const r = await rpc.call("account_tx", Object.assign({ account: owner, ledger_index_min: minL, ledger_index_max: -1, limit: 200, forward: false }, marker ? { marker } : {}));
      for (const e of r.transactions || []) { n += 1; rows.push(...consumptions(e, owner, EUR_PAIRS)); }
      marker = r.marker; pages += 1;
      if (marker && pages >= 6) { truncated = true; break; }
    } while (marker);
    perOwner[owner] = { txs_scanned: n, pages, truncated };
    log(`eur backfill ${owner}: ${n} txs, ${pages} pages${truncated ? " (truncated)" : ""}`);
  }
  for (const r of rows) {
    const p = EUR_PAIRS.find((q) => q.id === r.pair);
    const fair = px[p.quote] && px[p.base] ? px[p.quote] / px[p.base] : null; // quote per base now (both IOU per XRP)
    r.fair_now = fair; r.owner_edge_bps_vs_today = fair ? (r.side === "a" ? r.px / fair - 1 : fair / r.px - 1) * 1e4 : null;
    r.notional_xrp = px[p.base] ? r.d / px[p.base] : null;
  }
  const byPair = {}; const byOwner = {};
  for (const r of rows) {
    const a = (byPair[r.pair] = byPair[r.pair] || { fills: 0, payments: 0, offercreates: 0, notional_xrp: 0, edges: [], first: r.ts, last: r.ts });
    a.fills += 1; if (r.tt === "Payment") a.payments += 1; else if (r.tt === "OfferCreate") a.offercreates += 1; a.notional_xrp += r.notional_xrp || 0; a.edges.push(r.owner_edge_bps_vs_today);
    if (r.ts < a.first) a.first = r.ts; if (r.ts > a.last) a.last = r.ts;
    const w = (byOwner[r.owner] = byOwner[r.owner] || { fills: 0, notional_xrp: 0, earn_xrp_vs_today: 0 }); w.fills += 1; w.notional_xrp += r.notional_xrp || 0; w.earn_xrp_vs_today += r.owner_edge_bps_vs_today !== null && r.notional_xrp ? (r.owner_edge_bps_vs_today / 1e4) * r.notional_xrp : 0;
  }
  const med = (v) => { const s = v.filter((x) => x !== null && Number.isFinite(x)).sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };
  return { label: "EUR.GH books from account_tx of current resting owners; edge vs TODAY's bridged parity (approx)", days, owners_scanned: perOwner, current_owners: owners.size,
    pairs: Object.fromEntries(Object.entries(byPair).map(([k, a]) => [k, { fills: a.fills, fills_per_day: +(a.fills / days).toFixed(2), payments: a.payments, offercreates: a.offercreates, notional_xrp_per_day: +(a.notional_xrp / days).toFixed(2), median_edge_bps_vs_today: med(a.edges) && +med(a.edges).toFixed(1), first: a.first, last: a.last }])),
    owners: Object.entries(byOwner).map(([o, w]) => ({ owner: o, fills: w.fills, notional_xrp_per_day: +(w.notional_xrp / days).toFixed(2), earn_xrp_per_day_vs_today: +(w.earn_xrp_vs_today / days).toFixed(3) })).sort((a, b) => b.notional_xrp_per_day - a.notional_xrp_per_day),
    rows };
}

async function main() {
  const days = Number((process.argv.indexOf("--days") > 0 && process.argv[process.argv.indexOf("--days") + 1]) || 3);
  const dir = path.join(C.DATA_DIR, "bridge", "router"); fs.mkdirSync(dir, { recursive: true });
  const log = (s) => process.stdout.write(`${new Date().toISOString()} ${s}\n`);
  const tr = { RLUSD: 1, USD_BS: 1.0015, USD_GH: 1.002, EUR_GH: 1.002 };
  const loaded = loadLedgers({ sinceMs: Date.now() - days * 86400e3 });
  const L = loaded.ledgers; const rows = []; let gaps = 0; const smp = {};
  for (let i = 1; i < L.length; i += 1) { if (L[i].L !== L[i - 1].L + 1) { gaps += 1; continue; } rows.push(...D.flowRows(L[i], L[i - 1], C.PAIRS, tr)); }
  for (let i = 0; i < L.length; i += 15) D.fairSample(L[i], C.PAIRS, smp);
  const hours = L.length ? (L[L.length - 1].rx - L[0].rx) / 3.6e6 : 0;
  const agg = D.aggregate(rows, hours, { vol: D.parityVolHourly(smp) });
  agg.window = { source: "recorder raw L3 (USD IOU books)", first: L[0] && new Date(L[0].rx).toISOString(), last: L.length ? new Date(L[L.length - 1].rx).toISOString() : null, ledgers: L.length, gaps };
  log(`usd replay: ${L.length} ledgers, ${hours.toFixed(1)}h, ${rows.length} consumption rows`);
  let eur = null;
  if (process.env.BACKFILL_EUR !== "off") {
    const rpc = new S.Rpc({ gapMs: Math.max(400, Number(process.env.ROUTER_GAP_MS || 500)) });
    try { eur = await eurBackfill(rpc, days, log); log(`eur: ${eur.rows.length} fills; rpc calls ${rpc.calls}`); } catch (e) { eur = { error: e.message }; log(`eur backfill failed: ${e.message}`); }
  }
  const outRows = rows.concat((eur && eur.rows) || []);
  fs.writeFileSync(path.join(dir, "directflow-backfill-rows.jsonl"), outRows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  if (eur) delete eur.rows;
  fs.writeFileSync(path.join(dir, "directflow-backfill.json"), JSON.stringify(Object.assign({ ts: new Date().toISOString(), label: "READ-ONLY backfill; research, not revenue" }, agg, { eur }), null, 1));
  log("wrote directflow-backfill.json");
}

if (require.main === module) main().catch((e) => { process.stderr.write(`backfill fatal ${e.stack}\n`); process.exit(1); });
module.exports = { consumptions, eurBackfill, EUR_PAIRS };
