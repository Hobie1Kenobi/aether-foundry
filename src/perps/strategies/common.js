"use strict";

function sma(xs, n) {
  const w = xs.slice(-n);
  return w.length ? w.reduce((a, b) => a + b, 0) / w.length : NaN;
}

function ema(xs, n) {
  if (!xs.length) return NaN;
  const k = 2 / (n + 1);
  let e = xs[0];
  for (let i = 1; i < xs.length; i += 1) e = xs[i] * k + e * (1 - k);
  return e;
}

function stdev(xs, n) {
  const w = xs.slice(-n);
  if (w.length < 2) return NaN;
  const m = w.reduce((a, b) => a + b, 0) / w.length;
  return Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / (w.length - 1));
}

/** Signed target size (XRP) for a direction in {-1, 0, 1} at the cell's notional budget. */
function targetFor(direction, budgetNotional, mark) {
  if (!direction || !(mark > 0)) return 0;
  return (direction * budgetNotional) / mark;
}

module.exports = { sma, ema, stdev, targetFor };
