"use strict";

/**
 * Replay backtester over recorded mainnet L2/L3 ledgers. SIMULATION ONLY: no orders, not revenue.
 *
 * Timing model (one ledger = one batch, ~3-5 s): a decision made on the closed state of ledger N is
 * submitted then and lands in ledger N+1 at the earliest, in a canonical (hash-shuffled) position we do
 * not control. So:
 *   - passive quotes placed after N count only HALF of the qualifying taker flow in N+1, all of it from N+2;
 *   - taker trades decided on N execute against the state of N+1 (whatever survived the race), never N.
 * Passive fill model (L3): a taker that consumed real offers priced WORSE than our quote (or moved the AMM
 * past our price) would have hit us first, up to our remaining size; at an EQUAL price we queue behind every
 * offer already resting at that price when we arrived (queue ahead shrinks only as that level is eaten).
 * Partial fills carry over. Every OfferCreate / replace costs the 12-drop fee. Equity is marked in XRP at the
 * CLOB mid; "edge" = equity minus simply holding the starting 50/50 wallet.
 */

const { swap } = require("./liquidity");
const { top, ammPrice, cexMid } = require("./replay");

const FEE = 12 / 1e6;
const P = "XRP/RLUSD";

function refPrice(kind, led, st) {
  const t = top(led, P);
  if (!t || !t.mid) return null;
  if (kind === "micro") {
    const b = led.bk[P].b[0]; const a = led.bk[P].a[0];
    return (b[0] * a[1] + a[0] * b[1]) / (a[1] + b[1]);
  }
  if (kind === "amm") return ammPrice(led, P) || t.mid;
  if (kind === "cex") {
    const c = cexMid(led);
    if (c) { st.basis.push(t.mid / c); if (st.basis.length > 300) st.basis.shift(); }
    if (!c || st.basis.length < 20) return t.mid;
    const s = [...st.basis].sort((x, y) => x - y);
    return c * s[Math.floor(s.length / 2)];
  }
  return t.mid;
}

function newBook(mid0, notional) {
  const xrp = notional / 2; const rl = (notional / 2) * mid0;
  return { xrp, rl, start: { xrp, rl }, fees: 0, txs: 0, fills: 0, vol: 0, peak: notional, maxdd: 0, curve: [], trades: [] };
}
function equity(w, mid) { return w.xrp + w.rl / mid; }
function hold(w, mid) { return w.start.xrp + w.start.rl / mid; }
function mark(w, mid, L, rx) {
  const e = equity(w, mid); const edge = e - hold(w, mid);
  w.peak = Math.max(w.peak, e);
  w.maxdd = Math.max(w.maxdd, (w.peak - e) / w.peak);
  w.curve.push([L, rx, edge]);
}

/** Flow that would have reached a resting virtual quote in one ledger. */
function flowThrough(led, side, price, prevAmm) {
  let better = 0; let equal = 0;
  const oSide = side === "ask" ? "a" : "b";
  for (const t of led.txs) {
    for (const e of t.ev || []) {
      if (e[0] !== P || e[1] !== oSide || (e[2] !== "part" && e[2] !== "fill")) continue;
      const px = e[5]; const d = e[7];
      if (!(d > 0)) continue;
      const rel = (px - price) / price;
      if (Math.abs(rel) < 1e-7) equal += d;
      else if ((side === "ask" && px > price) || (side === "bid" && px < price)) better += d;
    }
  }
  // AMM flow beyond our price (constant product, fee-adjusted), from the pool state before/after the ledger.
  const a1 = led.amm && led.amm[P];
  if (prevAmm && a1 && prevAmm[0] > 0 && a1[0] > 0) {
    const f = a1[2] / 100000; const k = prevAmm[0] * prevAmm[1];
    const b0 = prevAmm[0]; const b1 = a1[0];
    if (side === "ask" && b1 < b0) { const bs = Math.sqrt(k / (price * (1 - f))); better += Math.max(0, Math.min(b0, bs) - b1); }
    if (side === "bid" && b1 > b0) { const bs = Math.sqrt(k * (1 - f) / price); better += Math.max(0, b1 - Math.max(b0, bs)); }
  }
  return { better, equal };
}

/** Passive market maker on the XRP/RLUSD CLOB with L3 queue + ledger-batch fills. */
function passiveMM(ledgers, params) {
  const p = Object.assign({ half_spread_bps: 20, size_xrp: 50, skew: 0.5, max_inv_xrp: 250, requote_bps: 10, ref: "micro", ttl_ledgers: 20, notional_xrp: 1000, stop_on_cex_move_bps: 0, flow_share: 1 }, params || {});
  const first = ledgers.find((l) => top(l, P) && top(l, P).mid);
  if (!first) return null;
  const w = newBook(top(first, P).mid, p.notional_xrp);
  const st = { basis: [] };
  let quotes = []; let lastRef = null; let lastQuoteL = 0; let prevAmm = null; const cm = [];
  for (let i = 0; i < ledgers.length; i += 1) {
    const l = ledgers[i]; const t = top(l, P);
    if (i > 0 && l.L !== ledgers[i - 1].L + 1) { quotes = []; prevAmm = null; lastRef = null; } // recording gap: we can't see fills, so cancel everything
    // 1) fills from this ledger's real taker flow
    for (const q of quotes) {
      if (l.L <= q.L || q.rem <= 0) continue;
      const fl = flowThrough(l, q.side, q.price, prevAmm);
      // flow_share < 1 = competition haircut: other bots at our price take part of the flow we "saw".
      const weight = (l.L === q.L + 1 ? 0.5 : 1) * p.flow_share;
      let avail = fl.better * weight;
      const eqEat = fl.equal * weight;
      if (eqEat > q.ahead) { avail += eqEat - q.ahead; q.ahead = 0; } else q.ahead -= eqEat;
      const fill = Math.min(q.rem, avail);
      if (fill > 1e-9) {
        q.rem -= fill; w.fills += 1; w.vol += fill;
        if (q.side === "bid") { w.xrp += fill; w.rl -= fill * q.price; } else { w.xrp -= fill; w.rl += fill * q.price; }
        w.trades.push({ L: l.L, side: q.side, price: q.price, size: fill, mid: t && t.mid });
      }
    }
    prevAmm = l.amm && l.amm[P];
    if (!t || !t.mid) continue;
    mark(w, t.mid, l.L, l.rx);
    // 2) requote decision on the closed state of this ledger
    const ref = refPrice(p.ref, l, st);
    const c = cexMid(l); cm.push(c);
    const cexJump = p.stop_on_cex_move_bps > 0 && cm.length > 3 && c && cm[cm.length - 4] && Math.abs(c / cm[cm.length - 4] - 1) * 1e4 > p.stop_on_cex_move_bps;
    const inv = w.xrp - equity(w, t.mid) / 2;
    const filledAny = quotes.some((q) => q.rem < q.size - 1e-9);
    const moved = lastRef ? Math.abs(ref / lastRef - 1) * 1e4 : Infinity;
    if (!(moved > p.requote_bps || filledAny || l.L - lastQuoteL >= p.ttl_ledgers || cexJump || !quotes.length)) continue;
    const live = quotes.filter((q) => q.rem > 1e-9).length;
    quotes = [];
    w.txs += live; w.fees += live * FEE; w.xrp -= live * FEE; // cancels (replace counted below)
    if (cexJump) { lastRef = ref; lastQuoteL = l.L; continue; } // stand aside for one requote cycle
    const sk = Math.max(-1, Math.min(1, inv / p.max_inv_xrp)) * p.skew * (p.half_spread_bps / 1e4);
    const bidPx = ref * (1 - p.half_spread_bps / 1e4 - sk);
    const askPx = ref * (1 + p.half_spread_bps / 1e4 - sk);
    const lvl = (side, px) => { const lv = l.bk[P][side === "bid" ? "b" : "a"].find((x) => Math.abs(x[0] / px - 1) < 1e-7); return lv ? lv[1] : 0; };
    if (inv < p.max_inv_xrp && bidPx < t.ask) {
      const sz = Math.min(p.size_xrp, Math.max(0, w.rl / bidPx));
      if (sz >= 1) quotes.push({ side: "bid", price: +bidPx.toPrecision(7), size: sz, rem: sz, ahead: lvl("bid", bidPx), L: l.L });
    }
    if (inv > -p.max_inv_xrp && askPx > t.bid) {
      const sz = Math.min(p.size_xrp, Math.max(0, w.xrp - 2));
      if (sz >= 1) quotes.push({ side: "ask", price: +askPx.toPrecision(7), size: sz, rem: sz, ahead: lvl("ask", askPx), L: l.L });
    }
    w.txs += quotes.length; w.fees += quotes.length * FEE; w.xrp -= quotes.length * FEE;
    lastRef = ref; lastQuoteL = l.L;
  }
  return finish("passive_mm", p, w, ledgers);
}

/**
 * CEX-lead taker: when the public CEX mid (basis-adjusted) jumps and DEX offers are still priced on the
 * old level, take them (decided on N, executed on N+1's surviving book), exit after hold_ledgers by
 * taking the other side through the real book + AMM. No CEX account / hedge assumed.
 */
function cexLeadTaker(ledgers, params) {
  const p = Object.assign({ move_bps: 15, edge_bps: 5, hold_ledgers: 5, max_size_xrp: 100, notional_xrp: 1000, exec_delay_ledgers: 1 }, params || {});
  const first = ledgers.find((l) => top(l, P) && top(l, P).mid);
  if (!first) return null;
  const w = newBook(top(first, P).mid, p.notional_xrp); const st = { basis: [] };
  const pair = { id: P, base: "XRP", quote: "RLUSD" };
  const cm = []; const open = [];
  for (let i = 0; i < ledgers.length; i += 1) {
    const l = ledgers[i]; const t = top(l, P);
    const c = cexMid(l); cm.push(c);
    if (t && t.mid && c) { st.basis.push(t.mid / c); if (st.basis.length > 300) st.basis.shift(); }
    // exits due
    for (const o of open.filter((x) => x.exitL <= l.L)) {
      const r = o.side === "long" ? swap(l, pair, "XRP", o.size) : swap(l, pair, "RLUSD", o.size * o.px);
      if (o.side === "long") { w.xrp -= o.size - r.unfilled; w.rl += r.out; } else { w.rl -= o.size * o.px - r.unfilled; w.xrp += r.out; }
      w.txs += 1; w.fees += FEE; w.xrp -= FEE; open.splice(open.indexOf(o), 1);
    }
    if (t && t.mid) mark(w, t.mid, l.L, l.rx);
    if (i + p.exec_delay_ledgers >= ledgers.length || !c || cm.length < 4 || !cm[cm.length - 4] || st.basis.length < 20 || open.length) continue;
    const mv = (c / cm[cm.length - 4] - 1) * 1e4;
    if (Math.abs(mv) < p.move_bps) continue;
    const basis = [...st.basis].sort((a, b) => a - b)[Math.floor(st.basis.length / 2)];
    const fair = c * basis; const nx = ledgers[i + p.exec_delay_ledgers];
    if (nx.L !== l.L + p.exec_delay_ledgers) continue;
    if (mv > 0) { // buy stale asks below fair on N+1
      const lv = nx.bk[P].a.filter(([px]) => px < fair * (1 - p.edge_bps / 1e4));
      const size = Math.min(p.max_size_xrp, lv.reduce((s, x) => s + x[1], 0));
      if (size < 1) continue;
      const cost = lv.reduce((acc, [px, sz]) => { const take = Math.min(sz, size - acc.n); return take > 0 ? { n: acc.n + take, q: acc.q + take * px } : acc; }, { n: 0, q: 0 });
      if (cost.q > w.rl) continue;
      w.xrp += cost.n; w.rl -= cost.q; w.txs += 1; w.fees += FEE; w.xrp -= FEE; w.fills += 1; w.vol += cost.n;
      open.push({ side: "long", size: cost.n, px: cost.q / cost.n, exitL: nx.L + p.hold_ledgers });
      w.trades.push({ L: nx.L, side: "buy", size: cost.n, price: cost.q / cost.n, fair });
    } else {
      const lv = nx.bk[P].b.filter(([px]) => px > fair * (1 + p.edge_bps / 1e4));
      const size = Math.min(p.max_size_xrp, lv.reduce((s, x) => s + x[1], 0), w.xrp - 2);
      if (size < 1) continue;
      const got = lv.reduce((acc, [px, sz]) => { const take = Math.min(sz, size - acc.n); return take > 0 ? { n: acc.n + take, q: acc.q + take * px } : acc; }, { n: 0, q: 0 });
      w.xrp -= got.n; w.rl += got.q; w.txs += 1; w.fees += FEE; w.xrp -= FEE; w.fills += 1; w.vol += got.n;
      open.push({ side: "short", size: got.n, px: got.q / got.n, exitL: nx.L + p.hold_ledgers });
      w.trades.push({ L: nx.L, side: "sell", size: got.n, price: got.q / got.n, fair });
    }
  }
  return finish("cex_lead_taker", p, w, ledgers);
}

/** Arbitrage takers straight from detector candidates: only gaps that survived into the next ledger. */
function arbFromOpps(opps, kind, ledgers) {
  const xs = opps.filter((o) => o.kind === kind);
  const capt = xs.filter((o) => o.fillable_next_ledger);
  const hours = ledgers.length > 1 ? (ledgers[ledgers.length - 1].rx - ledgers[0].rx) / 3.6e6 : 0;
  const net = capt.reduce((s, o) => s + o.capturable_net_xrp, 0);
  return { strategy: `${kind}_taker`, candidates: xs.length, capturable: capt.length, net_xrp: +net.toFixed(6), per_day_xrp: hours ? +((net / hours) * 24).toFixed(4) : null,
    median_size: capt.length ? capt.map((o) => o.size_base || o.size_xrp).sort((a, b) => a - b)[Math.floor(capt.length / 2)] : null };
}

function markouts(trades, ledgers, horizons) {
  const idx = new Map(ledgers.map((l, i) => [l.L, i])); const out = {};
  for (const h of horizons) {
    let sum = 0; let vol = 0;
    for (const t of trades) {
      const i = idx.get(t.L); const f = i !== undefined ? ledgers[i + h] : null; const m = f && top(f, P);
      if (!m || !m.mid) continue;
      const buy = t.side === "bid" || t.side === "buy";
      sum += (buy ? m.mid - t.price : t.price - m.mid) * t.size / m.mid; vol += t.size;
    }
    out[`${h}_ledgers`] = vol ? +((sum / vol) * 1e4).toFixed(2) : null; // bps per XRP traded (positive = good)
  }
  return out;
}

function finish(name, params, w, ledgers) {
  const c = w.curve; const last = c.length ? c[c.length - 1] : [0, 0, 0];
  const hours = c.length > 1 ? (c[c.length - 1][1] - c[0][1]) / 3.6e6 : 0;
  // hourly edge increments -> Sharpe-like ratio (per day)
  const buckets = []; let bStart = c.length ? c[0][1] : 0; let bEdge = 0;
  for (const [, rx, edge] of c) { if (rx - bStart >= 3.6e6) { buckets.push(edge - bEdge); bEdge = edge; bStart = rx; } }
  const mean = buckets.length ? buckets.reduce((s, x) => s + x, 0) / buckets.length : 0;
  const sd = buckets.length > 1 ? Math.sqrt(buckets.reduce((s, x) => s + (x - mean) ** 2, 0) / (buckets.length - 1)) : 0;
  // decay: edge earned in each third of the window
  const thirds = [0, 1, 2].map((k) => { const a = c[Math.floor((k * c.length) / 3)]; const b = c[Math.min(c.length - 1, Math.floor(((k + 1) * c.length) / 3) - 1)]; return a && b ? +(b[2] - a[2]).toFixed(4) : null; });
  return { strategy: name, params, hours: +hours.toFixed(2), edge_vs_hold_xrp: +last[2].toFixed(4), per_day_xrp: hours ? +((last[2] / hours) * 24).toFixed(3) : null,
    per_day_pct_of_book: hours ? +(((last[2] / hours) * 24 / params.notional_xrp) * 100).toFixed(3) : null,
    fills: w.fills, volume_xrp: +w.vol.toFixed(2), txs: w.txs, fees_xrp: +w.fees.toFixed(6), max_drawdown_pct: +(w.maxdd * 100).toFixed(3),
    sharpe_hourly: sd > 0 ? +(mean / sd).toFixed(3) : null, hourly_samples: buckets.length, decay_by_third_xrp: thirds,
    markout_bps: markouts(w.trades, ledgers, [1, 10, 50]), trades: w.trades };
}

/** Capacity: rerun a strategy at growing size; capacity = largest size whose per-day edge still rises. */
function capacityCurve(ledgers, fn, base, sizeKey, sizes) {
  const rows = sizes.map((s) => { const r = fn(ledgers, Object.assign({}, base, { [sizeKey]: s })); return r && { size: s, per_day_xrp: r.per_day_xrp, edge_vs_hold_xrp: r.edge_vs_hold_xrp, max_drawdown_pct: r.max_drawdown_pct, fills: r.fills }; }).filter(Boolean);
  let cap = null; let best = -Infinity;
  for (const r of rows) if (r.edge_vs_hold_xrp > best + 1e-9) { best = r.edge_vs_hold_xrp; cap = r.size; }
  return { by_size: rows, capacity_size: best > 0 ? cap : 0 };
}

module.exports = { passiveMM, cexLeadTaker, arbFromOpps, capacityCurve, flowThrough, refPrice, P };
