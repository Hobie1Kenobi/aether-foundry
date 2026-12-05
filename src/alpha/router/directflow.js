"use strict";

/**
 * Stale direct-book flow: every Payment / OfferCreate that consumed resting offers on the IOU/IOU books
 * (RLUSD, USD.BS, USD.GH, EUR.GH), priced against the XRP-bridged fair rate and the executable bridge for the same size.
 * Answers: who are the resting offers, how far from fair are they filled, what do they earn per day, how often a
 * naive taker (one the bridge would have served better) hits them, and would being that offer (1 bp inside) pay at our
 * sizes net of TransferRate, exit cost back through XRP, and inventory (parity) risk. Pure; no network.
 */

const { swap } = require("../liquidity");
const { xrpPer, findPair } = require("./routes");

const IOU_SET = new Set(["RLUSD", "USD_BS", "USD_GH", "EUR_GH"]);
const sigf = (x, n) => (x === null || x === undefined || !Number.isFinite(x) ? null : Number(x.toPrecision(n || 6)));
const median = (a) => { const v = a.filter((x) => x !== null && Number.isFinite(x)).sort((x, y) => x - y); if (!v.length) return null; const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };

function halfSpreadBps(led, pairs, asset) {
  if (asset === "XRP") return 0;
  const p = findPair(pairs, "XRP", asset); const b = p && led.bk && led.bk[p.id];
  if (!b || !b.b.length || !b.a.length) return null;
  return ((b.a[0][0] - b.b[0][0]) / ((b.a[0][0] + b.b[0][0]) / 2)) * 1e4 / 2;
}

/** Bridge (Q->XRP->base or base->XRP->Q, CLOB+AMM each hop, TransferRate on sent IOUs) for the same trade. */
function bridgeOut(led, pairs, tr, from, to, amt) {
  const p1 = findPair(pairs, from, "XRP"); const p2 = findPair(pairs, "XRP", to);
  if (!p1 || !p2) return null;
  const s1 = swap(led, p1, from, amt, { transferRate: tr }); if (!(s1.out > 0) || s1.unfilled > amt * 1e-6) return null;
  const s2 = swap(led, p2, "XRP", s1.out, { transferRate: tr }); if (!(s2.out > 0) || s2.unfilled > s1.out * 1e-6) return null;
  return s2.out;
}

/**
 * Rows for one ledger. `prev` = previous ledger state (what the taker saw). Side 'a' consumed: the owner SOLD base at px
 * (received quote); side 'b': the owner BOUGHT base at px (received base).
 */
function flowRows(led, prev, pairs, tr) {
  const out = [];
  const ref = prev || led;
  for (const t of led.txs || []) {
    if (t.r && t.r !== "tesSUCCESS") continue;
    for (const e of t.ev || []) {
      const [pid, side, op, owner, seq, px, , d] = e;
      if (op !== "part" && op !== "fill") continue;
      if (!(d > 0) || !(px > 0)) continue;
      const p = pairs.find((x) => x.id === pid);
      if (!p || !IOU_SET.has(p.base) || !IOU_SET.has(p.quote)) continue;
      const xb = xrpPer(ref, pairs, p.base); const xq = xrpPer(ref, pairs, p.quote);
      const fair = xb && xq ? xb / xq : null; // quote per base via XRP
      const notional = xb ? d * xb : null;
      const recv = side === "a" ? p.quote : p.base;
      const give = side === "a" ? p.base : p.quote;
      const edge = fair ? (side === "a" ? px / fair - 1 : fair / px - 1) * 1e4 : null;
      const trRecv = ((tr && tr[recv]) || 1);
      // owner receives `recv`; when it later moves it out, the issuer's TransferRate applies once
      const net = edge === null ? null : edge - (trRecv - 1) * 1e4;
      // taker vs the executable bridge for the same size
      let takerVsBridge = null;
      if (side === "a") { const qIn = d * px; const b = bridgeOut(ref, pairs, tr, p.quote, p.base, qIn * ((tr && tr[p.quote]) || 1)); if (b) takerVsBridge = (b / d - 1) * 1e4; }
      else { const b = bridgeOut(ref, pairs, tr, p.base, p.quote, d * ((tr && tr[p.base]) || 1)); if (b) takerVsBridge = (b / (d * px) - 1) * 1e4; }
      const exitBps = (trRecv - 1) * 1e4 + (halfSpreadBps(ref, pairs, recv) || 0) + (halfSpreadBps(ref, pairs, give) || 0);
      out.push({ t: "df", L: led.L, ts: led.ts, pair: pid, side, owner, seq, taker: t.a, tt: t.tt === "Payment" ? "Payment" : t.tt === "OfferCreate" ? "OfferCreate" : "other",
        px: sigf(px, 8), d: sigf(d), notional_xrp: sigf(notional), fair: sigf(fair, 8), owner_edge_bps: sigf(edge, 4), owner_net_bps: sigf(net, 4),
        owner_net_xrp: net !== null && notional ? sigf((net / 1e4) * notional, 4) : null,
        bridge_better_for_taker_bps: sigf(takerVsBridge, 4), naive: takerVsBridge !== null ? takerVsBridge > 0 : null, exit_bps: sigf(exitBps, 4), recv });
    }
  }
  return out;
}

/** Parity volatility (bps) of fair rates per pair: stdev of log changes scaled to one day. */
function parityVolDaily(rows) {
  const by = {};
  for (const r of rows) if (r.fair) (by[r.pair] = by[r.pair] || []).push([r.L, r.fair]);
  const out = {};
  for (const [k, v] of Object.entries(by)) {
    v.sort((x, y) => x[0] - y[0]);
    const rets = []; let span = 0;
    for (let i = 1; i < v.length; i += 1) { const dl = v[i][0] - v[i - 1][0]; if (dl <= 0) continue; rets.push(Math.log(v[i][1] / v[i - 1][1]) / Math.sqrt(dl)); span += dl; }
    if (rets.length < 5) { out[k] = null; continue; }
    const m = rets.reduce((s, x) => s + x, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((s, x) => s + (x - m) ** 2, 0) / (rets.length - 1));
    out[k] = sigf(sd * Math.sqrt(86400 / 3.9) * 1e4, 4); // per-ledger sd -> per-day (~22k ledgers)
  }
  return out;
}

/** Fair-rate samples {pair: [[ms, fair]]} from ledger states (call every N ledgers). */
function fairSample(led, pairs, into) {
  for (const p of pairs) {
    if (!IOU_SET.has(p.base) || !IOU_SET.has(p.quote)) continue;
    const xb = xrpPer(led, pairs, p.base); const xq = xrpPer(led, pairs, p.quote);
    if (xb && xq) (into[p.id] = into[p.id] || []).push([led.rx || Date.parse(led.ts) || 0, xb / xq]);
  }
  return into;
}

/** Daily parity vol (bps, 1 sd) from hourly medians of the bridged fair (robust to wide-book mid noise). */
function parityVolHourly(samples) {
  const out = {};
  for (const [pid, v] of Object.entries(samples)) {
    const hrs = new Map();
    for (const [ms, f] of v) { const h = Math.floor(ms / 3600e3); (hrs.get(h) || hrs.set(h, []).get(h)).push(f); }
    const keys = [...hrs.keys()].sort((a, b) => a - b); const rets = [];
    for (let i = 1; i < keys.length; i += 1) if (keys[i] === keys[i - 1] + 1) rets.push(Math.log(median(hrs.get(keys[i])) / median(hrs.get(keys[i - 1]))));
    if (rets.length < 3) { out[pid] = null; continue; }
    const m = rets.reduce((s, x) => s + x, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, rets.length - 1));
    out[pid] = sigf(sd * Math.sqrt(24) * 1e4, 4);
  }
  return out;
}

/**
 * Aggregate df rows over `hours`. "Be the offer" backtest: for every fill whose owner edge (net) exceeds what we'd need,
 * we rest 1 bp inside the owner's price (so we're hit first), capped at our size per fill and per ledger (replenished
 * each ledger), and earn (edge - 1 bp - exit cost). Exit = TransferRate on what we receive + half-spreads back through XRP.
 * Inventory risk = size x daily parity vol (1 sd), charged once per day per side we hold.
 */
function aggregate(rows, hours, opts) {
  const o = opts || {};
  const sizes = o.sizes || [25, 75, 250];
  const perDay = hours > 0 ? 24 / hours : 0;
  const owners = {}; const pairs = {};
  for (const r of rows) {
    const ow = (owners[r.owner] = owners[r.owner] || { owner: r.owner, fills: 0, notional_xrp: 0, net_xrp: 0, pairs: {}, naive: 0, payments: 0, edges: [] });
    ow.fills += 1; ow.notional_xrp += r.notional_xrp || 0; ow.net_xrp += r.owner_net_xrp || 0; ow.pairs[r.pair] = (ow.pairs[r.pair] || 0) + 1;
    if (r.naive) ow.naive += 1; if (r.tt === "Payment") ow.payments += 1; if (r.owner_edge_bps !== null) ow.edges.push(r.owner_edge_bps);
    const pa = (pairs[r.pair] = pairs[r.pair] || { pair: r.pair, fills: 0, txs: new Set(), payments: 0, offercreates: 0, naive: 0, notional_xrp: 0, net_xrp: 0, edges: [], takerLoss: [], owners: new Set() });
    pa.fills += 1; pa.txs.add(`${r.L}:${r.taker}:${r.tt}`); pa.notional_xrp += r.notional_xrp || 0; pa.net_xrp += r.owner_net_xrp || 0; pa.owners.add(r.owner);
    if (r.tt === "Payment") pa.payments += 1; else if (r.tt === "OfferCreate") pa.offercreates += 1;
    if (r.naive) pa.naive += 1; if (r.owner_edge_bps !== null) pa.edges.push(r.owner_edge_bps); if (r.bridge_better_for_taker_bps !== null) pa.takerLoss.push(r.bridge_better_for_taker_bps);
  }
  const vol = o.vol || parityVolDaily(rows);
  const beOffer = {};
  for (const S of sizes) {
    const byPair = {};
    const usedPerLedger = {};
    for (const r of rows) {
      if (r.owner_edge_bps === null || !r.notional_xrp) continue;
      const k = `${r.L}|${r.pair}|${r.side}`;
      const left = S - (usedPerLedger[k] || 0); if (left <= 0) continue;
      const take = Math.min(left, r.notional_xrp);
      const gross = r.owner_edge_bps - 1;
      const net = gross - (r.exit_bps || 0);
      const stillBeatsBridge = r.bridge_better_for_taker_bps !== null ? r.bridge_better_for_taker_bps - 1 <= 0 : null;
      const bp = (byPair[r.pair] = byPair[r.pair] || { fills: 0, notional_xrp: 0, gross_xrp: 0, net_xrp: 0, net_xrp_beats_bridge_only: 0 });
      if (net <= 0) continue; // we wouldn't rest there
      usedPerLedger[k] = (usedPerLedger[k] || 0) + take;
      bp.fills += 1; bp.notional_xrp += take; bp.gross_xrp += (gross / 1e4) * take; bp.net_xrp += (net / 1e4) * take;
      if (stillBeatsBridge) bp.net_xrp_beats_bridge_only += (net / 1e4) * take;
    }
    for (const [pid, bp] of Object.entries(byPair)) {
      const risk = vol[pid] !== null && vol[pid] !== undefined ? (vol[pid] / 1e4) * S * 2 : null; // two sides of inventory, 1 sd/day
      byPair[pid] = { fills_per_day: sigf(bp.fills * perDay, 4), notional_xrp_per_day: sigf(bp.notional_xrp * perDay, 4), gross_xrp_per_day: sigf(bp.gross_xrp * perDay, 4),
        net_xrp_per_day: sigf(bp.net_xrp * perDay, 4), net_if_takers_route_smart_xrp_per_day: sigf(bp.net_xrp_beats_bridge_only * perDay, 4),
        inventory_risk_1sd_xrp_per_day: sigf(risk, 4), net_after_risk_xrp_per_day: risk !== null ? sigf(bp.net_xrp * perDay - risk, 4) : null };
    }
    beOffer[S] = byPair;
  }
  return {
    hours: sigf(hours, 4), fills: rows.length, parity_vol_daily_bps: vol,
    pairs: Object.values(pairs).map((p) => ({ pair: p.pair, fills_per_day: sigf(p.fills * perDay, 4), txs_per_day: sigf(p.txs.size * perDay, 4), payments: p.payments, offercreates: p.offercreates,
      naive_share: p.fills ? sigf(p.naive / p.fills, 3) : null, notional_xrp_per_day: sigf(p.notional_xrp * perDay, 5), owners_net_xrp_per_day: sigf(p.net_xrp * perDay, 4),
      median_owner_edge_bps: sigf(median(p.edges), 4), median_taker_loss_vs_bridge_bps: sigf(median(p.takerLoss), 4), owners: p.owners.size })).sort((a, b) => (b.notional_xrp_per_day || 0) - (a.notional_xrp_per_day || 0)),
    owners: Object.values(owners).map((w) => ({ owner: w.owner, fills: w.fills, fills_per_day: sigf(w.fills * perDay, 4), notional_xrp_per_day: sigf(w.notional_xrp * perDay, 5),
      net_xrp_per_day: sigf(w.net_xrp * perDay, 4), median_edge_bps: sigf(median(w.edges), 4), naive_share: sigf(w.naive / w.fills, 3), payment_share: sigf(w.payments / w.fills, 3), pairs: w.pairs }))
      .sort((a, b) => (b.net_xrp_per_day || 0) - (a.net_xrp_per_day || 0)).slice(0, o.topOwners || 15),
    be_the_offer: beOffer,
  };
}

module.exports = { flowRows, aggregate, parityVolDaily, parityVolHourly, fairSample, bridgeOut, halfSpreadBps };
