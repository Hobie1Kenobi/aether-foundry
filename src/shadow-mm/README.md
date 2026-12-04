# Mainnet shadow market maker (XRP/RLUSD)

**mainnet shadow, simulated, no orders, not revenue.**

Step 1 of the owner-approved path (t366u): shadow for 2–4 weeks → graduation bar → a ~100 XRP real
pilot **only** with the owner's explicit later approval. This code places no orders, holds no keys,
and signs nothing. The only network client (`rpc.js`) refuses every method except `server_info`,
`book_offers`, `amm_info`, `account_tx` and `account_info`, refuses key-bearing params, and only talks
to public mainnet hosts (`xrplcluster.com`, then `s2.ripple.com`, `s1.ripple.com`).

## What it does each tick (every 90 s, wall-clock scheduled, one catch-up tick after a gap)

1. Reads the validated XRP/RLUSD CLOB (both sides), the XRP/RLUSD AMM, and the AMM account's
   transactions since our quotes were placed.
2. For each virtual 1000 XRP wallet (start 50/50 XRP/RLUSD), quotes with the sandbox MM strategy
   (`src/perps/strategies/mm.js`) unleveraged: half spreads 20/30/40 bps (the MM_10X/5X/2X spreads),
   2 levels per side, inventory skew, clipped to balances, reserve, and post-only.
3. Simulates fills conservatively (see `sim.js`): only trade-through, at our price, capped by the real
   volume beyond our price, quotes expire after 300 s, no rebate, every placement/refresh pays the
   real fee (12-drop floor; refresh = OfferCancel + OfferCreate).
4. Journals one row to `/workspace/foundry-ops/shadow-mm/journal.jsonl` and saves state.

### SHADOW_MM_HS08CB (per validated ledger, owner-approved t374u)

A fourth wallet, added 2026-12-04, quotes 8 bps around a Coinbase-anchored price (public XRP-USD
websocket ticker, REST fallback). From 13:47 CT it runs on every validated ledger (~3–5 s), not the
90 s loop, so it can follow the ~1-ledger Coinbase lead. Fills use the L3 model in `fill-l3.js`
(queue position, partial fills, half-weight in the landing ledger). If the Coinbase price is older
than 5 s, or the DEX/Coinbase gap is past 1%, quotes are pulled. Compact journal:
`/workspace/foundry-ops/shadow-mm/hs08cb/` (hourly, gzip, 500 MB cap). The 14-day graduation clock
was **not** reset; it still starts at the first HS08CB tick (~13:43 CT). HS20/HS30/HS40 are unchanged.

## Commands

- `npm run shadow:once` — one tick (writes the journal).
- `SHADOW_MM_RUN=yes npm run shadow:run` — the loop (the box runs it via `foundry-ops/shadow-mm-runtime/start.sh`).
- `npm run shadow:scorecard [-- --json]` — graduation metrics and whether the bar is met so far.
- Kill switch: `touch /workspace/foundry-ops/SHADOW-PAUSE`.

## Graduation bar (`policy/shadow-mm-mainnet.json`)

≥ 14 days of coverage, net P&L in XRP after simulated fees > 0, edge versus buy-and-hold > 0, and max
drawdown < 5%. Meeting it only makes a variant eligible to *propose* the pilot.

## Fill-model limits

- CLOB trades that execute and vanish between two snapshots are not seen (under-counts fills, both
  good and adverse). AMM swaps are seen per transaction.
- No queue model: equal-price liquidity never fills us; real queue priority could fill more.
- Our own quotes do not move the real market; a real 60 XRP offer would absorb some flow and change
  the path, and real counterparties may route differently than the AMM-curve estimate assumes.
- AMM price can move from deposits/withdrawals, not just swaps; such moves are counted as flow.
- No latency/ledger-inclusion risk (except the L3 landing-ledger half-weight on HS08CB), no failed
  transactions, no adverse selection beyond what the observed path implies. Real results will likely
  be worse than shadow results. HS08CB still cannot see taker flow that never prints on the ledger.
