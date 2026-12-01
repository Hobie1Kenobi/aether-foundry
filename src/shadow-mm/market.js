"use strict";

/**
 * Pure parsers for the mainnet XRP/RLUSD market: CLOB book_offers (both sides), the XRP/RLUSD AMM
 * (amm_info), and the AMM's post-trade price path from account_tx metadata. Price = RLUSD per XRP.
 */

const RIPPLE_EPOCH = 946684800;
const toRipple = (ms) => Math.floor(ms / 1000) - RIPPLE_EPOCH;
const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
const amt = (a) => (a && typeof a === "object" ? num(a.value) : num(a) / 1e6);

/**
 * Asks: offers whose owner SELLS XRP for RLUSD (taker_gets XRP). Bids: owner BUYS XRP with RLUSD.
 * Uses the funded amounts when the owner is partly unfunded; drops expired and empty offers.
 * Returns [[price, xrp], ...] best first.
 */
function parseBook(offers, side, nowRipple) {
  const out = [];
  for (const o of offers || []) {
    if (o.Expiration && nowRipple && o.Expiration <= nowRipple) continue;
    const gets = amt(o.taker_gets_funded !== undefined ? o.taker_gets_funded : o.TakerGets);
    const pays = amt(o.taker_pays_funded !== undefined ? o.taker_pays_funded : o.TakerPays);
    if (!(gets > 0) || !(pays > 0)) continue;
    if (side === "ask") out.push([pays / gets, gets]); // gets XRP, pays RLUSD
    else out.push([gets / pays, pays]); // gets RLUSD, pays XRP
  }
  out.sort((a, b) => (side === "ask" ? a[0] - b[0] : b[0] - a[0]));
  return out;
}

function parseAmm(amm) {
  if (!amm) return null;
  const xrp = amt(amm.amount);
  const rlusd = amt(amm.amount2);
  if (!(xrp > 0) || !(rlusd > 0)) return null;
  return { account: amm.account, xrp, rlusd, price: rlusd / xrp, fee: num(amm.trading_fee) / 100000 };
}

function depthWithin(levels, mid, bps, side) {
  const lim = side === "ask" ? mid * (1 + bps / 10000) : mid * (1 - bps / 10000);
  return levels.filter(([p]) => (side === "ask" ? p <= lim : p >= lim)).reduce((s, [, q]) => s + q, 0);
}

/** One market snapshot from the raw read results. */
function snapshot({ asks, bids, amm, ledger, nowMs }) {
  const a = parseAmm(amm);
  const bestAskClob = asks.length ? asks[0][0] : null;
  const bestBidClob = bids.length ? bids[0][0] : null;
  const ammAsk = a ? a.price / (1 - a.fee) : null;
  const ammBid = a ? a.price * (1 - a.fee) : null;
  const candA = [bestAskClob, ammAsk].filter((x) => x > 0);
  const candB = [bestBidClob, ammBid].filter((x) => x > 0);
  const bestAsk = candA.length ? Math.min(...candA) : null;
  const bestBid = candB.length ? Math.max(...candB) : null;
  const mid = bestAsk && bestBid ? (bestAsk + bestBid) / 2 : (a ? a.price : null);
  const r6 = (x) => (x === null || x === undefined ? null : +x.toFixed(6));
  return {
    ledger, ts: new Date(nowMs).toISOString(), ripple_time: toRipple(nowMs),
    mid: r6(mid), best_bid: r6(bestBid), best_ask: r6(bestAsk),
    spread_bps: mid && bestAsk && bestBid ? +(((bestAsk - bestBid) / mid) * 10000).toFixed(2) : null,
    clob: { best_bid: r6(bestBidClob), best_ask: r6(bestAskClob), bid_levels: bids.length, ask_levels: asks.length,
      bid_xrp_50bps: mid ? +depthWithin(bids, mid, 50, "bid").toFixed(2) : 0, ask_xrp_50bps: mid ? +depthWithin(asks, mid, 50, "ask").toFixed(2) : 0 },
    amm: a ? { price: r6(a.price), fee: a.fee, xrp: +a.xrp.toFixed(2), rlusd: +a.rlusd.toFixed(2) } : null,
  };
}

/**
 * AMM post-trade price path from account_tx rows of the AMM account (ascending). For each successful
 * tx, reads the AMM AccountRoot Balance and its RLUSD RippleState from metadata (carrying forward a
 * side that did not change). Only txs closing at or before `untilRipple` are kept (quote expiry).
 */
function ammPath(rows, ammAccount, currencyHex, startReserves, untilRipple) {
  let xrp = startReserves ? startReserves.xrp : null;
  let rlusd = startReserves ? startReserves.rlusd : null;
  const pts = [];
  for (const row of rows || []) {
    const tx = row.tx || row.tx_json || {};
    const meta = row.meta || {};
    const date = tx.date !== undefined ? tx.date : row.date;
    if (meta.TransactionResult !== "tesSUCCESS") continue;
    if (untilRipple !== undefined && untilRipple !== null && date > untilRipple) continue;
    for (const n of meta.AffectedNodes || []) {
      const v = n.ModifiedNode || n.CreatedNode || null;
      if (!v) continue;
      const f = v.FinalFields || v.NewFields || {};
      if (v.LedgerEntryType === "AccountRoot" && f.Account === ammAccount && f.Balance !== undefined) xrp = num(f.Balance) / 1e6;
      if (v.LedgerEntryType === "RippleState" && f.Balance && f.Balance.currency === currencyHex
        && ((f.HighLimit && f.HighLimit.issuer === ammAccount) || (f.LowLimit && f.LowLimit.issuer === ammAccount))) rlusd = Math.abs(num(f.Balance.value));
    }
    if (xrp > 0 && rlusd > 0) pts.push({ ledger: tx.ledger_index || row.ledger_index, date, price: rlusd / xrp, k: xrp * rlusd });
  }
  const prices = pts.map((p) => p.price);
  return { n: pts.length, min: prices.length ? Math.min(...prices) : null, max: prices.length ? Math.max(...prices) : null, points: pts };
}

module.exports = { parseBook, parseAmm, snapshot, ammPath, depthWithin, toRipple, RIPPLE_EPOCH };
