"use strict";

/**
 * Router verification over mainnet `simulate` (UNSIGNED tx_json, applied to a scratch view and discarded) plus
 * ripple_path_find for comparison. Reuses the simulate desk's Rpc, guards (assertSafe: no sign/submit, no keys or
 * signature fields, simulate only accepts unsigned Payment/OfferCreate tx_json) and parsing helpers.
 */

const C = require("../config");
const S = require("../simulate");

const TF_PARTIAL = S.TF_PARTIAL;
const TF_NO_DIRECT = S.TF_NO_DIRECT;
const step = (k) => (k === "XRP" ? { currency: "XRP", type: 16 } : { currency: C.ASSETS[k].currency, issuer: C.ASSETS[k].issuer, type: 48 });
const fmt = (v) => String(Number(Number(v).toPrecision(9)));
function amount(k, v) { return k === "XRP" ? String(Math.floor(v * 1e6)) : { currency: C.ASSETS[k].currency, issuer: C.ASSETS[k].issuer, value: fmt(v) }; }

/** Paths for one route kind (no Paths = the engine's default path: direct book + AMM). */
function pathsFor(kind, B) {
  if (kind === "direct" || kind === "amm" || kind === "book") return { paths: null, noDirect: false };
  if (kind.startsWith("via:")) {
    const mids = kind.slice(4).split(">");
    const p = mids.map(step); if (B !== "XRP") p.push(step(B));
    return { paths: [p], noDirect: true };
  }
  if (kind.startsWith("split:")) {
    const parts = kind.slice(6).split("+");
    const paths = []; let useDefault = false;
    for (const k of parts) { const r = pathsFor(k, B); if (r.paths) paths.push(...r.paths); else useDefault = true; }
    return { paths: paths.length ? paths : null, noDirect: !useDefault };
  }
  return { paths: null, noDirect: false };
}

/** Unsigned Payment for a route. Partial payment, SendMax = amtIn of A, Amount = 1.5 x predicted out (so SendMax binds). */
function buildTx(o) {
  const { paths, noDirect } = pathsFor(o.kind, o.B);
  const tx = { TransactionType: "Payment", Fee: "12", Account: o.src, Destination: o.dst, Amount: amount(o.B, o.predOut * 1.5), SendMax: amount(o.A, o.amtIn), Flags: TF_PARTIAL | (noDirect ? TF_NO_DIRECT : 0) };
  if (paths) tx.Paths = paths;
  if (o.A === "XRP" && o.B === "XRP") throw new Error("XRP->XRP is not a route");
  return tx;
}

/** delivered / spent from a simulate result; handles XRP on either side (self-payments for XRP legs). */
function outcomeX(res, src, A, B) {
  const code = res && res.engine_result;
  const meta = res && res.meta;
  const delivered = S.deliveredOf(res);
  let spent = null;
  if (A === "XRP") { const d = S.xrpDelta(meta, src); if (d !== null) spent = -d - 12e-6 + (B === "XRP" ? 0 : 0); }
  else { const d = S.iouDelta(meta, src, C.ASSETS[A]); if (d !== null) spent = -d; }
  if (A === "XRP" && spent !== null && B !== "XRP") { /* self-payment: delivered IOU does not touch the XRP balance */ }
  const ok = code === "tesSUCCESS" && delivered > 0 && spent > 0;
  return { code: code || (res && res.error) || "no_result", ok, delivered, spent, rate: ok ? delivered / spent : null };
}

/** Accounts: IOU legs reuse the simulate desk's offer-free public accounts; XRP legs are self-payments. */
function accountsFor(ctx, A, B) {
  if (A === "XRP") { const a = ctx.dst[B]; return a ? { src: a, dst: a } : null; } // holds XRP, buys B with XRP (trustline to B)
  if (B === "XRP") { const a = ctx.src[A]; return a ? { src: a, dst: a } : null; } // holds A, sells it for XRP
  return ctx.src[A] && ctx.dst[B] ? { src: ctx.src[A], dst: ctx.dst[B] } : null;
}

/** Simulate one route; flags self-touch and absurd rates as tainted (not learned from). */
async function simulateRoute(rpc, ctx, o) {
  const acc = accountsFor(ctx, o.A, o.B); if (!acc) return { code: "no_accounts", ok: false };
  const tx = buildTx(Object.assign({}, o, acc));
  const res = await rpc.call("simulate", { tx_json: tx });
  const out = outcomeX(res, acc.src, o.A, o.B);
  out.ledger = res.ledger_index;
  const self = S.touchedOffers(res.meta, [acc.src, acc.dst]);
  if (out.ok && self > 0) { out.ok = false; out.tainted = "self_offer"; }
  if (out.ok && o.fairRate && Math.abs(out.rate / o.fairRate - 1) > 0.5) { out.ok = false; out.tainted = "rate_vs_fair>50%"; }
  return out;
}

/** ripple_path_find for the same delivery, then simulate its best alternative. */
async function pathfinderSim(rpc, ctx, o) {
  const acc = accountsFor(ctx, o.A, o.B); if (!acc) return { code: "no_accounts", ok: false };
  const dest = amount(o.B, o.predOut);
  const params = { source_account: acc.src, destination_account: acc.dst, destination_amount: dest };
  if (o.A !== "XRP") params.source_currencies = [{ currency: C.ASSETS[o.A].currency, issuer: C.ASSETS[o.A].issuer }];
  else params.source_currencies = [{ currency: "XRP" }];
  const r = await rpc.call("ripple_path_find", params);
  const alts = ((r && r.alternatives) || []).map((a) => ({ s: typeof a.source_amount === "object" ? Number(a.source_amount.value) : Number(a.source_amount) / 1e6, paths: a.paths_computed || [] })).filter((a) => a.s > 0).sort((x, y) => x.s - y.s);
  const alt = alts[0];
  if (!alt) return { code: "no_path", ok: false, pf_paths: null };
  const tx = { TransactionType: "Payment", Fee: "12", Account: acc.src, Destination: acc.dst, Amount: amount(o.B, o.predOut * 1.5), SendMax: amount(o.A, alt.s), Flags: TF_PARTIAL };
  if (alt.paths.length) tx.Paths = alt.paths;
  const res = await rpc.call("simulate", { tx_json: tx });
  const out = outcomeX(res, acc.src, o.A, o.B);
  out.pf_paths = S.describePaths(alt.paths); out.pf_source = alt.s;
  if (out.ok && S.touchedOffers(res.meta, [acc.src, acc.dst]) > 0) { out.ok = false; out.tainted = "self_offer"; }
  return out;
}

module.exports = { pathsFor, buildTx, outcomeX, accountsFor, simulateRoute, pathfinderSim, amount, step };
