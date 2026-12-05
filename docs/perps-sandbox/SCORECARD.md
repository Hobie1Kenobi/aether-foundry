# Perps practice sandbox — scorecard

> **Sandbox. Stand-in margin engine. House practice, not revenue.**
> Twelve Foundry-owned practice wallets trade XRP-USD perpetuals against each other on a private
> copy of LemonTree's open-source `xrpl-perp-dex` exchange running on the box (XRPL **Testnet** only).
> The exchange's real margin engine is an SGX enclave in a private repo that cannot run here, so
> positions, PnL, funding and liquidations come from an Aether-authored **stand-in engine**
> (`src/perps/standin/mock_margin_engine.py`). Numbers here teach the agents *our* rules, not
> LemonTree's. Deposits are real Testnet XRP sent to a sandbox escrow; nothing touches W0–W6 or mainnet.

## Cells (policy/perps-sandbox.json)

| strategy | 2x | 5x | 10x | idea |
|---|---|---|---|---|
| trend | TREND_2X | TREND_5X | TREND_10X | EMA(5)/EMA(20) crossover on the index; long above, short below, flat in a 0.05% band |
| meanrev | MEANREV_2X | MEANREV_5X | MEANREV_10X | fade |z| >= 1.5 against a 20-sample mean; flatten inside |z| <= 0.3 |
| carry | CARRY_2X | CARRY_5X | CARRY_10X | take the side that receives funding: premium (mark-index)/index > +0.02% -> short (XRP collateral makes it ~delta-neutral), < -0.02% -> long |
| mm | MM_2X | MM_5X | MM_10X | two quote levels per side around the index, half-spread 0.4% / 0.3% / 0.2%, inventory skew, one-sided at the inventory cap |

## Caps (enforced by `src/perps/supervisor.js` + `src/perps/risk.js`)

- ≤ 50 XRP collateral per cell (a cell holding more does not trade); ~40 XRP deposited each.
- Leverage fixed per cell; notional ≤ equity × leverage (budget = equity × leverage × 0.8 × bandit weight).
- Reduce legs are sent at **20x**: the upstream order pre-check reserves margin even for a reducing order,
  and upstream's position-close endpoint / `reduce_only` are switched off.
- 50% drawdown from a cell's high-water → flatten (20x IOC within 1% of mark) and pause.
  Resume: `node src/perps/supervisor.js --resume <CELL>` with the runtime env.
- Daily order cap 800 per cell (CT day). Global kill: `touch /workspace/foundry-ops/PERP-PAUSE`.
- Refuses to start, and skips every tick, unless XRPL `server_info.network_id === 1`.
- Upstream quirk kept visible in the journal: a maker's fill is opened at the *taker's* leverage.

## Metrics (nightly, `src/perps/scorer.js`)

Per cell and CT day: return (end/start equity − 1), Sharpe (annualized, hourly equity returns), max
drawdown, liquidations (stand-in engine event journal), funding PnL (positive = received), fees, orders,
fills. Daily cards: `/workspace/foundry-ops/perps/scorecards/YYYY-MM-DD.{json,md}` and `latest.md`.

## Weekly bandit

Thompson sampling: each cell gets Beta(1 + wins, 1 + losses) where a win is a day with positive return and
no liquidation (last 7 daily cards). The sampled values map to risk weights in [0.2, 1.0]
(`/workspace/foundry-ops/perps/state/allocation.json`). Weights scale a cell's notional budget only; the
bandit never changes leverage and never moves XRP between wallets (withdrawals need the real enclave).

## Journal

`/workspace/foundry-ops/perps/journal.jsonl` — one row per cell per tick: market (mark, index, best bid/ask),
account (equity, net size, collateral, used margin, uPnL, realized, fees, funding), budget, strategy reason,
target, every order with fills, decision, `sandbox: true`. No seeds or keys are ever written.

## Snapshot

_First live ticks are recorded in the PR description; daily cards are generated on the box._
- Cell-to-cell transfers (`npm run perps:transfer`, owner-approved only): a journal `transfer` event, never PnL and never a capital injection; the scorecard shows them in their own section and nets the collateral change out of profit and drawdown. Guards: no PERP-PAUSE, neither cell paused, donor keeps >= 25 XRP, destination <= 50 XRP, idempotency key, all-or-nothing. Engine/escrow bookkeeping only (no on-ledger tx).
