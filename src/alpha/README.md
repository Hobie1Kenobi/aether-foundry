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
