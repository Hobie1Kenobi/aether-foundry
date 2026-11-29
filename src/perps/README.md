# src/perps — perps practice sandbox (XRPL Testnet, stand-in margin engine, house practice — not revenue)

See `docs/perps-sandbox/SCORECARD.md`. Run on the box via `/workspace/foundry-ops/perps-runtime/start.sh`.

- `client.js` — signed client for the LemonTree orchestrator API (127.0.0.1:3000); secp256k1 low-S DER.
- `strategies/{trend,meanrev,carry,mm}.js` — pure decision functions.
- `risk.js` — policy validation, budgets, order planning (reduce legs at 20x), flatten, drawdown.
- `supervisor.js` — default-off (`FOUNDRY_PERPS_SUPERVISOR=yes`); one decision per cell per interval; journal.
- `scorer.js` — nightly scorecard and weekly Thompson-sampling reallocation.
- `standin/mock_margin_engine.py` — Aether-authored stand-in for the SGX margin engine (tests + box sandbox).
