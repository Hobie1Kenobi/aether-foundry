"use strict";

/** Hourly-rotated JSONL writer with gzip of closed hours and a total size cap (oldest deleted first). */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

function hourStamp(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}`;
}

class RotatingJsonl {
  constructor(dir, opts) {
    this.dir = dir; this.prefix = (opts && opts.prefix) || "rec";
    this.capBytes = ((opts && opts.capMb) || 4000) * 1024 * 1024;
    this.now = (opts && opts.now) || (() => new Date());
    fs.mkdirSync(dir, { recursive: true });
    this.cur = null; this.fd = null; this.bytes = 0;
  }
  file(stamp) { return path.join(this.dir, `${this.prefix}-${stamp}.jsonl`); }
  write(obj) {
    const stamp = hourStamp(this.now());
    if (stamp !== this.cur) this.rotate(stamp);
    const line = `${JSON.stringify(obj)}\n`;
    fs.writeSync(this.fd, line);
    this.bytes += line.length;
  }
  rotate(stamp) {
    if (this.fd !== null) { fs.closeSync(this.fd); this.fd = null; }
    this.cur = stamp;
    this.fd = fs.openSync(this.file(stamp), "a");
    this.compressOld();
    this.enforceCap();
  }
  compressOld() {
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.startsWith(`${this.prefix}-`) || !f.endsWith(".jsonl")) continue;
      if (f === path.basename(this.file(this.cur))) continue;
      const src = path.join(this.dir, f);
      try {
        fs.writeFileSync(`${src}.gz.tmp`, zlib.gzipSync(fs.readFileSync(src), { level: 6 }));
        fs.renameSync(`${src}.gz.tmp`, `${src}.gz`);
        fs.unlinkSync(src);
      } catch (_) { /* retry next rotation */ }
    }
  }
  enforceCap() {
    const files = fs.readdirSync(this.dir).filter((f) => f.startsWith(`${this.prefix}-`)).sort()
      .map((f) => ({ f, size: fs.statSync(path.join(this.dir, f)).size }));
    let total = files.reduce((s, x) => s + x.size, 0);
    for (const x of files) {
      if (total <= this.capBytes) break;
      if (x.f === path.basename(this.file(this.cur))) break;
      fs.unlinkSync(path.join(this.dir, x.f)); total -= x.size;
    }
  }
  close() { if (this.fd !== null) fs.closeSync(this.fd); this.fd = null; }
}

/** Read every record (in order) from a data dir, optionally between two Date bounds on file hour. */
function readAll(dir, prefix, onRecord) {
  const files = fs.readdirSync(dir).filter((f) => f.startsWith(`${prefix}-`) && (f.endsWith(".jsonl") || f.endsWith(".jsonl.gz"))).sort();
  for (const f of files) {
    const p = path.join(dir, f);
    let buf;
    try { buf = fs.readFileSync(p); if (f.endsWith(".gz")) buf = zlib.gunzipSync(buf); } catch (_) { continue; }
    const lines = buf.toString("utf8").split("\n");
    for (const l of lines) { if (!l) continue; let r; try { r = JSON.parse(l); } catch (_) { continue; } onRecord(r); }
  }
}

module.exports = { RotatingJsonl, readAll, hourStamp };
