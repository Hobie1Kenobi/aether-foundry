"use strict";

/**
 * SHADOW-ONLY edge detectors over recorded mainnet ledgers (see replay.js). Nothing here trades.
 * Every candidate is logged with ledger, time, size available at depth, all fees, net after fees,
 * and whether it was still there one ledger later (the earliest a tx we submit after seeing ledger N
 * close can land is N+1; XRPL orders txs inside a ledger by a canonical shuffle, not by fee, so a
 * gap that vanished in N+1 was most likely taken by a faster bot in the same race).
 */

const { swap, xrpPrice } = require("./liquidity");
const { top, ammPrice, cexMid } = require("./replay");

const NET_FEE_XRP = 12 / 1e6; // one atomic self-payment / OfferCreate at the observed open-ledger fee
const ASSETS = ["XRP", "RLUSD", "USD_BS", "USD_GH"];

function geomGrid(lo, hi, n) { const out = []; if (!(hi > lo)) return out; const r = Math.pow(hi / lo, 1 / (n - 1)); let x = lo; for (let i = 0; i < n; i += 1) { out.push(x); x *= r; } return out; }

/** Best AMM-vs-CLOB arbitrage on one pair in one ledger. Returns null or the best candidate. */
function ammClobArb(led, pair, ctx) {
  const amm = led.amm && led.amm[pair.id];
  const bk = led.bk[pair.id];
  if (!amm || !(amm[0] > 0) || !bk) return null;
  const [b, q, feeU] = amm; const f = feeU / 100000;
  const trQ = ctx.tr[pair.quote] || 1;
  const xq = xrpPrice(led, pair.quote, ctx.pairs);
  if (!xq) return null;
  const amPx = q / b;
  const res = [];
  // A: buy base from AMM (pay quote), sell base into CLOB bids.
  if (bk.b.length && bk.b[0][0] > amPx / (1 - f)) {
    const maxX = Math.min(b * 0.2, bk.b.reduce((s, l) => s + l[1], 0));
    let best = null;
    for (const x of geomGrid(Math.max(maxX * 1e-6, 1e-6), maxX, 80)) {
      const cost = ((q * x) / ((b - x) * (1 - f))) * trQ;
      const proceeds = swap(led, pair, pair.base, x, { noAmm: true, transferRate: ctx.tr }).out;
      const p = proceeds - cost;
      if (!best || p > best.p) best = { p, x, cost, proceeds };
    }
    if (best && best.p > 0) res.push({ dir: "buy_amm_sell_clob", size_base: best.x, gross_quote: best.p, notional_quote: best.cost });
  }
  // B: buy base from CLOB asks (pay quote), sell base into the AMM.
  if (bk.a.length && bk.a[0][0] < amPx * (1 - f)) {
    const maxY = bk.a.reduce((s, l) => s + l[0] * l[1], 0);
    let best = null;
    for (const y of geomGrid(Math.max(maxY * 1e-6, 1e-6), maxY, 80)) {
      const got = swap(led, pair, pair.quote, y, { noAmm: true, transferRate: ctx.tr }).out;
      const proceeds = swap(led, pair, pair.base, got, { noClob: true, transferRate: ctx.tr }).out;
      const p = proceeds - y;
      if (!best || p > best.p) best = { p, y, got };
    }
    if (best && best.p > 0) res.push({ dir: "buy_clob_sell_amm", size_base: best.got, gross_quote: best.p, notional_quote: best.y });
  }
  if (!res.length) return null;
  const r = res.sort((x, y) => y.gross_quote - x.gross_quote)[0];
  const gross = r.gross_quote * xq;
  return Object.assign(r, { kind: "amm_clob", pair: pair.id, gross_xrp: gross, fee_xrp: NET_FEE_XRP, net_xrp: gross - NET_FEE_XRP,
    notional_xrp: r.notional_quote * xq, amm_fee: f, transfer_rate_quote: trQ });
}

/** All simple 3- and 4-asset cycles that start at an IOU (XRP->XRP payments cannot carry paths). */
function cycles(pairs) {
  const has = (a, b) => pairs.some((p) => (p.base === a && p.quote === b) || (p.base === b && p.quote === a));
  const out = []; const seen = new Set();
  const perm = (arr, k, cur) => {
    if (cur.length === k) {
      if (!has(cur[k - 1], cur[0])) return;
      if (cur[0] === "XRP") return;
      const key = cur.join(">");
      if (!seen.has(key)) { seen.add(key); out.push(cur.slice()); }
      return;
    }
    for (const a of arr) { if (cur.includes(a)) continue; if (cur.length && !has(cur[cur.length - 1], a)) continue; cur.push(a); perm(arr, k, cur); cur.pop(); }
  };
  perm(ASSETS, 3, []); perm(ASSETS, 4, []);
  return out;
}
function pairFor(pairs, a, b) { return pairs.find((p) => (p.base === a && p.quote === b) || (p.base === b && p.quote === a)); }

const LOOP_SIZES_XRP = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500];
function runLoop(led, cyc, startAmt, ctx) {
  let amt = startAmt;
  for (let i = 0; i < cyc.length; i += 1) {
    const a = cyc[i]; const b = cyc[(i + 1) % cyc.length];
    const p = pairFor(ctx.pairs, a, b);
    const r = swap(led, p, a, amt, { transferRate: ctx.tr });
    if (r.unfilled > amt * 1e-9 + 1e-12) return null;
    amt = r.out;
  }
  return amt;
}
function triangle(led, cyc, ctx) {
  const px = xrpPrice(led, cyc[0], ctx.pairs); // XRP per unit of start asset
  if (!px) return null;
  let best = null; let quality = null;
  for (const s of LOOP_SIZES_XRP) {
    const start = s / px;
    const end = runLoop(led, cyc, start, ctx);
    if (end === null) break;
    if (quality === null) quality = end / start;
    const gross = (end - start) * px;
    const net = gross - NET_FEE_XRP;
    if (!best || net > best.net_xrp) best = { size_xrp: s, gross_xrp: gross, net_xrp: net, end_over_start: end / start };
  }
  return { loop: cyc.join(">"), quality, best };
}

function pearson(x, y) {
  const n = Math.min(x.length, y.length); if (n < 10) return null;
  let sx = 0, sy = 0; for (let i = 0; i < n; i += 1) { sx += x[i]; sy += y[i]; }
  const mx = sx / n; const my = sy / n; let a = 0, bx = 0, by = 0;
  for (let i = 0; i < n; i += 1) { const dx = x[i] - mx; const dy = y[i] - my; a += dx * dy; bx += dx * dx; by += dy * dy; }
  return bx > 0 && by > 0 ? a / Math.sqrt(bx * by) : null;
}

/** Run every detector. Returns { opps: [...], summary: {...} }. */
function detectAll(data, cfg) {
  const { ledgers } = data;
  const ctx = { pairs: cfg.pairs, tr: cfg.transferRate };
  const opps = [];
  const sum = { ledgers: ledgers.length, from: ledgers.length ? new Date(ledgers[0].rx).toISOString() : null, to: ledgers.length ? new Date(ledgers[ledgers.length - 1].rx).toISOString() : null };

  // ---- depth ----
  const depth = {};
  for (const p of cfg.pairs) {
    const rows = ledgers.map((l) => { const t = top(l, p.id); if (!t || !t.mid) return null; const bk = l.bk[p.id];
      const within = (lv, side, bps) => lv.filter(([px]) => (side === "a" ? px <= t.mid * (1 + bps / 1e4) : px >= t.mid * (1 - bps / 1e4))).reduce((s, x) => s + x[1], 0);
      return { spread_bps: ((t.ask - t.bid) / t.mid) * 1e4, b10: within(bk.b, "b", 10), a10: within(bk.a, "a", 10), b50: within(bk.b, "b", 50), a50: within(bk.a, "a", 50), b100: within(bk.b, "b", 100), a100: within(bk.a, "a", 100), mid: t.mid }; }).filter(Boolean);
    const med = (k) => { const v = rows.map((r) => r[k]).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null; };
    const amm = ledgers.length ? ledgers[ledgers.length - 1].amm[p.id] : null;
    depth[p.id] = { samples: rows.length, median_spread_bps: med("spread_bps"), median_mid: med("mid"), median_bid_base_within_10bps: med("b10"), median_ask_base_within_10bps: med("a10"),
      median_bid_base_within_50bps: med("b50"), median_ask_base_within_50bps: med("a50"), median_bid_base_within_100bps: med("b100"), median_ask_base_within_100bps: med("a100"),
      amm: amm ? { base: amm[0], quote: amm[1], fee_pct: amm[2] / 1000 } : null };
  }
  sum.depth = depth;

  // ---- a. AMM vs CLOB ----
  const arbStats = {};
  for (const p of cfg.pairs) arbStats[p.id] = { ledgers_with_gap: 0, capturable: 0, vanished_next_ledger: 0, total_net_xrp: 0, capturable_net_xrp: 0, max_net_xrp: 0, sizes: [] };
  let prevArb = {};
  for (let i = 0; i < ledgers.length; i += 1) {
    const l = ledgers[i]; const cur = {};
    for (const p of cfg.pairs) {
      const o = ammClobArb(l, p, ctx);
      if (!o || !(o.net_xrp > 0)) continue;
      cur[p.id] = o;
    }
    // resolve the previous ledger's candidates against this ledger
    for (const [pid, o] of Object.entries(prevArb)) {
      const n = cur[pid];
      const s = arbStats[pid];
      s.ledgers_with_gap += 1; s.total_net_xrp += o.net_xrp; s.max_net_xrp = Math.max(s.max_net_xrp, o.net_xrp); s.sizes.push(o.size_base);
      const persisted = !!(n && n.dir === o.dir && l.L === o.L + 1);
      const capt = persisted ? Math.min(o.net_xrp, n.net_xrp) : 0;
      if (persisted) { s.capturable += 1; s.capturable_net_xrp += capt; } else s.vanished_next_ledger += 1;
      opps.push({ kind: "amm_clob", L: o.L, ts: new Date(o.rx).toISOString(), pair: pid, dir: o.dir, size_base: +o.size_base.toPrecision(6), notional_xrp: +o.notional_xrp.toPrecision(6),
        gross_xrp: +o.gross_xrp.toPrecision(6), fees: { network_xrp: NET_FEE_XRP, amm_fee_pct: o.amm_fee * 100, transfer_rate_quote: o.transfer_rate_quote }, net_xrp: +o.net_xrp.toPrecision(6),
        fillable_next_ledger: persisted, capturable_net_xrp: +capt.toPrecision(6) });
    }
    prevArb = {}; for (const [pid, o] of Object.entries(cur)) prevArb[pid] = Object.assign(o, { L: l.L, rx: l.rx });
  }
  for (const s of Object.values(arbStats)) { s.median_size_base = s.sizes.length ? s.sizes.sort((a, b) => a - b)[Math.floor(s.sizes.length / 2)] : null; delete s.sizes; }
  sum.amm_clob = arbStats;

  // How close do CLOB and AMM prices get? gap_bps > 0 would be an arb before size/fees.
  const near = {};
  for (const p of cfg.pairs) {
    const g = [];
    for (const l of ledgers) {
      const a = l.amm && l.amm[p.id]; const t = top(l, p.id);
      if (!a || !(a[0] > 0) || !t || !t.mid) continue;
      const f = a[2] / 100000; const px = a[1] / a[0];
      g.push(Math.max((t.bid - px / (1 - f)) / t.mid, (px * (1 - f) - t.ask) / t.mid) * 1e4);
    }
    g.sort((x, y) => x - y);
    near[p.id] = g.length ? { samples: g.length, median_gap_bps: +g[Math.floor(g.length / 2)].toFixed(2), best_gap_bps: +g[g.length - 1].toFixed(2), ledgers_within_5bps: g.filter((x) => x > -5).length } : null;
  }
  sum.amm_clob_closeness = near;

  // Real taker flow (upper bound on what a passive quote could ever earn).
  const flow = {};
  const hrs = ledgers.length > 1 ? (ledgers[ledgers.length - 1].rx - ledgers[0].rx) / 3.6e6 : 0;
  for (const p of cfg.pairs) {
    let clobBuy = 0; let clobSell = 0; let ammVol = 0; let prev = null; let takers = new Set();
    for (const l of ledgers) {
      for (const t of l.txs) for (const e of t.ev || []) if (e[0] === p.id && (e[2] === "part" || e[2] === "fill")) { if (e[1] === "a") clobBuy += e[7]; else clobSell += e[7]; takers.add(t.a); }
      const a = l.amm && l.amm[p.id];
      if (a && prev && l.L === prev.L + 1) ammVol += Math.abs(a[0] - prev.a[0]);
      prev = a ? { L: l.L, a } : null;
    }
    flow[p.id] = { hours: +hrs.toFixed(2), clob_taker_buys_base: +clobBuy.toFixed(2), clob_taker_sells_base: +clobSell.toFixed(2), amm_volume_base: +ammVol.toFixed(2),
      per_hour_base: hrs ? +((clobBuy + clobSell + ammVol) / hrs).toFixed(1) : null, distinct_taker_accounts: takers.size };
  }
  sum.taker_flow = flow;

  // Who wins? Markout of REAL maker fills (from the maker's side): negative = takers were informed (toxic flow).
  {
    const P0 = "XRP/RLUSD"; const idx = new Map(ledgers.map((l, i) => [l.L, i]));
    const acc = {}; const all = { 1: [0, 0], 10: [0, 0], 50: [0, 0] }; const takerAcc = {};
    for (let i = 0; i < ledgers.length; i += 1) {
      for (const t of ledgers[i].txs) for (const e of t.ev || []) {
        if (e[0] !== P0 || (e[2] !== "part" && e[2] !== "fill") || !(e[7] > 0)) continue;
        for (const k of [1, 10, 50]) {
          const f = ledgers[i + k]; if (!f || f.L !== ledgers[i].L + k) continue; const m = top(f, P0); if (!m || !m.mid) continue;
          const mo = (e[1] === "a" ? e[5] - m.mid : m.mid - e[5]) / m.mid * e[7];
          all[k][0] += mo; all[k][1] += e[7];
          if (k === 10) { const a = acc[e[3]] || (acc[e[3]] = [0, 0]); a[0] += mo; a[1] += e[7]; const ta = takerAcc[t.a] || (takerAcc[t.a] = [0, 0]); ta[0] -= mo; ta[1] += e[7]; }
        }
      }
    }
    void idx;
    const bps = (x) => (x[1] ? +((x[0] / x[1]) * 1e4).toFixed(2) : null);
    const topN = (o) => Object.entries(o).sort((a, b) => b[1][1] - a[1][1]).slice(0, 5).map(([a, v]) => ({ account: a, volume_base: Math.round(v[1]), markout_10_ledgers_bps: bps(v) }));
    sum.real_fill_markouts = { pair: P0, maker_side_bps: { k1: bps(all[1]), k10: bps(all[10]), k50: bps(all[50]) }, top_makers: topN(acc), top_takers_edge_bps: topN(takerAcc) };
  }

  // Competitor fingerprint: one tx that moves both the AMM and CLOB offers of the same pair.
  const arbTx = {}; let arbTxN = 0;
  for (const l of ledgers) for (const t of l.txs) {
    if (!t.amm || !t.ev) continue;
    for (const pid of Object.keys(t.amm)) if (t.ev.some((e) => e[0] === pid && (e[2] === "part" || e[2] === "fill"))) { arbTxN += 1; arbTx[t.a] = (arbTx[t.a] || 0) + 1; break; }
  }
  sum.amm_and_clob_in_one_tx = { txs: arbTxN, top_accounts: Object.entries(arbTx).sort((a, b) => b[1] - a[1]).slice(0, 5) };

  // ---- b. triangular / cross-issuer loops ----
  const cyc = cycles(cfg.pairs);
  const triStats = {}; for (const c of cyc) triStats[c.join(">")] = { ledgers_positive: 0, capturable: 0, best_quality: 0, median_quality: null, net_xrp_total: 0, capturable_net_xrp: 0, qs: [] };
  let prevTri = {};
  for (const l of ledgers) {
    const cur = {};
    for (const c of cyc) {
      const r = triangle(l, c, ctx);
      if (!r || r.quality === null) continue;
      const s = triStats[r.loop]; s.qs.push(r.quality); s.best_quality = Math.max(s.best_quality, r.quality);
      if (r.best && r.best.net_xrp > 0) cur[r.loop] = Object.assign(r.best, { L: l.L, rx: l.rx });
    }
    for (const [k, o] of Object.entries(prevTri)) {
      const s = triStats[k]; const n = cur[k]; const persisted = !!n && l.L === o.L + 1; const capt = persisted ? Math.min(o.net_xrp, n.net_xrp) : 0;
      s.ledgers_positive += 1; s.net_xrp_total += o.net_xrp; if (persisted) { s.capturable += 1; s.capturable_net_xrp += capt; }
      opps.push({ kind: "loop", L: o.L, ts: new Date(o.rx).toISOString(), loop: k, size_xrp: o.size_xrp, end_over_start: +o.end_over_start.toFixed(6), gross_xrp: +o.gross_xrp.toPrecision(6),
        fees: { network_xrp: NET_FEE_XRP, transfer_rates: ctx.tr, amm_fees: "inside path" }, net_xrp: +o.net_xrp.toPrecision(6), fillable_next_ledger: persisted, capturable_net_xrp: +capt.toPrecision(6) });
    }
    prevTri = cur;
  }
  for (const s of Object.values(triStats)) { const q = s.qs.sort((a, b) => a - b); s.median_quality = q.length ? q[Math.floor(q.length / 2)] : null; s.samples = q.length; delete s.qs; }
  sum.loops = triStats;

  // Auto-bridge: is RLUSD->XRP->USD.x better than the direct RLUSD/USD.x book? (100 RLUSD)
  const bridge = {};
  for (const usd of ["USD_BS", "USD_GH"]) {
    let better = 0; let n = 0;
    for (const l of ledgers) {
      const direct = swap(l, pairFor(cfg.pairs, "RLUSD", usd), "RLUSD", 100, { transferRate: ctx.tr });
      const leg1 = swap(l, pairFor(cfg.pairs, "RLUSD", "XRP"), "RLUSD", 100, { transferRate: ctx.tr });
      const leg2 = swap(l, pairFor(cfg.pairs, "XRP", usd), "XRP", leg1.out, { transferRate: ctx.tr });
      if (direct.unfilled > 1e-9 && leg2.unfilled > 1e-9) continue;
      n += 1; if (leg2.out > direct.out) better += 1;
    }
    bridge[`RLUSD->${usd}`] = { ledgers: n, bridged_via_xrp_better_pct: n ? +((better / n) * 100).toFixed(1) : null };
  }
  sum.auto_bridge = bridge;

  // ---- c. microstructure on XRP/RLUSD ----
  const P = "XRP/RLUSD";
  const mids = []; const ofi = []; const micro = [];
  for (const l of ledgers) {
    const bk = l.bk[P]; const t = top(l, P);
    if (!t || !t.mid) { mids.push(null); ofi.push(null); continue; }
    mids.push(t.mid);
    const d5 = (lv) => lv.slice(0, 5).reduce((s, x) => s + x[1], 0);
    ofi.push(d5(bk.b) - d5(bk.a));
    micro.push(t);
  }
  const fwd = (k) => { const x = []; const y = []; for (let i = 1; i + k < mids.length; i += 1) { if (mids[i] && mids[i - 1] && mids[i + k] && ofi[i] !== null && ofi[i - 1] !== null) { x.push((ofi[i] - ofi[i - 1])); y.push(Math.log(mids[i + k] / mids[i])); } } return { n: x.length, corr: pearson(x, y) }; };
  const lvl = (k) => { const x = []; const y = []; for (let i = 0; i + k < mids.length; i += 1) { if (mids[i] && mids[i + k] && ofi[i] !== null) { x.push(ofi[i]); y.push(Math.log(mids[i + k] / mids[i])); } } return { n: x.length, corr: pearson(x, y) }; };
  sum.order_flow_imbalance = { pair: P, delta_ofi_vs_fwd_return: { k1: fwd(1), k3: fwd(3), k10: fwd(10) }, depth_imbalance_vs_fwd_return: { k1: lvl(1), k3: lvl(3), k10: lvl(10) } };

  // queue depletion: best level >=50% consumed by fills in a ledger
  let qd = 0; let qdFollow = 0;
  for (let i = 1; i + 3 < ledgers.length; i += 1) {
    const prev = ledgers[i - 1].bk[P]; const l = ledgers[i];
    if (!prev || !prev.b.length || !prev.a.length) continue;
    for (const side of ["b", "a"]) {
      const lvl0 = prev[side][0]; let eaten = 0;
      for (const t of l.txs) for (const e of t.ev || []) if (e[0] === P && e[1] === side && (e[2] === "part" || e[2] === "fill") && Math.abs(e[5] - lvl0[0]) / lvl0[0] < 1e-6) eaten += e[7];
      if (eaten >= 0.5 * lvl0[1]) {
        qd += 1; const m0 = mids[i]; const m3 = mids[i + 3];
        if (m0 && m3 && ((side === "b" && m3 < m0) || (side === "a" && m3 > m0))) qdFollow += 1;
      }
    }
  }
  sum.queue_depletion = { pair: P, events: qd, price_moved_through_within_3_ledgers_pct: qd ? +((qdFollow / qd) * 100).toFixed(1) : null };

  // walls & pulls from L3 events
  const live = new Map(); const walls = []; const MINW = cfg.wallMinBase || 25000;
  for (let i = 0; i < ledgers.length; i += 1) {
    const l = ledgers[i]; const mid = mids[i];
    for (const t of l.txs) for (const e of t.ev || []) {
      if (e[0] !== P) continue;
      const [, side, op, acct, seq, px, sz, d, idx] = e;
      if (op === "new" && sz >= MINW && mid && Math.abs(px / mid - 1) < 0.01) live.set(idx, { side, acct, px, sz, L: l.L, filled: 0, dist_bps: ((px - mid) / mid) * 1e4 });
      const w = live.get(idx); if (!w) continue;
      if (op === "part") w.filled += d;
      if (op === "fill" || op === "cxl" || op === "rm") { if (op === "fill") w.filled += d; w.end = op; w.life = l.L - w.L; walls.push(w); live.delete(idx); }
    }
  }
  const pulled = walls.filter((w) => (w.end === "cxl" || w.end === "rm") && w.filled === 0);
  const flash = pulled.filter((w) => w.life <= 3);
  const byAcct = {}; for (const w of flash) byAcct[w.acct] = (byAcct[w.acct] || 0) + 1;
  sum.walls = { pair: P, min_size_base: MINW, placed_and_closed: walls.length, still_live: live.size, pulled_unfilled: pulled.length, flash_pulled_within_3_ledgers: flash.length,
    filled_any: walls.filter((w) => w.filled > 0).length, median_life_ledgers: walls.length ? walls.map((w) => w.life).sort((a, b) => a - b)[Math.floor(walls.length / 2)] : null,
    top_flash_accounts: Object.entries(byAcct).sort((a, b) => b[1] - a[1]).slice(0, 5) };
  // generic replace cadence: share of book changes that are owner cancels/replaces
  let n = { new: 0, cxl: 0, part: 0, fill: 0, rm: 0 };
  for (const l of ledgers) for (const t of l.txs) for (const e of t.ev || []) if (e[0] === P && n[e[2]] !== undefined) n[e[2]] += 1;
  sum.l3_event_counts = { pair: P, ...n, per_ledger_new: ledgers.length ? +(n.new / ledgers.length).toFixed(2) : null };

  // ---- d. CEX lead-lag + stale offers after CEX moves ----
  const cm = ledgers.map(cexMid);
  const am = ledgers.map((l) => ammPrice(l, P));
  const ret = (arr, i, k) => (arr[i] && arr[i + k] ? Math.log(arr[i + k] / arr[i]) : null);
  const ll = {};
  for (const k of [-3, -2, -1, 0, 1, 2, 3, 5]) {
    const x = []; const y = [];
    for (let i = 5; i + 6 < ledgers.length; i += 1) {
      const c = ret(cm, i - 1, 1); const dIdx = i + k; const d = dIdx >= 1 ? ret(mids, dIdx - 1, 1) : null;
      if (c !== null && d !== null) { x.push(c); y.push(d); }
    }
    ll[`dex_lag_${k}`] = pearson(x, y);
  }
  // basis-adjusted CEX vs DEX: rolling median ratio DEX mid / CEX mid
  const stale = []; const window = [];
  for (let i = 3; i < ledgers.length - 1; i += 1) {
    if (cm[i] && mids[i]) { window.push(mids[i] / cm[i]); if (window.length > 200) window.shift(); }
    if (window.length < 30 || !cm[i] || !cm[i - 3]) continue;
    const basis = [...window].sort((a, b) => a - b)[Math.floor(window.length / 2)];
    const mv = cm[i] / cm[i - 3] - 1;
    if (Math.abs(mv) < 0.0015) continue;
    const fair = cm[i] * basis; const bk = ledgers[i].bk[P];
    const lv = mv > 0 ? bk.a.filter(([px]) => px < fair * (1 - 0.0005)) : bk.b.filter(([px]) => px > fair * (1 + 0.0005));
    if (!lv.length) continue;
    const size = lv.reduce((s, x) => s + x[1], 0);
    const edgeQuote = lv.reduce((s, [px, sz]) => s + Math.abs(fair - px) * sz, 0);
    const nb = ledgers[i + 1].bk[P];
    const nextOk = ledgers[i + 1].L === ledgers[i].L + 1;
    const still = !nextOk ? [] : mv > 0 ? nb.a.filter(([px]) => px < fair * (1 - 0.0005)) : nb.b.filter(([px]) => px > fair * (1 + 0.0005));
    stale.push({ kind: "stale_vs_cex", L: ledgers[i].L, ts: new Date(ledgers[i].rx).toISOString(), cex_move_pct: +(mv * 100).toFixed(3), side_to_take: mv > 0 ? "asks" : "bids", size_base: +size.toFixed(2),
      edge_vs_cex_xrp: +(edgeQuote / fair).toFixed(4), fees: { network_xrp: NET_FEE_XRP, note: "exit/hedge cost not included; see backtest" }, fillable_next_ledger: still.length > 0 });
  }
  opps.push(...stale);
  sum.cex_lead_lag = { pair: P, corr_cex_return_vs_dex_return_at_lag_ledgers: ll, stale_after_cex_move: { events: stale.length, still_there_next_ledger: stale.filter((s) => s.fillable_next_ledger).length,
    median_size_base: stale.length ? stale.map((s) => s.size_base).sort((a, b) => a - b)[Math.floor(stale.length / 2)] : null, total_edge_vs_cex_xrp: +stale.reduce((s, x) => s + x.edge_vs_cex_xrp, 0).toFixed(3) } };
  sum.cex_coverage_pct = ledgers.length ? +((cm.filter(Boolean).length / ledgers.length) * 100).toFixed(1) : 0;
  return { opps, summary: sum };
}

module.exports = { detectAll, ammClobArb, triangle, cycles, runLoop, pearson, NET_FEE_XRP };
