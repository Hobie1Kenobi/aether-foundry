# src/perps — perps practice sandbox (XRPL Testnet, stand-in margin engine, house practice — not revenue)

See `docs/perps-sandbox/SCORECARD.md`. Run on the box via `/workspace/foundry-ops/perps-runtime/start.sh`.

- `client.js` — signed client for the LemonTree orchestrator API (127.0.0.1:3000); secp256k1 low-S DER.
- `strategies/{trend,meanrev,carry,mm}.js` — pure decision functions.
- `risk.js` — policy validation, budgets, order planning (reduce legs at 20x), flatten, drawdown.
- `supervisor.js` — default-off (`FOUNDRY_PERPS_SUPERVISOR=yes`); one decision per cell per interval; journal.
  Ticks are scheduled against wall-clock deadlines (tick time does not accumulate) with sleeps chunked to 5 s,
  so a host/VM resume is noticed quickly. After a gap it runs ONE catch-up tick on current prices; missed
  ticks are never replayed. Every journal row carries `gap_seconds` (wall time since the previous tick,
  persisted across restarts), `mono_gap_seconds` (in-process monotonic time) and `missed_ticks`; a wall gap
  far above the monotonic gap means the host was frozen, not that the loop drifted. Gaps > 1.5 intervals
  are logged. MM quotes are sized to free margin x (1 - `caps.mm_free_margin_buffer`); reduce quotes go first against free x (1 - `caps.mm_reduce_margin_buffer`) so a margin-starved cell can still unwind,
  matching the orchestrator's reserve-at-placement check (size x price / leverage), so they are not rejected.
  Carry/trend/meanrev taker legs get the same guard (`caps.taker_free_margin_buffer`, fee included); if a reduce
  leg has to be cut, the flip (open leg) is dropped that tick.
- `scorer.js` — nightly scorecard and weekly Thompson-sampling reallocation.
- `scorecard.js` — window scorecard: `npm run perps:scorecard -- --from 2026-11-29T19:00-06:00 [--to now] [--out DIR] [--json]`.
  Per cell: start/end equity, profit after fees (net of collateral deposits), realized, unrealized, fees, funding,
  fills (engine fill events, maker + taker), rejected orders, max drawdown; ranks; strategy totals; tick-gap stats;
  and a capped PROPOSED reallocation. It never moves funds. Collateral deposits (capital injections, e.g. faucet
  top-ups) are valued at deposit XRP x mark x `caps.collateral_haircut` and excluded from profit, drawdown and the
  nightly scorer/bandit return; `event: "capital_injection"` journal rows are listed separately. Label: "sandbox, test XRP, house practice, not revenue".
- `standin/mock_margin_engine.py` — Aether-authored stand-in for the SGX margin engine (tests + box sandbox).
- `transfer.js` — cell-to-cell collateral TRANSFER (`npm run perps:transfer -- --from MM_10X --to MM_5X --xrp 5 --key <key> [--apply]`;
  plan-only without `--apply`). Calls the stand-in engine's `POST /v1/mock/transfer` (debit + credit together, idempotency key,
  donor floor 25, destination cap 50, positive amount <= 10 with <= 6 decimals; the engine re-checks every limit under its lock),
  appends one journal `transfer` event (no `cell` field; not PnL, not `capital_injection`), and records a pending peak shift in
  `state/transfers-pending.json`. The supervisor shifts the source's lifetime peak down and the destination's up by the collateral's
  equity value (xrp x mark x haircut) in the tick that first sees the new balance, once (`state.transfers_applied`). Settlement is
  engine/escrow bookkeeping only: all cells' collateral sits in the one sandbox escrow, so nothing moves on-ledger and nothing is signed
  (no seeds, no W0). The scorecard lists transfers separately and nets the collateral change out of profit like any deposit/withdrawal.
