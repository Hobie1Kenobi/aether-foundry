"use strict";

/**
 * Bridge-route SIMULATION desk. MAINNET, NO SIGNING, NO SUBMIT.
 * Sends only: server_info, book_offers, account_offers, ripple_path_find, simulate (rippled 2.4+, applies an UNSIGNED tx to a temporary view
 * and discards it). Public hosts over 443 only. Any tx_json carrying a signature/key/blob, or any command containing
 * "submit"/"sign", is refused before it leaves the box. Accounts used are real public accounts picked from ledger data;
 * nothing is ever signed on their behalf, so nothing can move.
 *
 * Question: does explicitly forcing the XRP bridge give materially better fills than default pathfinding for IOU/IOU payments?
 * Variants, all as tfPartialPayment with the same SendMax (the amount ripple_path_find says delivers D), Amount = 1.5 x D:
 *   a  Paths = what ripple_path_find returned (default path allowed, as a normal client would submit)
 *   b  forced XRP bridge: Paths = [[XRP, B/issuer]] + tfNoRippleDirect (no direct book)
 *   c  default path only (no Paths): the direct IOU/IOU book + AMM
 *   d  bridge + default: Paths = [[XRP, B/issuer]] without tfNoRippleDirect (what a router that ADDS the bridge would do)
 */

const fs = require("node:fs");
const path = require("node:path");
const C = require("./config");

const ALLOWED_HOSTS = Object.freeze(["xrplcluster.com", "s2.ripple.com", "s1.ripple.com"]);
const ALLOWED_METHODS = Object.freeze(["server_info", "book_offers", "account_offers", "account_lines", "account_tx", "ripple_path_find", "simulate"]);
const FORBIDDEN_KEY = /^(secret|seed|seed_hex|passphrase|key_type|tx_blob|private_key|offline|signers?|txnsignature|signingpubkey|signature|masterkey|master_key)$/i;
const TF_PARTIAL = 0x00020000;
const TF_NO_DIRECT = 0x00010000;
const SIZES = [25, 75, 250];
const IOU_KEYS = ["RLUSD", "USD_BS", "USD_GH", "EUR_GH"];
const VARIANTS = ["a", "b", "c", "d"];

function assertSafe(method, params) {
  if (!ALLOWED_METHODS.includes(method) || /submit|sign/i.test(method)) throw new Error(`simulate desk: method "${method}" refused (no signing, no submit)`);
  const walk = (v) => {
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if (FORBIDDEN_KEY.test(k)) throw new Error(`simulate desk: param "${k}" refused (no keys, no signatures)`);
      walk(x);
    }
  };
  walk(params);
  if (method === "simulate") {
    const tx = params && params.tx_json;
    if (!tx || typeof tx !== "object" || params.binary === true || params.tx_blob) throw new Error("simulate desk: simulate needs unsigned tx_json (no blob)");
    if (!["Payment", "OfferCreate"].includes(tx.TransactionType)) throw new Error("simulate desk: only Payment / OfferCreate");
  }
}
function assertHost(h) { if (!ALLOWED_HOSTS.includes(h)) throw new Error(`simulate desk: host ${h} not approved`); return h; }

/** Throttled JSON-RPC over HTTPS:443 with one-call-at-a-time pacing and host failover. */
class Rpc {
  constructor(opts) {
    const o = opts || {};
    this.hosts = (o.hosts || ["s2.ripple.com", "s1.ripple.com", "xrplcluster.com"]).map(assertHost);
    this.hostIdx = 0; this.gapMs = o.gapMs === undefined ? 400 : o.gapMs; this.last = 0; this.fetch = o.fetch || globalThis.fetch; this.calls = 0; this.errors = 0;
    this.timeoutMs = o.timeoutMs || 12000;
  }
  get host() { return this.hosts[this.hostIdx % this.hosts.length]; }
  rotate() { this.hostIdx += 1; }
  async call(method, params) {
    assertSafe(method, params);
    const wait = this.last + this.gapMs - Date.now(); if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.last = Date.now(); this.calls += 1;
    const res = await this.fetch(`https://${this.host}/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ method, params: [params || {}] }), signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) { this.errors += 1; throw Object.assign(new Error(`${method} http ${res.status} @${this.host}`), { http: res.status }); }
    const j = await res.json(); const r = j.result || {};
    if (r.status === "error" && !(method === "simulate" && r.engine_result)) { this.errors += 1; throw Object.assign(new Error(`${method}: ${r.error} ${r.error_message || ""}`.trim()), { rpcError: r.error }); }
    return r;
  }
}

// ---------- pure parsing ----------
function amtValue(a) { return a === undefined || a === null ? null : typeof a === "string" ? Number(a) / 1e6 : Number(a.value); }
function sameAsset(a, asset) { return a && typeof a === "object" && a.currency === asset.currency && a.issuer === asset.issuer; }

/** Delivered amount from a simulate result (meta.delivered_amount; falls back to DeliveredAmount). Number in units of the asset. */
function deliveredOf(res) {
  const m = res && res.meta; if (!m) return null;
  const d = m.delivered_amount !== undefined ? m.delivered_amount : m.DeliveredAmount;
  return d === undefined || d === "unavailable" ? null : amtValue(d);
}

/** Net change of `account`'s balance in IOU `asset` from RippleState nodes (positive = account gained). */
function iouDelta(meta, account, asset) {
  let delta = 0; let seen = false;
  for (const n of (meta && meta.AffectedNodes) || []) {
    const k = n.ModifiedNode || n.CreatedNode || n.DeletedNode; if (!k || k.LedgerEntryType !== "RippleState") continue;
    const f = k.FinalFields || k.NewFields || {}; const pf = k.PreviousFields || {};
    const lo = f.LowLimit || {}; const hi = f.HighLimit || {};
    if (!f.Balance || f.Balance.currency !== asset.currency) continue;
    const isLow = lo.issuer === account; const isHigh = hi.issuer === account;
    if (!isLow && !isHigh) continue;
    const counter = isLow ? hi.issuer : lo.issuer; if (counter !== asset.issuer) continue; // only the line with the asset's issuer
    const after = Number(f.Balance.value); const before = pf.Balance ? Number(pf.Balance.value) : (n.CreatedNode ? 0 : after);
    if (pf.Balance === undefined && !n.CreatedNode && !n.DeletedNode) continue;
    // RippleState Balance is from the LOW account's point of view.
    const d = (after - before) * (isLow ? 1 : -1);
    delta += d; seen = true;
  }
  return seen ? delta : null;
}
function xrpDelta(meta, account) {
  for (const n of (meta && meta.AffectedNodes) || []) {
    const k = n.ModifiedNode; if (!k || k.LedgerEntryType !== "AccountRoot" || !k.FinalFields || k.FinalFields.Account !== account || !k.PreviousFields || k.PreviousFields.Balance === undefined) continue;
    return (Number(k.FinalFields.Balance) - Number(k.PreviousFields.Balance)) / 1e6;
  }
  return null;
}

/** One variant outcome from a simulate result. spent = amount of A that left the source (positive). */
function outcome(res, src, assetA) {
  const code = res && res.engine_result;
  const delivered = deliveredOf(res); const dl = iouDelta(res && res.meta, src, assetA);
  const spent = dl === null ? null : -dl;
  const ok = code === "tesSUCCESS" && delivered !== null && delivered > 0 && spent !== null && spent > 0;
  return { code: code || (res && res.error) || "no_result", ok, delivered, spent, rate: ok ? delivered / spent : null };
}
/** Offer nodes owned by any of `accounts` that the simulated tx consumed or modified (a self-trade would distort the fill). */
function touchedOffers(meta, accounts) {
  const set = new Set(accounts); let n = 0;
  for (const a of (meta && meta.AffectedNodes) || []) {
    const k = a.ModifiedNode || a.DeletedNode || a.CreatedNode; if (!k || k.LedgerEntryType !== "Offer") continue;
    const f = k.FinalFields || k.NewFields || {}; if (set.has(f.Account)) n += 1;
  }
  return n;
}
function bps(x, base) { return x && base ? Number(((x / base - 1) * 1e4).toFixed(2)) : null; }
function median(a) { const v = a.filter((x) => x !== null && Number.isFinite(x)).sort((x, y) => x - y); if (!v.length) return null; const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; }

/** Pick the cheapest alternative (lowest source amount in A) from a ripple_path_find result. */
function pickAlternative(r, asset) {
  const alts = ((r && r.alternatives) || []).map((a) => ({ s: typeof a.source_amount === "object" ? Number(a.source_amount.value) : null, paths: a.paths_computed || [], raw: a }))
    .filter((a) => a.s > 0 && a.paths.length >= 0); // IOU source only
  alts.sort((x, y) => x.s - y.s);
  return alts[0] || null;
}
function describePaths(paths) {
  return (paths || []).map((p) => p.map((st) => (st.currency ? (st.currency === "XRP" ? "XRP" : st.currency.length > 3 ? "RLUSD" : `${st.currency}${st.issuer ? "." + st.issuer.slice(1, 5) : ""}`) : "acct")).join(">"));
}
function bridgePath(assetB) { return [[{ currency: "XRP", type: 16 }, { currency: assetB.currency, issuer: assetB.issuer, type: 48 }]]; }

const fmt = (v) => String(Number(Number(v).toPrecision(9)));
const iou = (asset, v) => ({ currency: asset.currency, issuer: asset.issuer, value: fmt(v) });

/** Build the four unsigned Payment tx_json variants. `sendMax` and `destAmt` are numbers in units of A and B. */
function buildVariants(o) {
  const base = { TransactionType: "Payment", Fee: "10000", Account: o.src, Destination: o.dst, Amount: iou(o.B, o.destAmt * 1.5), SendMax: iou(o.A, o.sendMax) };
  const pfPaths = (o.pfPaths || []).length ? o.pfPaths : null;
  const out = {
    b: Object.assign({}, base, { Flags: TF_PARTIAL | TF_NO_DIRECT, Paths: bridgePath(o.B) }),
    c: Object.assign({}, base, { Flags: TF_PARTIAL }),
    d: Object.assign({}, base, { Flags: TF_PARTIAL, Paths: bridgePath(o.B) }),
  };
  if (pfPaths) out.a = Object.assign({}, base, { Flags: TF_PARTIAL, Paths: pfPaths });
  return out;
}

/** Summarise sample rows into the per-pair/size table. */
function summarise(rows) {
  const groups = new Map();
  for (const r of rows) {
    if (r.t !== "sim") continue;
    const k = `${r.A}>${r.B}|${r.size_xrp}`; (groups.get(k) || groups.set(k, []).get(k)).push(r);
  }
  const table = [];
  for (const [k, rs] of groups) {
    const [pair, size] = k.split("|"); const ok = (v) => rs.filter((r) => r.v[v] && r.v[v].ok);
    const rate = (v) => median(ok(v).map((r) => r.v[v].rate));
    const both = (v, w) => rs.filter((r) => r.v[v] && r.v[v].ok && r.v[w] && r.v[w].ok);
    const adv = (v, w) => both(v, w).map((r) => bps(r.v[v].rate, r.v[w].rate));
    const bvsa = adv("b", "a"); const bvsc = adv("b", "c"); const dvsa = adv("d", "a"); const dvsc = adv("d", "c");
    table.push({ pair, size_xrp: Number(size), samples: rs.length, ok_rate: Object.fromEntries(VARIANTS.map((v) => [v, rs.length ? Number((ok(v).length / rs.length).toFixed(3)) : null])),
      pf_with_path: rs.filter((r) => r.v.a).length,
      b_vs_a_bps_median: median(bvsa), b_vs_a_bps_min: bvsa.length ? Math.min(...bvsa) : null, b_vs_a_bps_max: bvsa.length ? Math.max(...bvsa) : null, b_vs_a_n: bvsa.length,
      b_vs_a_share_over_10bps: bvsa.length ? Number((bvsa.filter((x) => x > 10).length / bvsa.length).toFixed(3)) : null,
      b_vs_c_bps_median: median(bvsc), d_vs_a_bps_median: median(dvsa), d_vs_c_bps_median: median(dvsc),
      mid_bps: Object.fromEntries(["a", "b", "c"].map((v) => [v, median(ok(v).map((r) => r.v[v].vs_mid_bps))])),
      rate_a: rate("a"), rate_b: rate("b"), rate_c: rate("c"), rate_d: rate("d") });
  }
  table.sort((x, y) => (x.pair < y.pair ? -1 : x.pair > y.pair ? 1 : x.size_xrp - y.size_xrp));
  return table;
}

/** Round trip A->B then B->A at the same size and sample time, per variant: product of the two rates minus 1, in bps (negative = loses). */
function roundTrips(rows) {
  const by = new Map();
  for (const r of rows) if (r.t === "sim") by.set(`${r.round}|${r.A}>${r.B}|${r.size_xrp}`, r);
  const groups = new Map();
  for (const r of rows) {
    if (r.t !== "sim" || r.A > r.B) continue; const o = by.get(`${r.round}|${r.B}>${r.A}|${r.size_xrp}`); if (!o) continue;
    const k = `${r.A}<>${r.B}|${r.size_xrp}`; const g = groups.get(k) || groups.set(k, { c: [], b: [], best: [] }).get(k);
    const rt = (v) => (r.v[v] && r.v[v].ok && o.v[v] && o.v[v].ok ? bps(r.v[v].rate * o.v[v].rate, 1) : null);
    g.b.push(rt("b")); g.c.push(rt("c"));
    const bestOf = (x) => Math.max(...["b", "c"].map((v) => (x.v[v] && x.v[v].ok ? x.v[v].rate : 0)));
    const f = bestOf(r) * bestOf(o); g.best.push(f > 0 ? bps(f, 1) : null);
  }
  return [...groups].map(([k, g]) => { const [pair, size] = k.split("|"); return { pair, size_xrp: Number(size), n: g.b.filter((x) => x !== null).length,
    bridge_roundtrip_bps_median: median(g.b), bridge_roundtrip_bps_max: g.b.filter((x) => x !== null).length ? Math.max(...g.b.filter((x) => x !== null)) : null,
    default_roundtrip_bps_median: median(g.c), best_each_way_bps_median: median(g.best), best_each_way_bps_max: g.best.filter((x) => x !== null).length ? Math.max(...g.best.filter((x) => x !== null)) : null }; })
    .sort((x, y) => (x.pair < y.pair ? -1 : x.pair > y.pair ? 1 : x.size_xrp - y.size_xrp));
}

/** Rows over time: first-half vs second-half median b-vs-a, to show persistence. */
function persistence(rows) {
  const sims = rows.filter((r) => r.t === "sim" && r.b_vs_a_bps !== null); if (!sims.length) return null;
  const rounds = [...new Set(sims.map((r) => r.round))].sort((x, y) => x - y);
  return rounds.map((n) => { const x = sims.filter((r) => r.round === n); return { round: n, ts: x[0].ts, n: x.length, median_b_vs_a_bps: median(x.map((r) => r.b_vs_a_bps)), share_b_better_10bps: Number((x.filter((r) => r.b_vs_a_bps > 10).length / x.length).toFixed(2)) }; });
}

// ---------- ledger-data discovery ----------
const ASSET = (k) => C.ASSETS[k];
const offerFunds = (o) => { const f = o.owner_funds; return f === undefined ? 0 : Number(f); };

/** Offer owners from a book side (sorted by owner_funds desc). */
async function bookOwners(rpc, gets, pays) {
  const r = await rpc.call("book_offers", { taker_gets: gets, taker_pays: pays, limit: 200 });
  const by = new Map();
  for (const o of r.offers || []) by.set(o.Account, Math.max(by.get(o.Account) || 0, offerFunds(o)));
  return [...by.entries()].map(([acct, funds]) => ({ acct, funds })).sort((x, y) => y.funds - x.funds);
}
const spec = (a) => ({ currency: a.currency, issuer: a.issuer });
/** True when every open offer of `acct` satisfies `ok(offer)`: the account cannot be on the far side of our own trade. */
async function onlyOffers(rpc, acct, ok) {
  const r = await rpc.call("account_offers", { account: acct, limit: 100 });
  return (r.offers || []).every(ok) && !r.marker;
}
const isXrp = (x) => typeof x === "string";
const sameIou = (x, a) => x && typeof x === "object" && x.currency === a.currency && x.issuer === a.issuer;
/** Source: holds `asset` (owner_funds of an offer SELLING it for XRP) and has no offer except those selling it for XRP. */
async function cleanSource(rpc, assetKey, need, avoid) {
  const a = ASSET(assetKey); const hs = (await bookOwners(rpc, spec(a), { currency: "XRP" })).filter((h) => h.funds >= need && !avoid.has(h.acct));
  for (const h of hs.slice(0, 12)) if (await onlyOffers(rpc, h.acct, (o) => sameIou(o.taker_gets, a) && isXrp(o.taker_pays))) return h;
  return null;
}
/** Destination: owner of offers BUYING `asset` with XRP (so a live trustline exists) and nothing else open. */
async function cleanDest(rpc, assetKey, room, avoid) {
  const a = ASSET(assetKey); const hs = (await bookOwners(rpc, { currency: "XRP" }, spec(a))).filter((h) => !avoid.has(h.acct));
  for (const h of hs.slice(0, 20)) {
    if (!(await onlyOffers(rpc, h.acct, (o) => isXrp(o.taker_gets) && sameIou(o.taker_pays, a)))) continue;
    const ln = await rpc.call("account_lines", { account: h.acct, peer: a.issuer, limit: 400 });
    const line = (ln.lines || []).find((l) => l.currency === a.currency);
    if (line && Number(line.limit) - Number(line.balance) >= room && !line.freeze_peer && !line.freeze) return h; // live trustline with room to receive
  }
  return null;
}
/** IOU per 1 XRP: mid of the XRP/asset book (best XRP-selling ask vs best XRP-buying bid). */
async function xrpPrice(rpc, assetKey) {
  const a = ASSET(assetKey); const i = { currency: a.currency, issuer: a.issuer };
  const [ask, bid] = [
    await rpc.call("book_offers", { taker_gets: { currency: "XRP" }, taker_pays: i, limit: 1 }),
    await rpc.call("book_offers", { taker_gets: i, taker_pays: { currency: "XRP" }, limit: 1 }),
  ];
  const q = (o, inv) => { if (!o) return null; const g = amtValue(o.TakerGets); const p = amtValue(o.TakerPays); return inv ? g / p : p / g; };
  const ap = q((ask.offers || [])[0], false); const bp = q((bid.offers || [])[0], true);
  return ap && bp ? (ap + bp) / 2 : ap || bp || null;
}

const IOU_PAIRS = [["RLUSD", "USD_BS"], ["RLUSD", "USD_GH"], ["USD_BS", "USD_GH"], ["RLUSD", "EUR_GH"], ["USD_GH", "EUR_GH"], ["USD_BS", "EUR_GH"]];
function combos() { const out = []; for (const [x, y] of IOU_PAIRS) for (const [A, B] of [[x, y], [y, x]]) for (const size of SIZES) out.push({ A, B, size }); return out; }

/** One sample: pathfind, then all variants back-to-back on the same host. */
async function sampleOnce(rpc, ctx, combo) {
  const { A, B, size } = combo; const aA = ASSET(A); const aB = ASSET(B);
  const pxA = ctx.px[A]; const pxB = ctx.px[B]; const src = ctx.src[A]; const dst = ctx.dst[B];
  if (!pxA || !pxB || !src || !dst) return { t: "skip", A, B, size_xrp: size, why: "no price/holder" };
  const D = Number((size * pxB).toPrecision(6)); // B units worth `size` XRP
  const host = rpc.host; const t0 = Date.now(); let pf = null; let pfErr = null;
  try {
    const r = await rpc.call("ripple_path_find", { source_account: src, destination_account: dst, destination_amount: iou(aB, D), source_currencies: [{ currency: aA.currency, issuer: aA.issuer }] });
    pf = pickAlternative(r, aA);
  } catch (e) { pfErr = e.message; }
  const sendMax = pf ? pf.s : Number((size * pxA).toPrecision(6));
  const txs = buildVariants({ A: aA, B: aB, src, dst, sendMax, destAmt: D, pfPaths: pf ? pf.paths : null });
  const v = {}; const L = {};
  for (const k of VARIANTS) {
    if (!txs[k]) continue;
    try {
      const res = await rpc.call("simulate", { tx_json: txs[k] }); v[k] = outcome(res, src, aA); L[k] = res.ledger_index;
      const self = touchedOffers(res.meta, [src, dst]); const mid = pxB / pxA;
      if (v[k].ok) v[k].vs_mid_bps = bps(v[k].rate, mid);
      if (v[k].ok && (self > 0 || Math.abs(v[k].rate / mid - 1) > 0.5)) { v[k].tainted = self > 0 ? "self_offer" : "rate_vs_mid>50%"; v[k].ok = false; }
    } catch (e) { v[k] = { code: `err:${e.message.slice(0, 60)}`, ok: false, delivered: null, spent: null, rate: null }; }
  }
  const b_vs_a = v.a && v.a.ok && v.b && v.b.ok ? bps(v.b.rate, v.a.rate) : null;
  const b_vs_c = v.c && v.c.ok && v.b && v.b.ok ? bps(v.b.rate, v.c.rate) : null;
  const d_vs_a = v.a && v.a.ok && v.d && v.d.ok ? bps(v.d.rate, v.a.rate) : null;
  return { t: "sim", ts: new Date().toISOString(), host, ms: Date.now() - t0, A, B, size_xrp: size, src: src.slice(0, 8), dst: dst.slice(0, 8), D, sendMax, pf_ok: !!pf, pf_err: pfErr,
    pf_hops: pf ? describePaths(pf.paths) : null, ledger: L.b || L.c || null, v, b_vs_a_bps: b_vs_a, b_vs_c_bps: b_vs_c, d_vs_a_bps: d_vs_a };
}

/** Pick one funded, offer-free source per A and one offer-free destination per B (all real public accounts). */
async function discover(rpc, log) {
  const src = {}; const dst = {}; const px = {}; const used = new Set();
  for (const k of IOU_KEYS) {
    px[k] = await xrpPrice(rpc, k);
    const s = await cleanSource(rpc, k, 250 * (px[k] || 1) * 3, used); if (s) { src[k] = s.acct; used.add(s.acct); }
    const d = await cleanDest(rpc, k, 250 * (px[k] || 1) * 3, used); if (d) { dst[k] = d.acct; used.add(d.acct); }
    log(`${k}: px ${px[k] && px[k].toFixed(5)}/XRP, source ${src[k] || "none"} (${s ? s.funds.toFixed(0) : "?"} ${k}), dest ${dst[k] || "none"}`);
  }
  return { src, dst, px };
}

async function main() {
  const DIR = process.env.SIM_DIR || path.join(C.DATA_DIR, "bridge", "simulate");
  const minutes = Number(process.env.SIM_MINUTES || 45); const everyMs = Number(process.env.SIM_ROUND_MS || 240000);
  const only = process.env.SIM_ROUNDS ? Number(process.env.SIM_ROUNDS) : Infinity;
  fs.mkdirSync(DIR, { recursive: true });
  const log = (s) => process.stdout.write(`${new Date().toISOString()} ${s}\n`);
  const rpc = new Rpc({ gapMs: Number(process.env.SIM_GAP_MS || 400) });
  const file = path.join(DIR, `sim-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 13)}.jsonl`);
  const out = fs.createWriteStream(file, { flags: "a" });
  const info = await rpc.call("server_info", {}); log(`host ${rpc.host} rippled ${info.info && info.info.build_version} network_id ${info.info && info.info.network_id}`);
  if (info.info && info.info.network_id !== undefined && info.info.network_id !== 0) throw new Error("not mainnet");
  const rows = []; const end = Date.now() + minutes * 60000; let round = 0;
  while (Date.now() < end && round < only) {
    const r0 = Date.now(); round += 1;
    let ctx; try { ctx = await discover(rpc, log); } catch (e) { log(`discover failed ${e.message}; rotating host`); rpc.rotate(); continue; }
    for (const combo of combos()) {
      let row; try { row = await sampleOnce(rpc, ctx, combo); } catch (e) { row = { t: "err", A: combo.A, B: combo.B, size_xrp: combo.size, msg: e.message }; if (/429|503|tooBusy|slowDown/.test(e.message)) rpc.rotate(); }
      row.round = round; rows.push(row); out.write(JSON.stringify(row) + "\n");
    }
    const sims = rows.filter((x) => x.round === round && x.t === "sim"); const good = sims.filter((x) => x.b_vs_a_bps !== null);
    log(`round ${round}: ${sims.length} samples, ${good.length} with b&a ok, median b-vs-a ${median(good.map((x) => x.b_vs_a_bps))} bps, host ${rpc.host}, calls ${rpc.calls}, errors ${rpc.errors}`);
    const sleep = r0 + everyMs - Date.now(); if (sleep > 0 && Date.now() + sleep < end && round < only) await new Promise((r) => setTimeout(r, sleep));
  }
  out.end();
  const summary = { ts: new Date().toISOString(), label: "mainnet simulate only: unsigned tx, nothing signed or submitted", host: info.info && info.info.build_version, rounds: round, calls: rpc.calls, errors: rpc.errors, table: summarise(rows) };
  fs.writeFileSync(path.join(DIR, "summary.json"), JSON.stringify(summary, null, 1));
  log(`done: ${rows.length} rows -> ${file}`);
}

function summaryMain() {
  const DIR = process.env.SIM_DIR || path.join(C.DATA_DIR, "bridge", "simulate");
  const rows = []; for (const f of fs.readdirSync(DIR).filter((x) => /^sim-.*\.jsonl$/.test(x)).sort()) for (const l of fs.readFileSync(path.join(DIR, f), "utf8").split("\n")) if (l.trim()) rows.push(JSON.parse(l));
  const sims = rows.filter((r) => r.t === "sim"); const ts = sims.map((r) => r.ts).sort();
  const out = { ts: new Date().toISOString(), label: "mainnet simulate only: unsigned tx, nothing signed or submitted", samples: sims.length, first: ts[0], last: ts[ts.length - 1], hosts: [...new Set(sims.map((r) => r.host))],
    codes: sims.reduce((m, r) => { for (const [k, v] of Object.entries(r.v)) { const key = `${k}:${v.tainted ? "tainted_" + v.tainted : v.code}`; m[key] = (m[key] || 0) + 1; } return m; }, {}),
    table: summarise(rows), roundtrips: roundTrips(rows), persistence: persistence(rows) };
  fs.writeFileSync(path.join(DIR, "summary.json"), JSON.stringify(out, null, 1));
  process.stdout.write(JSON.stringify({ samples: out.samples, first: out.first, last: out.last, codes: out.codes }, null, 1) + "\n");
}

if (require.main === module && process.env.ALPHA_SIM_SUMMARY === "yes") { summaryMain(); process.exit(0); }
if (require.main === module) {
  if (process.env.ALPHA_SIM_RUN !== "yes") { process.stdout.write("simulate desk is default-off; set ALPHA_SIM_RUN=yes (mainnet simulate only, no signing)\n"); process.exit(0); }
  main().catch((e) => { process.stderr.write(`simulate fatal ${e.stack}\n`); process.exit(1); });
}

module.exports = { roundTrips, persistence, touchedOffers, bookOwners, cleanSource, cleanDest, Rpc, assertSafe, assertHost, deliveredOf, iouDelta, xrpDelta, outcome, bps, median, pickAlternative, describePaths, bridgePath, buildVariants, summarise, xrpPrice, discover, sampleOnce, combos, IOU_PAIRS, TF_PARTIAL, TF_NO_DIRECT, ALLOWED_METHODS, ALLOWED_HOSTS };
