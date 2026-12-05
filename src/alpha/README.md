# src/alpha — XRP order-book research desk (mainnet READ-ONLY, shadow/simulation only, not revenue)

Nothing in this folder can sign, submit, or load a key. The only XRPL client (`ws-readonly.js`) allows
`server_info, subscribe, unsubscribe, book_offers, amm_info, account_info, ping, ledger(light)` to
`xrplcluster.com, s1/s2.ripple.com, xrpl.ws`, refuses secret/blob params, and checks `network_id === 0`.

| File | What it does |
|---|---|
| `recorder.js` | Always-on recorder. L3 = every offer (Account, Sequence, price, size) from `book_offers` snapshots kept live from the books/accounts tx streams (new / part / fill / cxl / rm). L2 = top 30 aggregated levels per side, once per validated ledger. AMM pool balances + fee per pair. Issuer TransferRate. Coinbase XRP-USD WS ticker + Kraken/Coinbase REST as a lead-lag reference only. One pair re-snapshotted every 3 ledgers to stay honest (funding changes are invisible in the stream); `recon_checks/recon_match` in the status file measure how well the stream reconstruction matched. |
| `store.js` | Hourly JSONL under `/workspace/foundry-ops/alpha-data/raw/`, gzip when the hour closes, total cap `ALPHA_CAP_MB` (default 4000 MB, oldest deleted first). |
| `replay.js` | Loads recorded ledgers (+ their tx events) in order. |
| `liquidity.js` | Execution through CLOB + AMM the way the payment engine does it (best rate first; AMM only while its marginal rate beats the next level), TransferRate on the IOU we send. |
| `detectors.js` | a) AMM vs CLOB arb, b) 3- and 4-leg loops across XRP / RLUSD / USD.Bitstamp / USD.GateHub + auto-bridge check, c) order-flow imbalance, queue depletion, walls and pulls from L3, d) CEX lead-lag and stale offers after CEX moves. Every candidate: ledger, time, size at depth, fees, net, and whether it was still there one ledger later. |
| `backtest.js` | Replay of strategies with ledger batching (decide on N, land in N+1 at the earliest, half weight in the landing ledger), L3 queue position, partial fills, 12-drop fees. Passive MM, CEX-lead taker, arb takers, capacity curves, decay by third. |
| `learn.js` | Mistakes ledger for the perps sandbox + shadow MM + replayed MM (cause-tagged, per-cause cost) and a bounded walk-forward UCB tuner. |
| `report.js` | One run of everything; writes `alpha-data/{opps,mistakes,learning,reports}`. `--learn` adds one learning step. |

Learning policy: `policy/alpha-learning.json`. Auto-apply ONLY to the paper MM (`alpha-data/learning/state.json`),
inside hard bounds, max 50% step, rolled back automatically when the next unseen hour is worse; every change is
appended to `alpha-data/learning/changes.jsonl` with before/after and evidence. Perps cells and the shadow-MM HS
variants get proposals only (`alpha-data/learning/proposals.json`).

Runtime: `/workspace/foundry-ops/alpha-runtime/start.sh` (recorder) and `start-learner.sh` (30-min loop),
both started by `ensure-up.sh`. Kill switch: `touch /workspace/foundry-ops/ALPHA-PAUSE`.

## Bridge scanner (added 2026-12-05, t376u)

`src/alpha/bridge.js` is a sibling process, mainnet READ-ONLY like the recorder. It runs the recorder engine with a custom
sink over 10 books: the recorder's six plus GateHub EUR (Bitstamp EUR's book was 5-XRP dust, so it's left out). It
connects to xrplcluster.com with s2.ripple.com as failover. Nothing is copied into raw/. Each validated ledger,
`bridge-detect.js` tests four hypotheses at 25/75/250 XRP-equivalent, net of TransferRate and 12 drops:

- H1 auto-bridge mispricing: direct CLOB vs XRP-bridged vs AMM vs combined, with round trips over every route pair.
- H2 USD.BS / USD.GH / RLUSD parity via XRP and 3-leg loops.
- H3 consumed-offer flow by leg/hour/tx type, with maker spread vs the previous mid.
- H4 offers left stale after a Coinbase move (basis-adjusted; books with a median spread >25 bps are skipped).

Survival is the number of consecutive ledgers a gap stays positive. Throttled `ripple_path_find` (1 per 15 s on its own
s2 socket) checks the public pathfinder against the book model. Output: `alpha-data/bridge/opps-*.jsonl` (g = gap seen,
c = gap closed with survival, s = stale event, pf = path_find), `summary.json`, `feed-status.json`; cap 300 MB.
Start with `alpha-runtime/start-bridge.sh`; ensure-up.sh supervises it. ALPHA-PAUSE stops ledgers and path_find.
`report.js` replays the window through the same detector and adds `bridge` to latest.json, the mistakes ledger
(missed gaps) and the daily line.

## Coinbase reference feed (hardened 2026-12-05, t376s3777)

`src/alpha/cex-feed.js` is the shared public XRP-USD feed used by the recorder and SHADOW_MM_HS08CB.
It subscribes to Coinbase `ticker` and `heartbeat`, force-reconnects after 8 s of silence (or 20 s
without a ticker), and falls back to Coinbase REST and Kraken, flagged as `source=rest|kraken` with
`ws_idle_ms` in health counters. Root cause of the 2026-12-04 13:36 CT stall: the old socket stayed
open with no close event after a ~52 s event-loop hiccup, and nothing watched for a silent stall, so
`cbw` froze at 0.7798/0.7799 for 26+ hours while REST/Kraken stayed fresh. `cexMid` already ignored
`cbw` older than 15 s; the watchdog is what actually brings the websocket back.

## Route optimizer + direct-book flow (src/alpha/router/, runs inside the bridge process)

MAINNET READ-ONLY. Model work is pure; verification is **unsigned `simulate`** + `ripple_path_find` over HTTPS:443 through
the simulate desk's guarded `Rpc` (allow-listed methods, no sign/submit, no key or signature fields), >= 400 ms between calls.

- `routes.js`: for A->B at 25/75/250 XRP-eq (plus 1,000 for XRP<->RLUSD) enumerates direct CLOB, AMM-only, book+AMM, 2-hop via
  XRP/RLUSD/USD.BS/USD.GH/EUR.GH, 3-hop, and 2-3-way splits over routes that share no book (10% grid; the direct book is always
  a split candidate). TransferRate on every IOU sent, AMM fee in pool math, 12-drop fee. Learned calibration factors
  (simulated/predicted, EMA, outliers ignored, applied after 3 observations) re-rank routes.
- `verify.js`: unsigned Payment per route (default path; `Paths` + tfNoRippleDirect for forced routes; multiple paths for
  splits), partial payment, SendMax = model input; XRP legs are self-payments. Pathfinder comparison every round.
- `runner.js`: per ledger ranks every combo, writes `rw` (winner change) and `rs` (snapshot every 15 ledgers) rows and `df`
  (direct-book consumption) rows to `alpha-data/bridge/router/router-*.jsonl`; every 20 s verifies one combo (winner changes
  first): top 1-3 distinct transactions + pathfinder (`rv` rows), updates `router/calibration.json`. ALPHA-PAUSE stops it.
- `directflow.js`: every Payment/OfferCreate that consumed IOU/IOU offers vs the XRP-bridged fair and the executable bridge
  for the same size; per-owner earnings/day; naive-taker share; "be the offer" backtest net of TransferRate, exit through
  XRP and parity-vol inventory risk.
- `backfill.js`: recorder raw replay (USD books) + account_tx of current EUR.GH resting owners (3 days) ->
  `router/directflow-backfill.json`.
- `report.js`: router section + daily line; learner memory `learning/router-winners.json` (pair|size|CT hour),
  `router-changes.jsonl`, `router-calibration.jsonl`.
Env: `BRIDGE_ROUTER=off`, `ROUTER_VERIFY=off`, `ROUTER_VERIFY_MS` (20000), `ROUTER_GAP_MS` (500, min 400), `ROUTER_CAP_MB` (120).
