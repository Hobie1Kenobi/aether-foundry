"use strict";

/**
 * Foundry route optimizer: pure model (no network). For a pair A->B and a size, enumerate candidate routes over the live
 * L2 books + AMM pools of the 10 bridge-scanner pairs, price each with liquidity.swap (CLOB levels + AMM best-rate,
 * TransferRate on every IOU sent into a hop, AMM trading fee inside the pool math, 12-drop network fee), try 2-3-way
 * splits, apply learned calibration factors (simulated / predicted, per route class), and rank.
 *
 * Route kinds:
 *   direct      1 hop A/B, CLOB only          amm     1 hop A/B, AMM only        book    1 hop A/B, CLOB + AMM (engine default)
 *   via:M       2 hops A/M, M/B (each CLOB + AMM), M in XRP/RLUSD/USD_BS/USD_GH/EUR_GH
 *   via:M1>M2   3 hops
 *   split:[r1+r2(+r3)]  amount divided across routes that share no book (grid search, step 10%)
 */

const { swap, xrpPrice } = require("../liquidity");

const ASSETS = ["XRP", "RLUSD", "USD_BS", "USD_GH", "EUR_GH"];
const IOUS = ["RLUSD", "USD_BS", "USD_GH", "EUR_GH"];
const NET_FEE_XRP = 12e-6;
const SIZES = [25, 75, 250];
const XRP_RLUSD_SIZES = [25, 75, 250, 1000];

function findPair(pairs, a, b) { return pairs.find((x) => (x.base === a && x.quote === b) || (x.base === b && x.quote === a)) || null; }
function sigf(x, n) { return x === null || x === undefined || !Number.isFinite(x) ? null : Number(x.toPrecision(n || 7)); }

/** XRP value of 1 unit of asset (XRP/asset AMM for deep pools, CLOB mid otherwise). */
function xrpPer(led, pairs, asset) { return xrpPrice(led, asset, pairs); }

/** One route definition: { kind, hops: [{a, b, mode}] }. */
function enumerate(A, B, pairs, opts) {
  const o = opts || {};
  const out = [];
  if (findPair(pairs, A, B)) {
    out.push({ kind: "direct", hops: [{ a: A, b: B, mode: "clob" }] });
    out.push({ kind: "amm", hops: [{ a: A, b: B, mode: "amm" }] });
    out.push({ kind: "book", hops: [{ a: A, b: B, mode: "both" }] });
  }
  const mids = (o.intermediates || ASSETS).filter((m) => m !== A && m !== B);
  for (const M of mids) if (findPair(pairs, A, M) && findPair(pairs, M, B)) out.push({ kind: `via:${M}`, hops: [{ a: A, b: M, mode: "both" }, { a: M, b: B, mode: "both" }] });
  if (o.maxHops === undefined || o.maxHops >= 3) {
    for (const M1 of mids) for (const M2 of mids) {
      if (M1 === M2) continue;
      if (findPair(pairs, A, M1) && findPair(pairs, M1, M2) && findPair(pairs, M2, B)) out.push({ kind: `via:${M1}>${M2}`, hops: [{ a: A, b: M1, mode: "both" }, { a: M1, b: M2, mode: "both" }, { a: M2, b: B, mode: "both" }] });
    }
  }
  return out;
}

function booksOf(route, pairs) { return route.hops.map((h) => findPair(pairs, h.a, h.b).id); }

/** Price one route for `amtIn` units of A. Returns {out, filled, bottleneck} or null if it can't fill. */
function priceRoute(led, pairs, tr, route, amtIn) {
  let amt = amtIn;
  for (const h of route.hops) {
    const p = findPair(pairs, h.a, h.b);
    const s = swap(led, p, h.a, amt, { transferRate: tr, noAmm: h.mode === "clob", noClob: h.mode === "amm" });
    if (!(s.out > 0) || s.unfilled > amt * 1e-9) return null;
    amt = s.out;
  }
  return { out: amt };
}

/** Grid-search split of amtIn across 2-3 routes that share no book (independent liquidity). */
function bestSplit(led, pairs, tr, routes, amtIn, step) {
  const st = step || 0.1;
  const n = routes.length;
  let best = null;
  const evalFr = (fr) => {
    let out = 0;
    for (let i = 0; i < n; i += 1) {
      if (fr[i] <= 1e-9) continue;
      const r = priceRoute(led, pairs, tr, routes[i], amtIn * fr[i]);
      if (!r) return null;
      out += r.out;
    }
    return out;
  };
  const K = Math.round(1 / st);
  if (n === 2) {
    for (let i = 1; i < K; i += 1) { const fr = [i / K, 1 - i / K]; const v = evalFr(fr); if (v !== null && (!best || v > best.out)) best = { out: v, fr }; }
  } else if (n === 3) {
    for (let i = 1; i < K; i += 1) for (let j = 1; i + j < K; j += 1) { const fr = [i / K, j / K, (K - i - j) / K]; const v = evalFr(fr); if (v !== null && (!best || v > best.out)) best = { out: v, fr }; }
  }
  return best;
}

/** Calibration key: route class used to learn simulated/predicted bias. */
function calKey(A, B, kind) {
  return `${A}>${B}|${kind}`;
}
function calClass(A, B, kind) {
  const k = kind.startsWith("split:") ? "split" : kind.startsWith("via:") && kind.split(">").length > 1 ? "via3" : kind;
  return `${A}>${B}|${k}`;
}

/**
 * Rank all candidate routes for A->B at `sizeXrp` XRP-equivalent.
 * cal: { [calKey]: { factor, n } } learned from simulate (factor = simulated/predicted delivered).
 */
function rank(led, pairs, tr, A, B, sizeXrp, opts) {
  const o = opts || {};
  const pxA = xrpPer(led, pairs, A); if (!pxA) return null;
  const amtIn = sizeXrp / pxA;
  const routes = enumerate(A, B, pairs, o);
  const priced = [];
  for (const r of routes) {
    const p = priceRoute(led, pairs, tr, r, amtIn);
    if (!p) continue;
    priced.push(Object.assign({}, r, { out: p.out, books: booksOf(r, pairs) }));
  }
  // splits across the top distinct-book routes
  const singles = priced.slice().sort((x, y) => y.out - x.out);
  const cands = singles.filter((r) => r.kind !== "direct" && r.kind !== "amm").slice(0, 4);
  const bookR = singles.find((r) => r.kind === "book"); // the direct book is the classic split partner: always try it
  if (bookR && !cands.includes(bookR)) cands.push(bookR);
  for (let i = 0; i < cands.length; i += 1) for (let j = i + 1; j < cands.length; j += 1) {
    const s = new Set(cands[i].books); if (cands[j].books.some((b) => s.has(b))) continue;
    const sp = bestSplit(led, pairs, tr, [cands[i], cands[j]], amtIn, o.splitStep);
    if (sp) priced.push({ kind: `split:${cands[i].kind}+${cands[j].kind}`, parts: [cands[i], cands[j]].map((c, k) => ({ kind: c.kind, frac: sp.fr[k] })), out: sp.out, books: [...cands[i].books, ...cands[j].books] });
    for (let k = j + 1; k < cands.length; k += 1) {
      const s2 = new Set([...cands[i].books, ...cands[j].books]); if (cands[k].books.some((b) => s2.has(b))) continue;
      const sp3 = bestSplit(led, pairs, tr, [cands[i], cands[j], cands[k]], amtIn, o.splitStep || 0.1);
      if (sp3) priced.push({ kind: `split:${cands[i].kind}+${cands[j].kind}+${cands[k].kind}`, parts: [cands[i], cands[j], cands[k]].map((c, q) => ({ kind: c.kind, frac: sp3.fr[q] })), out: sp3.out, books: [...cands[i].books, ...cands[j].books, ...cands[k].books] });
    }
  }
  const cal = o.cal || {};
  const pxB = xrpPer(led, pairs, B);
  for (const r of priced) {
    const c = cal[calKey(A, B, r.kind)];
    r.factor = c && c.n >= 3 ? c.factor : 1;
    r.out_adj = r.out * r.factor;
    r.net_xrp_out = pxB ? r.out_adj * pxB - NET_FEE_XRP : null;
  }
  // best output first; exact ties go to the simpler route (fewer hops, no split), then book > direct > amm (same tx)
  const simp = (r) => (r.parts ? 10 : 0) + (r.hops ? r.hops.length : 1) + ({ book: 0, direct: 0.1, amm: 0.2 }[r.kind] || 0);
  priced.sort((x, y) => (Math.abs(y.out_adj / x.out_adj - 1) > 1e-9 ? y.out_adj - x.out_adj : simp(x) - simp(y)));
  const book = priced.find((r) => r.kind === "book");
  const direct = priced.find((r) => r.kind === "direct");
  const best = priced[0] || null;
  return {
    A, B, size_xrp: sizeXrp, amt_in: amtIn, n_routes: priced.length,
    best: best ? { kind: best.kind, out: best.out_adj, parts: best.parts } : null,
    top: priced.slice(0, 5).map((r) => ({ kind: r.kind, out: sigf(r.out_adj), raw: sigf(r.out), factor: sigf(r.factor, 4), parts: r.parts && r.parts.map((p) => [p.kind, p.frac]) })),
    best_vs_book_bps: best && book ? sigf((best.out_adj / book.out_adj - 1) * 1e4, 4) : null,
    best_vs_direct_bps: best && direct ? sigf((best.out_adj / direct.out_adj - 1) * 1e4, 4) : null,
    loss_vs_fair_bps: best && pxA && pxB ? sigf(((best.out_adj * pxB) / sizeXrp - 1) * 1e4, 4) : null,
    _routes: priced,
  };
}

function combos(pairs) {
  const out = [];
  for (const A of IOUS) for (const B of IOUS) if (A !== B) for (const s of SIZES) out.push({ A, B, size: s });
  for (const [A, B] of [["XRP", "RLUSD"], ["RLUSD", "XRP"]]) for (const s of XRP_RLUSD_SIZES) out.push({ A, B, size: s });
  return out.filter((c) => enumerate(c.A, c.B, pairs).length);
}

/** Update the calibration table with one (predicted, simulated) observation. EMA on the ratio, bounded. */
function calibrate(cal, key, predicted, simulated, alpha) {
  if (!(predicted > 0) || !(simulated > 0)) return cal;
  const ratio = simulated / predicted;
  if (ratio < 0.5 || ratio > 1.5) return cal; // outlier (book moved / tainted); don't learn
  const a = alpha || 0.2;
  const c = cal[key] || { factor: 1, n: 0, abs_err_bps: [] };
  c.factor = c.n === 0 ? ratio : (1 - a) * c.factor + a * ratio;
  c.n += 1;
  c.abs_err_bps = (c.abs_err_bps || []).concat([Math.abs(ratio - 1) * 1e4]).slice(-50);
  c.last_ratio = ratio;
  cal[key] = c;
  return cal;
}

module.exports = { enumerate, priceRoute, bestSplit, rank, combos, calibrate, calKey, calClass, xrpPer, findPair, ASSETS, IOUS, SIZES, XRP_RLUSD_SIZES, NET_FEE_XRP };
