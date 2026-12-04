"use strict";

/**
 * Execution model through XRPL liquidity for one pair in one recorded ledger state:
 * CLOB levels (aggregated, funded) + the pair's AMM, consumed best-rate-first the way the payment
 * engine does (AMM used only while its marginal rate beats the next CLOB level). Issuer TransferRate is
 * charged on the IOU we SEND (conservative). Pure; no network.
 */

/** pairs: [{id, base, quote}] with asset ids "XRP" | "RLUSD" | "USD_BS" | "USD_GH" */
function swap(led, pair, inAsset, amountIn, opts) {
  const o = opts || {};
  const tr = (o.transferRate && o.transferRate[inAsset]) || 1;
  const book = led.bk[pair.id] || { a: [], b: [] };
  const amm = o.noAmm ? null : (led.amm && led.amm[pair.id]);
  const sellingBase = inAsset === pair.base;
  const levels = o.noClob ? [] : (sellingBase ? book.b.map(([px, sz]) => ({ rate: px, cap: sz })) : book.a.map(([px, sz]) => ({ rate: 1 / px, cap: sz * px })));
  let In = 0; let Out = 0; const f = amm ? amm[2] / 100000 : 0;
  if (amm && amm[0] > 0 && amm[1] > 0) { In = sellingBase ? amm[0] : amm[1]; Out = sellingBase ? amm[1] : amm[0]; }
  let rem = amountIn / tr; let out = 0; let li = 0; let ammIn = 0; let clobIn = 0;
  for (let guard = 0; rem > 1e-12 && guard < 10000; guard += 1) {
    const rc = li < levels.length ? levels[li].rate : 0;
    const ramm = In > 0 ? (Out * (1 - f)) / In : 0;
    if (ramm > rc && ramm > 0) {
      let dx = rc > 0 ? (Math.sqrt((Out * In * (1 - f)) / rc) - In) / (1 - f) : rem;
      dx = Math.min(Math.max(dx, 0), rem);
      if (dx <= 1e-12) { if (li < levels.length) { /* tie: fall through to CLOB */ } else break; }
      else {
        const dy = (Out * dx * (1 - f)) / (In + dx * (1 - f));
        In += dx; Out -= dy; out += dy; rem -= dx; ammIn += dx;
        continue;
      }
    }
    if (li >= levels.length) break;
    const take = Math.min(rem, levels[li].cap);
    out += take * levels[li].rate; rem -= take; clobIn += take; levels[li].cap -= take;
    if (levels[li].cap <= 1e-12) li += 1;
  }
  return { out, unfilled: rem * tr, ammIn, clobIn, filled: amountIn - rem * tr };
}

/** Value of `amount` of `asset` in XRP using the XRP/asset AMM or CLOB mid. */
function xrpPrice(led, asset, pairs) {
  if (asset === "XRP") return 1;
  const p = pairs.find((x) => x.base === "XRP" && x.quote === asset);
  if (!p) return null;
  const a = led.amm && led.amm[p.id];
  const b = led.bk[p.id];
  const mid = b && b.b.length && b.a.length ? (b.b[0][0] + b.a[0][0]) / 2 : null;
  // asset per XRP; prefer the deeper AMM price for XRP/RLUSD, CLOB mid otherwise.
  const px = a && a[0] > 1000 ? a[1] / a[0] : mid || (a && a[0] > 0 ? a[1] / a[0] : null);
  return px ? 1 / px : null; // XRP per 1 unit of asset
}

module.exports = { swap, xrpPrice };
