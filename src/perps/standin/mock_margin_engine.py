#!/usr/bin/env python3
# Vendored copy for tests: Aether-authored stand-in, not LemonTree code. Source of truth lives in the box sandbox clone.
"""
Aether perp-sandbox MOCK margin engine (NOT an SGX enclave).

The real LemonTree margin engine is a C++ SGX enclave in a private repo
(77ph/xrpl-perp-dex-enclave) and its Makefile has no SGX SIM branch, so it cannot
run on a host without SGX. This process implements the same HTTP surface the
orchestrator calls (/v1/perp/*) with plain, documented perp maths so the real
Rust orchestrator (CLOB, auth, XRPL deposit scanner, liquidation + funding loops)
can run end-to-end on XRPL Testnet.

No attestation, no sealing, no enclave signing. Testnet sandbox only.

Model (params from research/02-tee-perp-mechanics-design.en.md):
  - collateral: native XRP credited to xrp_balance, valued at mark * 0.90 haircut
  - margin_balance (USD units): realized PnL, fees, funding accumulate here (can go < 0)
  - equity = margin_balance + xrp_balance*mark*0.9 + sum(unrealized PnL)   (cross margin)
  - initial margin per position = entry_notional / leverage; fee 0.05% notional
  - maintenance = 0.5% of mark notional; liquidation when equity <= maintenance
  - liquidation penalty 0.5% notional -> insurance fund; shortfall absorbed by insurance
  - funding: interval MOCK_FUNDING_INTERVAL_SECS (default 28800 = 8h),
    rate = clamp(TWAP((mark-index)/index), +-0.05%); longs pay shorts when positive
  - one-way netting: an open on the side opposite an existing position reduces it first
"""
import json, os, sys, threading, time
from decimal import Decimal, ROUND_DOWN, getcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

getcontext().prec = 40
Q = Decimal("0.00000001")
HAIRCUT = Decimal("0.90")
FEE = Decimal("0.0005")
MAINT = Decimal("0.005")
LIQ_PENALTY = Decimal("0.005")
FUND_CLAMP = Decimal("0.0005")
FILL_BAND_BP = int(os.environ.get("MOCK_FILL_BAND_BP", "500"))
FUND_INTERVAL = int(os.environ.get("MOCK_FUNDING_INTERVAL_SECS", "28800"))
STATE_FILE = os.environ.get("MOCK_STATE_FILE", "/workspace/perp-sandbox/state/mock_engine_state.json")
EVENT_LOG = os.environ.get("MOCK_EVENT_LOG", "/workspace/perp-sandbox/state/mock_engine_events.jsonl")
LISTEN = os.environ.get("MOCK_LISTEN", "127.0.0.1:9188")
RIPPLE_EPOCH = 946684800
# Cell-to-cell collateral transfer hard limits (engine-side, authoritative; callers may only be stricter).
TRANSFER_DONOR_FLOOR = Decimal("25")   # source keeps at least this much XRP collateral
TRANSFER_DEST_CAP = Decimal("50")      # destination stays at or under this much XRP collateral
TRANSFER_MAX_XRP = Decimal("10")       # one transfer moves at most this much
TRANSFER_KEEP = 500                    # idempotency records kept in state

LOCK = threading.RLock()
S = {
    "users": {}, "positions": {}, "next_pos_id": 1, "mark": "0", "index": "0",
    "price_ts": 0, "premium_sum": "0", "premium_n": 0, "funding_interval_start": 0,
    "insurance_fund": "0", "fees_collected": "0", "seen_deposits": [], "watermark": 0,
    "shock": {"pct": "0", "until": 0}, "transfers": [],
}

def D(x): return Decimal(str(x))
def f8(x): return format(D(x).quantize(Q, rounding=ROUND_DOWN), "f")

def log_event(kind, **kw):
    kw.update({"ts": int(time.time()), "event": kind})
    os.makedirs(os.path.dirname(EVENT_LOG), exist_ok=True)
    with open(EVENT_LOG, "a") as fh:
        fh.write(json.dumps(kw) + "\n")

def user(uid, create=False):
    u = S["users"].get(uid)
    if u is None and create:
        u = S["users"][uid] = {"margin_balance": "0", "xrp_balance": "0", "realized_pnl": "0",
                               "fees_paid": "0", "funding_paid": "0"}
    return u

def mark(): return D(S["mark"])

def upnl(p, m=None):
    m = mark() if m is None else m
    sign = 1 if p["side"] == "long" else -1
    return (m - D(p["entry_price"])) * D(p["size"]) * sign

def user_positions(uid):
    return [p for p in S["positions"].values() if p["user_id"] == uid]

def account(uid):
    u = user(uid)
    m = mark()
    pos = user_positions(uid)
    coll = D(u["xrp_balance"]) * m * HAIRCUT
    up = sum((upnl(p, m) for p in pos), Decimal(0))
    used = sum((D(p["margin"]) for p in pos), Decimal(0))
    maint = sum((D(p["size"]) * m * MAINT for p in pos), Decimal(0))
    equity = D(u["margin_balance"]) + coll + up
    return {"u": u, "pos": pos, "coll": coll, "upnl": up, "used": used, "maint": maint, "equity": equity}

def liq_price(p, a):
    # price at which account equity == maintenance, holding other positions at mark (approx)
    size = D(p["size"]); m = mark()
    if size == 0 or m == 0: return "0"
    # cross margin: one account-level liquidation price, from the NET position
    # equity(P) ~= equity(m) + (P-m)*(net_size + xrp*0.9);  maint(P) ~= maint(m)*P/m
    net = sum(((1 if q["side"] == "long" else -1) * D(q["size"]) for q in a["pos"]), Decimal(0))
    k = net + D(a["u"]["xrp_balance"]) * HAIRCUT
    denom = k - a["maint"] / m
    if denom == 0: return "0"
    P = m - (a["equity"] - a["maint"]) / denom
    return f8(max(P, Decimal(0)))

def bal_payload(uid):
    a = account(uid)
    out_pos = []
    for p in a["pos"]:
        out_pos.append({**p, "unrealized_pnl": f8(upnl(p)), "mark_price": f8(mark()),
                        "liquidation_price": liq_price(p, a)})
    u = a["u"]
    return {"margin_balance": f8(u["margin_balance"]), "xrp_balance": f8(u["xrp_balance"]),
            "xrp_collateral_value": f8(a["coll"]), "staked_xrp": "0.00000000",
            "staked_collateral_value": "0.00000000", "stake_tier": 0, "fee_multiplier": "1.00000000",
            "points": "0.00000000", "unrealized_pnl": f8(a["upnl"]), "used_margin": f8(a["used"]),
            "maintenance_margin": f8(a["maint"]), "equity": f8(a["equity"]),
            "available_margin": f8(a["equity"] - a["used"]), "realized_pnl": f8(u["realized_pnl"]),
            "fees_paid": f8(u["fees_paid"]), "funding_paid": f8(u["funding_paid"]),
            "last_withdraw_nonce": "0", "positions": out_pos, "engine": "aether-mock (no SGX)"}

def charge(u, field, amt):
    u[field] = str(D(u[field]) + amt)

def realize(p, size, price, reason):
    u = user(p["user_id"])
    sign = 1 if p["side"] == "long" else -1
    pnl = (D(price) - D(p["entry_price"])) * D(size) * sign
    charge(u, "margin_balance", pnl); charge(u, "realized_pnl", pnl)
    frac = D(size) / D(p["size"])
    p["margin"] = str(D(p["margin"]) * (1 - frac))
    p["size"] = str(D(p["size"]) - D(size))
    log_event("realize", user_id=p["user_id"], position_id=p["position_id"], side=p["side"],
              size=f8(size), entry=p["entry_price"], exit=f8(price), pnl=f8(pnl), reason=reason,
              leverage=p["leverage"])
    if D(p["size"]) <= 0:
        del S["positions"][str(p["position_id"])]
    return pnl

class Refuse(Exception):
    def __init__(self, rc, msg, code=400): super().__init__(msg); self.rc, self.code = rc, code

def h_open(b):
    uid, side = b["user_id"], b["side"]
    size, price, lev = D(b["size"]), D(b["price"]), int(b.get("leverage", 1))
    if side not in ("long", "short") or size <= 0 or price <= 0: raise Refuse(-2, "bad open args")
    if not 1 <= lev <= 20: raise Refuse(-3, "leverage must be 1-20")
    if mark() > 0 and abs(price - mark()) / mark() * 10000 > FILL_BAND_BP:
        raise Refuse(-90, "fill price outside fill band")
    u = user(uid)
    if u is None: raise Refuse(-1, "user not found")
    fee = size * price * FEE
    remaining = size
    opp = "short" if side == "long" else "long"
    for p in sorted([p for p in user_positions(uid) if p["side"] == opp], key=lambda p: p["position_id"]):
        if remaining <= 0: break
        take = min(remaining, D(p["size"]))
        realize(p, take, price, "netted")
        remaining -= take
    pid = None
    if remaining > 0:
        need = remaining * price / lev + fee
        a = account(uid)
        if a["equity"] - a["used"] < need:
            raise Refuse(-10, f"insufficient margin: available={f8(a['equity']-a['used'])} required={f8(need)}")
        pid = S["next_pos_id"]; S["next_pos_id"] += 1
        S["positions"][str(pid)] = {"position_id": pid, "user_id": uid, "side": side, "size": f8(remaining),
                                    "entry_price": f8(price), "leverage": lev,
                                    "margin": f8(remaining * price / lev), "opened_at": int(time.time())}
    charge(u, "margin_balance", -fee); charge(u, "fees_paid", fee)
    S["fees_collected"] = str(D(S["fees_collected"]) + fee)
    log_event("fill", user_id=uid, side=side, size=f8(size), price=f8(price), leverage=lev,
              fee=f8(fee), opened_position_id=pid, netted=f8(size - remaining))
    return {"status": "success", "position_id": pid or 0, "netted": f8(size - remaining)}

def h_close(b):
    p = S["positions"].get(str(b["position_id"]))
    if p is None or p["user_id"] != b["user_id"]: raise Refuse(-20, "position not found")
    price = D(b["close_price"]); size = D(p["size"])
    fee = size * price * FEE
    u = user(p["user_id"])
    pnl = realize(p, size, price, "close")
    charge(u, "margin_balance", -fee); charge(u, "fees_paid", fee)
    S["fees_collected"] = str(D(S["fees_collected"]) + fee)
    return {"status": "success", "realized_pnl": f8(pnl), "fee": f8(fee)}

def h_price(b):
    m, i = D(b["mark_price"]), D(b["index_price"])
    sh = S["shock"]
    if sh["until"] > time.time() and D(sh["pct"]) != 0:
        f = 1 + D(sh["pct"]) / 100
        m, i = m * f, i * f
    S["mark"], S["index"], S["price_ts"] = f8(m), f8(i), int(b.get("timestamp", time.time()))
    if i > 0:
        S["premium_sum"] = str(D(S["premium_sum"]) + (m - i) / i); S["premium_n"] += 1
    return {"status": "success"}

def liquidatable():
    out = []
    for uid in {p["user_id"] for p in S["positions"].values()}:
        a = account(uid)
        if a["pos"] and a["equity"] <= a["maint"]:
            for p in sorted(a["pos"], key=lambda p: -D(p["size"])):
                out.append({"position_id": p["position_id"], "user_id": uid, "side": p["side"],
                            "size": p["size"], "equity": f8(a["equity"]), "maintenance": f8(a["maint"])})
    return out

def h_liquidate(b):
    p = S["positions"].get(str(b["position_id"]))
    if p is None: raise Refuse(-30, "position not found")
    a = account(p["user_id"])
    if a["equity"] > a["maint"]: raise Refuse(-31, "position is not liquidatable")
    m = mark(); u = a["u"]; notional = D(p["size"]) * m
    realize(p, D(p["size"]), m, "liquidation")
    pen = notional * LIQ_PENALTY
    charge(u, "margin_balance", -pen); charge(u, "fees_paid", pen)
    S["insurance_fund"] = str(D(S["insurance_fund"]) + pen)
    a2 = account(p["user_id"])
    short = Decimal(0)
    if not a2["pos"] and a2["equity"] < 0:
        short = -a2["equity"]
        charge(u, "margin_balance", short)
        S["insurance_fund"] = str(D(S["insurance_fund"]) - short)
    log_event("liquidation", user_id=p["user_id"], position_id=p["position_id"], side=p["side"],
              leverage=p["leverage"], price=f8(m), penalty=f8(pen), shortfall=f8(short))
    return {"status": "success", "position_id": p["position_id"], "price": f8(m), "penalty": f8(pen),
            "insurance_shortfall": f8(short)}

def h_funding():
    now = int(time.time())
    if S["funding_interval_start"] == 0:
        S["funding_interval_start"] = now; S["premium_sum"] = "0"; S["premium_n"] = 0
        return {"status": "armed", "interval_start": now}
    if now - S["funding_interval_start"] < FUND_INTERVAL:
        raise Refuse(-121, "funding interval not due")
    prem = D(S["premium_sum"]) / S["premium_n"] if S["premium_n"] else Decimal(0)
    rate = max(-FUND_CLAMP, min(FUND_CLAMP, prem))
    m = mark(); payments = []
    for p in list(S["positions"].values()):
        pay = D(p["size"]) * m * rate * (1 if p["side"] == "long" else -1)   # >0 = user pays
        u = user(p["user_id"]); charge(u, "margin_balance", -pay); charge(u, "funding_paid", pay)
        payments.append({"user_id": p["user_id"], "position_id": p["position_id"], "side": p["side"],
                         "payment": f8(pay)})
    start = S["funding_interval_start"]
    S["funding_interval_start"] = now; S["premium_sum"] = "0"; S["premium_n"] = 0
    log_event("funding", rate=f8(rate), mark=f8(m), interval_start=start, payments=payments)
    return {"status": "success", "funding_rate": f8(rate), "interval_start": start, "payments": payments}

def h_deposit(b, asset):
    tx = b.get("xrpl_tx_hash", "").lower()
    if tx and tx in S["seen_deposits"]: raise Refuse(-50, "duplicate deposit")
    led = int(b.get("ledger_index", 0) or 0)
    if led and led < S["watermark"]: raise Refuse(-51, "below deposit watermark")
    uid = b["user_id"]  # no deposit-binding support in the mock: credit the sender
    u = user(uid, create=True)
    amt = D(b["xrp_amount"] if asset == "xrp" else b["amount"])
    charge(u, "xrp_balance" if asset == "xrp" else "margin_balance", amt)
    if tx: S["seen_deposits"].append(tx)
    if led: S["watermark"] = max(S["watermark"], led)
    log_event("deposit", user_id=uid, asset=asset, amount=f8(amt), tx=tx, ledger=led)
    return {"status": "success", "credited_user_id": uid}

def _transfer_view(r):
    return {k: r[k] for k in ("key", "from_user", "to_user", "xrp", "mark", "collateral_value", "label", "ts", "before", "after")}

def h_transfer(b):
    """Move native-XRP collateral from one cell's engine balance to another's. Pure engine/escrow
    bookkeeping: the escrow holds both claims, so nothing moves on-ledger. Not PnL, not a deposit.
    All guards run under the engine lock; the debit and credit are applied together or not at all."""
    key = str(b.get("idempotency_key") or "")
    if not (8 <= len(key) <= 128) or any(ch not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-" for ch in key):
        raise Refuse(-80, "idempotency_key required (8-128 chars of A-Za-z0-9._:-)")
    src, dst = str(b.get("from_user") or ""), str(b.get("to_user") or "")
    try:
        amt = D(str(b.get("xrp_amount")))
    except Exception:
        raise Refuse(-81, "xrp_amount must be a decimal string")
    if not amt.is_finite() or amt <= 0: raise Refuse(-81, "xrp_amount must be positive")
    if amt != amt.quantize(Decimal("0.000001")): raise Refuse(-81, "xrp_amount has more than 6 decimals")
    if amt > TRANSFER_MAX_XRP: raise Refuse(-82, f"xrp_amount above the {TRANSFER_MAX_XRP} XRP per-transfer cap")
    prior = next((r for r in S.setdefault("transfers", []) if r["key"] == key), None)
    if prior is not None:
        if prior["from_user"] != src or prior["to_user"] != dst or D(prior["xrp"]) != amt:
            raise Refuse(-83, "idempotency_key already used for a different transfer")
        return {"status": "success", "replay": True, "applied": False, "transfer": _transfer_view(prior)}
    if src == dst: raise Refuse(-84, "source and destination are the same account")
    us, ud = user(src), user(dst)
    if us is None or ud is None: raise Refuse(-85, "unknown source or destination account")
    m = mark()
    if m <= 0: raise Refuse(-86, "no mark price; refusing to value collateral")
    floor = max(TRANSFER_DONOR_FLOOR, D(b.get("donor_floor", 0) or 0))
    cap = min(TRANSFER_DEST_CAP, D(b.get("dest_cap", TRANSFER_DEST_CAP) or TRANSFER_DEST_CAP))
    if D(us["xrp_balance"]) - amt < floor: raise Refuse(-87, f"source would drop below the {floor} XRP donor floor")
    if D(ud["xrp_balance"]) + amt > cap: raise Refuse(-88, f"destination would exceed the {cap} XRP per-cell cap")
    before = {"from": {"xrp": f8(us["xrp_balance"]), "equity": f8(account(src)["equity"])},
              "to": {"xrp": f8(ud["xrp_balance"]), "equity": f8(account(dst)["equity"])}}
    value = amt * m * HAIRCUT
    a = account(src)
    eq_after = a["equity"] - value
    if a["pos"] and (eq_after - a["used"] < 0 or eq_after <= a["maint"]):
        raise Refuse(-89, "source would not keep enough free margin for its open position")
    charge(us, "xrp_balance", -amt); charge(ud, "xrp_balance", amt)
    after = {"from": {"xrp": f8(us["xrp_balance"]), "equity": f8(account(src)["equity"])},
             "to": {"xrp": f8(ud["xrp_balance"]), "equity": f8(account(dst)["equity"])}}
    rec = {"key": key, "from_user": src, "to_user": dst, "xrp": f8(amt), "mark": f8(m), "collateral_value": f8(value),
           "label": str(b.get("label") or "cell transfer (not PnL)")[:200], "ts": int(time.time()), "before": before, "after": after}
    S["transfers"].append(rec)
    if len(S["transfers"]) > TRANSFER_KEEP: del S["transfers"][:len(S["transfers"]) - TRANSFER_KEEP]
    log_event("transfer", key=key, from_user=src, to_user=dst, xrp=f8(amt), mark=f8(m), collateral_value=f8(value), label=rec["label"])
    save()
    return {"status": "success", "replay": False, "applied": True, "transfer": _transfer_view(rec)}

def save():
    os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w") as fh: json.dump(S, fh, indent=1)
    os.replace(tmp, STATE_FILE)

def load():
    if not os.path.exists(STATE_FILE): raise Refuse(-60, "no state file", 404)
    with open(STATE_FILE) as fh: S.update(json.load(fh))

class H(BaseHTTPRequestHandler):
    def log_message(self, fmt, *a):
        sys.stderr.write("%s %s\n" % (time.strftime("%H:%M:%S"), fmt % a))
    def send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def route(self, method):
        u = urlparse(self.path); path = u.path; q = parse_qs(u.query)
        b = {}
        if method == "POST":
            n = int(self.headers.get("Content-Length") or 0)
            b = json.loads(self.rfile.read(n) or b"{}")
        try:
            with LOCK:
                r = self.dispatch(method, path, q, b)
            if r is None:
                return self.send(404, {"status": "error", "message": f"not implemented by aether mock: {path}"})
            self.send(200, r)
            if method == "POST" and path.startswith("/v1/perp/") and path not in ("/v1/perp/price",):
                with LOCK: save()
        except Refuse as e:
            self.send(e.code, {"status": "error", "message": f"{e} (rc={e.rc})"})
        except Exception as e:
            self.send(500, {"status": "error", "message": f"mock error: {e!r}"})
    def dispatch(self, method, path, q, b):
        now = int(time.time())
        if method == "GET":
            if path in ("/health", "/v1/health"):
                return {"status": "ok", "engine": "aether stand-in margin engine (NO SGX, sandbox only)"}
            if path in ("/v1/pool/status",): return {"status": "success", "accounts": [], "mode": "aether-mock-no-sgx"}
            if path == "/v1/pool/ecdh/pubkey": return {"status": "success", "mode": "aether-mock-no-sgx"}
            if path == "/v1/perp/attested-clock/status":
                return {"status": "success", "attested_close_time_ripple_epoch": now - RIPPLE_EPOCH, "mode": "wallclock-mock"}
            if path == "/v1/perp/price/status":
                return {"status": "success", "mark_price": S["mark"], "index_price": S["index"],
                        "price_timestamp": S["price_ts"], "fill_band_bp": FILL_BAND_BP,
                        "funding_interval_start": S["funding_interval_start"], "funding_interval_secs": FUND_INTERVAL}
            if path == "/v1/perp/balance":
                uid = q.get("user_id", [""])[0]
                if user(uid) is None: raise Refuse(-1, "user not found", 500)
                return {"status": "success", "data": bal_payload(uid)}
            if path == "/v1/perp/liquidations/check":
                l = liquidatable(); return {"status": "success", "count": len(l), "liquidatable": l}
            if path.startswith("/v1/perp/log/"):
                # the real enclave's unknown-route fallback: tells the orchestrator there is no
                # replicated log on this build -> legacy single-node mode
                return {"status": "error", "message": "Not found"}
            if path == "/v1/mock/transfer":
                k = q.get("key", [""])[0]
                r = next((r for r in S.get("transfers", []) if r["key"] == k), None)
                return {"status": "success", "found": r is not None, "transfer": _transfer_view(r) if r else None}
            if path == "/v1/mock/summary":
                return {"status": "success", "mark": S["mark"], "index": S["index"], "insurance_fund": S["insurance_fund"],
                        "fees_collected": S["fees_collected"], "operator_capital_xrp": S.get("operator_capital_xrp", "0"),
                        "operator_capital_log": S.get("operator_capital_log", []), "open_positions": len(S["positions"]),
                        "users": {k: bal_payload(k) for k in S["users"]}, "shock": S["shock"]}
            return None
        if path == "/v1/mock/transfer": return h_transfer(b)
        if path == "/v1/perp/deposit-xrp": return h_deposit(b, "xrp")
        if path == "/v1/perp/deposit": return h_deposit(b, "margin")
        if path == "/v1/perp/position/open": return h_open(b)
        if path == "/v1/perp/position/close": return h_close(b)
        if path == "/v1/perp/price": return h_price(b)
        if path == "/v1/perp/liquidate": return h_liquidate(b)
        if path == "/v1/perp/funding/apply": return h_funding()
        if path == "/v1/perp/shard/set": return {"status": "success"}
        if path == "/v1/perp/set-deposit-watermark":
            S["watermark"] = max(S["watermark"], int(b.get("ledger_index", 0))); return {"status": "success"}
        if path == "/v1/perp/state/save": save(); return {"status": "success"}
        if path == "/v1/perp/state/load": load(); return {"status": "success"}
        if path == "/v1/mock/price-shock":
            # sandbox stress lever: multiply incoming mark+index by (1+pct/100) for `secs`
            S["shock"] = {"pct": str(D(b.get("pct", 0))), "until": now + int(b.get("secs", 60))}
            log_event("price_shock", **S["shock"]); return {"status": "success", "shock": S["shock"]}
        if path == "/v1/mock/operator-capital":
            # Clearly labelled OPERATOR capital (house money, not a user deposit, not revenue).
            # amount (USD units) seeds the insurance fund; reclassify_user moves a mis-credited
            # operator-capital sender (e.g. the testnet faucet that funded the escrow) out of users.
            label = str(b.get("label") or "operator capital")
            amt = D(b.get("amount", 0))
            moved = None
            ru = b.get("reclassify_user")
            if ru and ru in S["users"]:
                moved = S["users"].pop(ru)
                S.setdefault("operator_capital_xrp", "0")
                S["operator_capital_xrp"] = str(D(S["operator_capital_xrp"]) + D(moved["xrp_balance"]))
            if amt < 0: raise Refuse(-70, "operator capital must be >= 0")
            S["insurance_fund"] = str(D(S["insurance_fund"]) + amt)
            S.setdefault("operator_capital_log", []).append({"ts": now, "label": label, "insurance_seed": f8(amt),
                                                              "reclassified_user": ru if moved else None})
            log_event("operator_capital", label=label, insurance_seed=f8(amt), reclassified_user=ru if moved else None,
                      reclassified_xrp=moved["xrp_balance"] if moved else None)
            return {"status": "success", "insurance_fund": f8(S["insurance_fund"]),
                    "operator_capital_xrp": S.get("operator_capital_xrp", "0")}
        if path == "/v1/mock/funding-now":
            S["funding_interval_start"] = max(1, S["funding_interval_start"] - FUND_INTERVAL); return {"status": "success"}
        return None
    def do_GET(self): self.route("GET")
    def do_POST(self): self.route("POST")

if __name__ == "__main__":
    try:
        with LOCK: load()
        print("loaded state", file=sys.stderr)
    except Refuse:
        print("fresh state", file=sys.stderr)
    host, port = LISTEN.rsplit(":", 1)
    assert host in ("127.0.0.1", "localhost"), "mock engine must bind loopback"
    print(f"aether mock margin engine (NO SGX) on {LISTEN}", file=sys.stderr)
    ThreadingHTTPServer((host, int(port)), H).serve_forever()
