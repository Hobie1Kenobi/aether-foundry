"use strict";

/**
 * Bridge scanner analytics (pure, no network). One call per validated ledger.
 *  H1 auto-bridge mispricing: per IOU/IOU pair, direct CLOB vs XRP-bridged vs AMM vs combined book,
 *     round trips A->B->A over every route combination at fixed XRP-equivalent sizes.
 *  H2 cross-issuer same-currency gaps: USD.BS / USD.GH / RLUSD parity via XRP + executable 3-leg loops.
 *  H3 payment-flow capture: consumed offers by leg/hour/tx type and the spread a maker earned vs prior mid.
 *  H4 stale offers vs Coinbase after Coinbase moves, for every XRP/IOU pair (basis-adjusted).
 * Fees: issuer TransferRate charged on every IOU we send; 12 drops per tx; AMM fees inside swap().
 * Survival: a gap's key is tracked ledger to ledger; survival = consecutive ledgers it stayed positive.
 */

const { swap, xrpPrice } = require("./liquidity");

const SIZES = [25, 75, 250];
const TX_FEE_XRP = 12e-6;
const IOUS = ["RLUSD", "USD_BS", "USD_GH", "EUR_GH"];
const USDS = ["RLUSD", "USD_BS", "USD_GH"];
const ROUTES = ["direct", "amm", "book", "bridge"];

function findPair(pairs, a, b) {
  const p = pairs.find((x) => (x.base === a && x.quote === b) || (x.base === b && x.quote === a));
  return p || null;
}
function sigf(x, n) { return x === null || x === undefined || !Number.isFinite(x) ? null : Number(x.toPrecision(n || 6)); }

/** Convert `amt` of asset a into b over one route; null if the route can't fill. */
function route(led, pairs, tr, a, b, amt, r) {
  const opts = { transferRate: tr };
  if (r === "bridge") {
    const p1 = findPair(pairs, a, "XRP"); const p2 = findPair(pairs, "XRP", b);
    if (!p1 || !p2) return null;
    const s1 = swap(led, p1, a, amt, opts);
    if (s1.unfilled > amt * 1e-9 || s1.out <= 0) return null;
    const s2 = swap(led, p2, "XRP", s1.out, opts);
    if (s2.unfilled > s1.out * 1e-9 || s2.out <= 0) return null;
    return s2.out;
  }
  const p = findPair(pairs, a, b);
  if (!p) return null;
  const s = swap(led, p, a, amt, Object.assign(opts, r === "direct" ? { noAmm: true } : r === "amm" ? { noClob: true } : {}));
  if (s.unfilled > amt * 1e-9 || s.out <= 0) return null;
  return s.out;
}

function midOf(led, pairId) {
  const b = led.bk && led.bk[pairId];
  if (b && b.b.length && b.a.length) return (b.b[0][0] + b.a[0][0]) / 2;
  const a = led.amm && led.amm[pairId];
  return a && a[0] > 0 ? a[1] / a[0] : null;
}

/** H1: route comparison + round trips. Returns {rows (gaps), rates (per pair/size summary)} */
function h1(led, pairs, tr) {
  const rows = []; const rates = [];
  for (const A of IOUS) for (const B of IOUS) {
    if (A === B || !findPair(pairs, A, B)) continue;
    const pxA = xrpPrice(led, A, pairs); const pxB = xrpPrice(led, B, pairs);
    if (!pxA || !pxB) continue;
    for (const size of SIZES) {
      const start = size / pxA;
      const outs = {};
      for (const r of ROUTES) outs[r] = route(led, pairs, tr, A, B, start, r);
      const avail = ROUTES.filter((r) => outs[r]);
      if (!avail.length) continue;
      const best = avail.reduce((x, y) => (outs[y] > outs[x] ? y : x));
      rates.push({ pair: `${A}>${B}`, size, best, direct_bps_vs_best: outs.direct ? sigf((outs[best] / outs.direct - 1) * 1e4, 4) : null,
        bridge_bps_vs_direct: outs.direct && outs.bridge ? sigf((outs.bridge / outs.direct - 1) * 1e4, 4) : null });
      if (A > B) continue; // a cycle A>B>A is the same opportunity as B>A>B: evaluate once, starting at A
      // Best route combination out and back; one row per (pair, size, ledger) so counts are distinct opportunities.
      let bestRow = null;
      for (const r1 of ROUTES) {
        if (!outs[r1]) continue;
        for (const r2 of ROUTES) {
          if (r1 === r2) continue;
          const back = route(led, pairs, tr, B, A, outs[r1], r2);
          if (!back) continue;
          const atomic = r1 === "bridge" || r2 === "bridge"; // using one book both ways needs 2 txs
          const fee = atomic ? TX_FEE_XRP : 2 * TX_FEE_XRP;
          const netXrp = (back - start) * pxA - fee;
          if (netXrp > 0 && (!bestRow || netXrp > bestRow.net_xrp)) bestRow = { h: "H1", key: `H1|${A}<>${B}|${size}`, loop: `${A}>${B}>${A}`, routes: `${r1}/${r2}`, size_xrp: size,
            net_xrp: sigf(netXrp), net_bps: sigf((netXrp / size) * 1e4, 4), atomic, fee_xrp: fee };
        }
      }
      if (bestRow) rows.push(bestRow);
    }
  }
  return { rows, rates };
}

/** H2: parity gaps between USD issuers (implied through XRP), and executable 3-leg loops among {XRP, U1, U2}. */
function h2(led, pairs, tr) {
  const rows = []; const parity = {};
  const pxRL = midOf(led, "XRP/RLUSD");
  for (const U of USDS) {
    const p = findPair(pairs, "XRP", U); if (!p) continue;
    const m = midOf(led, p.id);
    if (m && pxRL) parity[U] = sigf((m / pxRL - 1) * 1e4, 4); // + = U trades at a discount vs RLUSD (more U per XRP)
  }
  for (let i = 0; i < USDS.length; i += 1) for (let j = 0; j < USDS.length; j += 1) {
    if (i === j) continue;
    const U1 = USDS[i]; const U2 = USDS[j];
    const px1 = xrpPrice(led, U1, pairs); if (!px1) continue;
    for (const size of SIZES) {
      const start = size / px1;
      // U1 -> XRP -> U2 -> U1 (last hop over U2/U1 book incl. AMM)
      const x = route(led, pairs, tr, U1, U2, start, "bridge");
      if (!x) continue;
      const back = route(led, pairs, tr, U2, U1, x, "book");
      if (!back) continue;
      const netXrp = (back - start) * px1 - TX_FEE_XRP;
      if (netXrp > 0) rows.push({ h: "H2", key: `H2|${U1}>XRP>${U2}>${U1}|${size}`, loop: `${U1}>XRP>${U2}>${U1}`, size_xrp: size,
        net_xrp: sigf(netXrp), net_bps: sigf((netXrp / size) * 1e4, 4), atomic: true, fee_xrp: TX_FEE_XRP });
    }
  }
  return { rows, parity };
}

/** H3: flow by leg/side/type for one ledger; maker earned vs the previous ledger's mid. */
function h3(led, prev, pairs) {
  const out = [];
  for (const t of led.txs || []) {
    if (t.r && t.r !== "tesSUCCESS") continue;
    for (const e of t.ev || []) {
      const [pid, side, op, , , px, , d] = e;
      if (op !== "part" && op !== "fill") continue;
      if (!(d > 0) || !(px > 0)) continue;
      const p = pairs.find((x) => x.id === pid); if (!p) continue;
      const mid = prev ? midOf(prev, pid) : null;
      const pxB = xrpPrice(led, p.base, pairs);
      const volXrp = p.base === "XRP" ? d : pxB ? d * pxB : null;
      const earnBps = mid ? (side === "a" ? (px - mid) / mid : (mid - px) / mid) * 1e4 : null;
      out.push({ pid, side, tt: t.tt === "Payment" ? "Payment" : t.tt === "OfferCreate" ? "OfferCreate" : "other", d, volXrp, earnBps });
    }
  }
  return out;
}

/** Rolling state across ledgers: survival tracking, H4 stale offers, H3 hourly aggregation. */
class BridgeScanner {
  constructor(opts) {
    const o = opts || {};
    this.pairs = o.pairs;
    this.tr = o.transferRate || {};
    this.cexMoveBps = o.cexMoveBps || 10;
    this.basisN = o.basisN || 300;
    this.active = new Map(); // key -> {first, last, n, row0, row1, best}
    this.prev = null;
    this.cexHist = []; // [L, mid]
    this.basis = {}; // pid -> [ratio...]
    this.spreads = {}; // pid -> [spread bps...]
    this.maxSpreadBps = o.maxSpreadBps || 25;
    this.staleOpen = []; // {row, levels:[[px,sz]], fair, side, pid, n}
    this.flow = {}; // hour -> leg -> tt -> {vol_xrp, n, earn_w, earn_v}
    this.stats = { ledgers: 0, h1_ledgers_with_gap: 0, h2_ledgers_with_gap: 0, cex_moves: 0 };
    this.rateAgg = {}; // pair|size -> {n, best:{route:count}, bridge_vs_direct:[...], direct_vs_best:[...]}
    this.parityAgg = {}; // U -> [bps]
  }

  setTransferRates(tr) { this.tr = Object.assign({}, this.tr, tr); }

  /** Process one ledger (with .txs). Returns rows to write: g (gap seen this ledger), c (gap closed), s (stale event closed). */
  step(led) {
    const outRows = [];
    const ts = new Date(led.rx || Date.now()).toISOString();
    const contiguous = this.prev && led.L === this.prev.L + 1;
    if (!contiguous) outRows.push(...this.closeAll(this.prev ? this.prev.L : led.L, "ledger_gap"));
    this.stats.ledgers += 1;
    const r1 = h1(led, this.pairs, this.tr); const r2 = h2(led, this.pairs, this.tr);
    if (r1.rows.length) this.stats.h1_ledgers_with_gap += 1;
    if (r2.rows.length) this.stats.h2_ledgers_with_gap += 1;
    for (const r of r1.rates) {
      const k = `${r.pair}|${r.size}`; const a = this.rateAgg[k] || (this.rateAgg[k] = { n: 0, best: {}, bvd: [], dvb: [] });
      a.n += 1; a.best[r.best] = (a.best[r.best] || 0) + 1;
      if (r.bridge_bps_vs_direct !== null) pushCap(a.bvd, r.bridge_bps_vs_direct);
      if (r.direct_bps_vs_best !== null) pushCap(a.dvb, r.direct_bps_vs_best);
    }
    for (const [U, v] of Object.entries(r2.parity)) pushCap(this.parityAgg[U] || (this.parityAgg[U] = []), v);
    const seen = new Set();
    for (const g of r1.rows.concat(r2.rows)) {
      seen.add(g.key);
      const row = Object.assign({ t: "g", L: led.L, ts }, g);
      outRows.push(row);
      const st = this.active.get(g.key);
      if (st) { st.last = led.L; st.n += 1; if (st.n === 2) st.row1 = row; if (g.net_xrp > st.best) st.best = g.net_xrp; }
      else this.active.set(g.key, { first: led.L, last: led.L, n: 1, row0: row, row1: null, best: g.net_xrp });
    }
    for (const [k, st] of [...this.active.entries()]) if (!seen.has(k)) { outRows.push(this.closeRow(k, st, "gone")); this.active.delete(k); }
    // H3
    for (const f of h3(led, this.prev, this.pairs)) {
      const hr = ts.slice(0, 13); const leg = `${f.pid}:${f.side}`;
      const H = this.flow[hr] || (this.flow[hr] = {}); const Lg = H[leg] || (H[leg] = {});
      const T = Lg[f.tt] || (Lg[f.tt] = { vol_xrp: 0, n: 0, earn_w: 0, earn_v: 0 });
      T.n += 1; if (f.volXrp) T.vol_xrp += f.volXrp;
      if (f.earnBps !== null && f.volXrp) { T.earn_w += f.earnBps * f.volXrp; T.earn_v += f.volXrp; }
    }
    // H4
    outRows.push(...this.h4(led, ts));
    const hrs = Object.keys(this.flow).sort(); while (hrs.length > 48) delete this.flow[hrs.shift()];
    this.prev = led;
    return outRows;
  }

  closeRow(k, st, why) {
    const capt = st.n >= 2 && st.row1 ? Math.min(st.row0.net_xrp, st.row1.net_xrp) : 0;
    return { t: "c", key: k, h: st.row0.h, first_L: st.first, last_L: st.last, survival_ledgers: st.n, why, size_xrp: st.row0.size_xrp,
      first_net_xrp: st.row0.net_xrp, first_net_bps: st.row0.net_bps, best_net_xrp: st.best, capturable_next_ledger_xrp: sigf(capt), atomic: st.row0.atomic };
  }

  closeAll(L, why) {
    const out = [];
    for (const [k, st] of this.active.entries()) out.push(this.closeRow(k, st, why));
    this.active.clear();
    for (const s of this.staleOpen) out.push(Object.assign(s.row, { survival_ledgers: s.n, closed: why }));
    this.staleOpen = [];
    return out;
  }

  h4(led, ts) {
    const out = [];
    const c = led.cex || {};
    const v = [c.cbw, c.cb].find((x) => x && x[0] > 0 && x[2] <= 5000);
    const cb = v ? (v[0] + v[1]) / 2 : null;
    // advance open stale events: still crossable at their original fair?
    const keep = [];
    for (const s of this.staleOpen) {
      const bk = led.bk[s.pid] || { a: [], b: [] };
      const lv = s.side === "a" ? bk.a : bk.b;
      const still = lv.filter(([px, sz]) => s.levels.some(([p0]) => Math.abs(p0 - px) <= p0 * 1e-9) && sz > 0 && (s.side === "a" ? px < s.lim : px > s.lim));
      if (still.length && s.n < 20) { s.n += 1; keep.push(s); } else out.push(Object.assign(s.row, { survival_ledgers: s.n, closed: still.length ? "cap20" : "gone" }));
    }
    this.staleOpen = keep;
    if (!cb) return out;
    this.cexHist.push([led.L, cb]); while (this.cexHist.length > 6) this.cexHist.shift();
    for (const p of this.pairs) {
      if (p.base !== "XRP") continue;
      const bk0 = led.bk[p.id];
      if (!bk0 || !bk0.a.length || !bk0.b.length) continue;
      const m = (bk0.a[0][0] + bk0.b[0][0]) / 2;
      const arr = this.basis[p.id] || (this.basis[p.id] = []);
      pushCap(arr, m / cb, this.basisN);
      pushCap(this.spreads[p.id] || (this.spreads[p.id] = []), ((bk0.a[0][0] - bk0.b[0][0]) / m) * 1e4, this.basisN);
    }
    const old = this.cexHist.length >= 4 ? this.cexHist[this.cexHist.length - 4] : null;
    if (!old || old[0] !== led.L - 3) return out;
    const moveBps = (cb / old[1] - 1) * 1e4;
    if (Math.abs(moveBps) < this.cexMoveBps) return out;
    this.stats.cex_moves += 1;
    for (const p of this.pairs) {
      if (p.base !== "XRP") continue;
      const arr = this.basis[p.id]; if (!arr || arr.length < 30) continue;
      // A basis from a wide, thin book is noise (its mid jumps whenever one quote moves): skip it and count it.
      if (median(this.spreads[p.id]) > this.maxSpreadBps) { this.stats.h4_skipped_wide_book = (this.stats.h4_skipped_wide_book || 0) + 1; continue; }
      const fair = cb * median(arr);
      const trQ = this.tr[p.quote] || 1;
      const bk = led.bk[p.id] || { a: [], b: [] };
      const side = moveBps > 0 ? "a" : "b";
      if (this.staleOpen.some((x) => x.pid === p.id && x.side === side)) continue; // same stale levels already being tracked
      // buy XRP from cheap asks paying quote (transfer fee on the quote we send); sell XRP into rich bids (fee charged when we later send the quote)
      const lim = side === "a" ? fair / trQ : fair * trQ;
      const lv = (side === "a" ? bk.a : bk.b).filter(([px]) => (side === "a" ? px < lim : px > lim));
      if (!lv.length) continue;
      const sz = lv.reduce((s, [, z]) => s + z, 0);
      const notional = lv.reduce((s, [px, z]) => s + px * z, 0);
      const edgeQ = lv.reduce((s, [px, z]) => s + Math.abs(lim - px) * z, 0);
      const edgeXrp = edgeQ / fair - TX_FEE_XRP;
      let rem = 250; let e250 = 0; // the same edge capped at a 250 XRP clip, comparable with H1/H2
      for (const [px, z] of lv) { const t = Math.min(rem, z); e250 += Math.abs(lim - px) * t; rem -= t; if (rem <= 0) break; }
      if (edgeXrp <= 0) continue;
      const row = { t: "s", h: "H4", L: led.L, ts, pair: p.id, side, cex_move_bps: sigf(moveBps, 4), fair: sigf(fair), levels: lv.length, size_xrp: sigf(sz),
        edge_xrp: sigf(edgeXrp), edge_xrp_250: sigf(e250 / fair - TX_FEE_XRP), edge_bps: sigf((edgeQ / notional) * 1e4, 4), best_px: lv[0][0], survival_ledgers: 0 };
      this.staleOpen.push({ row, pid: p.id, side, lim, levels: lv.map(([px, z]) => [px, z]), n: 0 });
    }
    return out;
  }

  flowSummary() {
    const legs = {};
    for (const [hr, H] of Object.entries(this.flow)) for (const [leg, Lg] of Object.entries(H)) for (const [tt, T] of Object.entries(Lg)) {
      const k = `${leg}|${tt}`; const a = legs[k] || (legs[k] = { vol_xrp: 0, n: 0, earn_w: 0, earn_v: 0, hours: {} });
      a.vol_xrp += T.vol_xrp; a.n += T.n; a.earn_w += T.earn_w; a.earn_v += T.earn_v; a.hours[hr] = +T.vol_xrp.toFixed(2);
    }
    return Object.fromEntries(Object.entries(legs).map(([k, a]) => [k, { vol_xrp: +a.vol_xrp.toFixed(2), fills: a.n,
      maker_earned_bps_vs_prev_mid: a.earn_v ? +(a.earn_w / a.earn_v).toFixed(2) : null, maker_earned_xrp: +(a.earn_w / 1e4).toFixed(4), by_hour: a.hours }]));
  }

  rateSummary() {
    return Object.fromEntries(Object.entries(this.rateAgg).map(([k, a]) => [k, { n: a.n, best_route_share: Object.fromEntries(Object.entries(a.best).map(([r, c]) => [r, +(c / a.n).toFixed(3)])),
      median_bridge_vs_direct_bps: a.bvd.length ? median(a.bvd) : null, median_direct_shortfall_vs_best_bps: a.dvb.length ? median(a.dvb) : null }]));
  }
  paritySummary() { return Object.fromEntries(Object.entries(this.parityAgg).map(([u, a]) => [u, { median_bps_vs_rlusd: median(a), n: a.length }])); }
}

function pushCap(arr, v, cap) { arr.push(v); if (arr.length > (cap || 5000)) arr.shift(); }
function median(a) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; }

/** Summarise closed rows (c = H1/H2 gaps, s = H4 stale) into honest per-hypothesis stats. */
function summarizeClosed(rows) {
  const out = {};
  for (const h of ["H1", "H2", "H4"]) {
    const rs = rows.filter((r) => r.h === h && (r.t === "c" || r.t === "s"));
    const net = rs.map((r) => (r.t === "s" ? r.edge_xrp_250 : r.first_net_xrp)).filter((x) => x !== null);
    const bps = rs.map((r) => (r.t === "s" ? r.edge_bps : r.first_net_bps)).filter((x) => x !== null);
    const surv = rs.map((r) => r.survival_ledgers);
    const capt = rs.filter((r) => (r.t === "s" ? r.survival_ledgers >= 1 : r.survival_ledgers >= 2));
    out[h] = { events: rs.length, median_net_xrp: median(net), best_net_xrp: net.length ? Math.max(...net) : null, median_net_bps: median(bps), best_net_bps: bps.length ? Math.max(...bps) : null,
      median_survival_ledgers: median(surv), gone_within_one_ledger_pct: rs.length ? +((rs.filter((r) => (r.t === "s" ? r.survival_ledgers === 0 : r.survival_ledgers <= 1)).length / rs.length) * 100).toFixed(1) : null,
      still_there_next_ledger: capt.length,
      capturable_next_ledger_xrp: +capt.reduce((s, r) => s + (r.t === "s" ? r.edge_xrp_250 : (r.capturable_next_ledger_xrp || 0)), 0).toFixed(4),
      ...(h === "H4" ? { full_depth_edge_xrp_sum: +rs.reduce((s, r) => s + r.edge_xrp, 0).toFixed(2) } : {}),
      by_key: topKeys(rs) };
  }
  return out;
}
function topKeys(rs) {
  const m = {};
  for (const r of rs) { const k = r.key || `${r.pair}:${r.side}`; const a = m[k] || (m[k] = { n: 0, sum: 0, best: -Infinity, surv: [] }); a.n += 1; const v = r.t === "s" ? r.edge_xrp_250 : r.first_net_xrp; a.sum += v; a.best = Math.max(a.best, v); a.surv.push(r.survival_ledgers); a.maxs = Math.max(a.maxs || 0, r.survival_ledgers); }
  return Object.entries(m).sort((a, b) => b[1].sum - a[1].sum).slice(0, 8).map(([k, a]) => ({ key: k, n: a.n, sum_first_net_xrp: +a.sum.toFixed(4), best_xrp: +a.best.toFixed(4), median_survival: median(a.surv), max_survival: a.maxs }));
}

module.exports = { BridgeScanner, h1, h2, h3, route, summarizeClosed, findPair, median, SIZES, IOUS, USDS, ROUTES, TX_FEE_XRP };
