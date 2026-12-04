"use strict";

/** Load recorded alpha data into a ledger-ordered array: [{L, ct, rx, bk, amm, cex, txs}]. Read-only. */

const path = require("node:path");
const { readAll } = require("./store");
const C = require("./config");

function loadLedgers(opts) {
  const o = opts || {};
  const dir = o.dir || path.join(C.DATA_DIR, "raw");
  const sinceMs = o.sinceMs || 0;
  const untilMs = o.untilMs || Infinity;
  const leds = new Map();
  const txs = new Map();
  let meta = null;
  const gaps = [];
  readAll(dir, "rec", (r) => {
    if (r.t === "meta") { if (!meta) meta = r; else meta = Object.assign({}, meta, { issuers: r.issuers }); }
    else if (r.t === "led") { if (r.rx >= sinceMs && r.rx <= untilMs) leds.set(r.L, r); }
    else if (r.t === "tx") { (txs.get(r.L) || txs.set(r.L, []).get(r.L)).push(r); }
    else if (r.t === "gap") gaps.push(r);
  });
  const out = [...leds.values()].sort((a, b) => a.L - b.L);
  const minSize = o.minLevelBase || { XRP: 1, other: 0.01 };
  for (const l of out) {
    l.txs = txs.get(l.L) || [];
    // Dust levels (e.g. 0.000024 XRP) can sit "through" the book; nobody can trade size there. Drop them.
    for (const [pid, bk] of Object.entries(l.bk || {})) {
      const m = pid.startsWith("XRP/") ? minSize.XRP : minSize.other;
      bk.b = bk.b.filter((x) => x[1] >= m); bk.a = bk.a.filter((x) => x[1] >= m);
    }
  }
  return { ledgers: out, meta, gaps };
}

/** Best bid/ask/mid of a pair in one ledger record (CLOB only). */
function top(led, pairId) {
  const b = led.bk[pairId];
  if (!b) return null;
  const bid = b.b.length ? b.b[0][0] : null;
  const ask = b.a.length ? b.a[0][0] : null;
  return { bid, ask, mid: bid && ask ? (bid + ask) / 2 : null };
}
function ammPrice(led, pairId) { const a = led.amm && led.amm[pairId]; return a && a[0] > 0 ? a[1] / a[0] : null; }
function cexMid(led) {
  const c = led.cex || {};
  const v = [c.cbw, c.cb, c.kr].find((x) => x && x[0] > 0 && x[2] <= 15000);
  if (!v) return null;
  return (v[0] + v[1]) / 2;
}

module.exports = { loadLedgers, top, ammPrice, cexMid };
