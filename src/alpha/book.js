"use strict";

/**
 * L3 order book state for one pair (individual offers keyed by ledger index) plus pure helpers to
 * turn rippled offers / transaction metadata into book changes. Price = quote per 1 base.
 *   ask offer: owner sells base (TakerGets=base, TakerPays=quote); price = pays/gets; size = gets (base)
 *   bid offer: owner buys base  (TakerGets=quote, TakerPays=base); price = gets/pays; size = pays (base)
 */

const { amountKey, amountValue } = require("./config");

const sig = (x, d = 7) => (x === 0 || !Number.isFinite(x) ? x : Number(x.toPrecision(d)));

/** side of an offer for a pair given its TakerGets/TakerPays, or null if not this pair. */
function offerSide(pair, gets, pays) {
  const g = amountKey(gets); const p = amountKey(pays);
  if (g === pair.baseKey && p === pair.quoteKey) return "a";
  if (g === pair.quoteKey && p === pair.baseKey) return "b";
  return null;
}

function offerPriceSize(side, gets, pays) {
  const g = amountValue(gets); const p = amountValue(pays);
  if (!(g > 0) || !(p > 0)) return null;
  return side === "a" ? { px: p / g, sz: g } : { px: g / p, sz: p };
}

class L3Book {
  constructor(pair) { this.pair = pair; this.offers = new Map(); this.snapLedger = 0; }

  /** Replace state from book_offers results (funded amounts honoured). */
  loadSnapshot(askOffers, bidOffers, ledger) {
    this.offers.clear();
    const add = (o, side) => {
      const full = offerPriceSize(side, o.TakerGets, o.TakerPays);
      if (!full) return;
      let sz = full.sz;
      if (o.taker_gets_funded !== undefined) {
        const fg = amountValue(o.taker_gets_funded);
        const funded = side === "a" ? fg : (o.taker_pays_funded !== undefined ? amountValue(o.taker_pays_funded) : fg / full.px);
        sz = Math.min(sz, funded);
      }
      if (!(sz > 0)) return;
      this.offers.set(o.index, { s: side, px: full.px, sz, full: full.sz, acct: o.Account, seq: o.Sequence, exp: o.Expiration || 0, L: ledger });
    };
    for (const o of askOffers || []) add(o, "a");
    for (const o of bidOffers || []) add(o, "b");
    this.snapLedger = ledger;
  }

  /** Apply one parsed offer event (from parseOfferEvents). */
  apply(ev) {
    if (ev.op === "new") this.offers.set(ev.idx, { s: ev.s, px: ev.px, sz: ev.sz, full: ev.sz, acct: ev.acct, seq: ev.seq, exp: ev.exp || 0, L: ev.L });
    else if (ev.op === "part" || ev.op === "mod") {
      const o = this.offers.get(ev.idx);
      if (o) { o.sz = ev.sz; o.px = ev.px || o.px; } else this.offers.set(ev.idx, { s: ev.s, px: ev.px, sz: ev.sz, full: ev.sz, acct: ev.acct, seq: ev.seq, exp: 0, L: ev.L });
    } else this.offers.delete(ev.idx);
  }

  /** Aggregated L2 levels best-first: [[price, size_base, n_offers], ...]. */
  levels(side, n, nowRipple) {
    const m = new Map();
    for (const o of this.offers.values()) {
      if (o.s !== side || !(o.sz > 0)) continue;
      if (o.exp && nowRipple && o.exp <= nowRipple) continue;
      const k = sig(o.px, 6);
      const cur = m.get(k) || [k, 0, 0];
      cur[1] += o.sz; cur[2] += 1; m.set(k, cur);
    }
    const out = [...m.values()].sort((x, y) => (side === "a" ? x[0] - y[0] : y[0] - x[0]));
    return out.slice(0, n || out.length).map((l) => [l[0], sig(l[1], 8), l[2]]);
  }
}

/**
 * Parse transaction metadata into offer events for the given pairs.
 * op: new | part (partially consumed) | fill (fully consumed) | cxl (owner cancelled/replaced) | rm (removed: unfunded/expired) | mod
 * Each event: { p: pairId, s, op, idx, acct, seq, px, sz (remaining base), d (base consumed, for part/fill) }
 */
function parseOfferEvents(tx, meta, pairs, ledger) {
  const out = [];
  if (!meta || !meta.AffectedNodes) return out;
  const txAcct = tx.Account;
  for (const n of meta.AffectedNodes) {
    const kind = n.CreatedNode ? "c" : n.ModifiedNode ? "m" : n.DeletedNode ? "d" : null;
    const v = n.CreatedNode || n.ModifiedNode || n.DeletedNode;
    if (!v || v.LedgerEntryType !== "Offer") continue;
    const f = v.NewFields || v.FinalFields || {};
    const prev = v.PreviousFields || {};
    if (!f.TakerGets || !f.TakerPays) continue;
    for (const pair of pairs) {
      const s = offerSide(pair, f.TakerGets, f.TakerPays);
      if (!s) continue;
      const ps = offerPriceSize(s, f.TakerGets, f.TakerPays);
      const prevPs = prev.TakerGets && prev.TakerPays ? offerPriceSize(s, prev.TakerGets, prev.TakerPays) : null;
      const base = { p: pair.id, s, idx: v.LedgerIndex, acct: f.Account, seq: f.Sequence, L: ledger };
      if (kind === "c") out.push(Object.assign(base, { op: "new", px: ps && ps.px, sz: ps ? ps.sz : 0, exp: f.Expiration || 0 }));
      else if (kind === "m") {
        if (prevPs) out.push(Object.assign(base, { op: "part", px: ps ? ps.px : prevPs.px, sz: ps ? ps.sz : 0, d: prevPs.sz - (ps ? ps.sz : 0) }));
      } else {
        const px = prevPs ? prevPs.px : ps && ps.px;
        if (prevPs) out.push(Object.assign(base, { op: "fill", px, sz: 0, d: prevPs.sz - (ps ? ps.sz : 0) }));
        else if (txAcct === f.Account) out.push(Object.assign(base, { op: "cxl", px, sz: 0, was: ps ? ps.sz : 0 }));
        else out.push(Object.assign(base, { op: "rm", px, sz: 0, was: ps ? ps.sz : 0 }));
      }
    }
  }
  return out;
}

/**
 * AMM pool balance changes from metadata: returns {ammAccount: {assetKey: newBalance}}.
 * XRP from the AMM AccountRoot Balance; IOUs from RippleState lines (Balance is from the low side).
 */
function parseAmmBalances(meta, ammAccounts) {
  const out = {};
  if (!meta || !meta.AffectedNodes) return out;
  for (const n of meta.AffectedNodes) {
    const v = n.ModifiedNode || n.CreatedNode;
    if (!v) continue;
    const f = v.FinalFields || v.NewFields || {};
    if (v.LedgerEntryType === "AccountRoot" && ammAccounts.has(f.Account) && f.Balance !== undefined) {
      (out[f.Account] = out[f.Account] || {}).XRP = Number(f.Balance) / 1e6;
    } else if (v.LedgerEntryType === "RippleState" && f.Balance && f.HighLimit && f.LowLimit) {
      const lo = f.LowLimit.issuer; const hi = f.HighLimit.issuer;
      const bal = Number(f.Balance.value);
      if (ammAccounts.has(lo)) (out[lo] = out[lo] || {})[`${f.Balance.currency}.${hi}`] = bal;
      else if (ammAccounts.has(hi)) (out[hi] = out[hi] || {})[`${f.Balance.currency}.${lo}`] = -bal;
    } else if (v.LedgerEntryType === "AMM" && f.Account && ammAccounts.has(f.Account) && f.TradingFee !== undefined) {
      (out[f.Account] = out[f.Account] || {}).__fee = f.TradingFee;
    }
  }
  return out;
}

module.exports = { L3Book, parseOfferEvents, parseAmmBalances, offerSide, offerPriceSize, sig };
