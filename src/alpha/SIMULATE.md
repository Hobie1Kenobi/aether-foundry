# Bridge-route simulation (mainnet `simulate`, unsigned, nothing submitted)

Run: 2026-12-05T22:28:53.836Z to 2026-12-05T23:02:31.709Z (UTC), 322 samples, 9 rounds every 4 min, host s2.ripple.com (xrplcluster.com and s1.ripple.com also accepted `simulate` in a probe). Script: `src/alpha/simulate.js` (ALPHA_SIM_RUN=yes to run, ALPHA_SIM_SUMMARY=yes to summarise). Raw rows: `alpha-data/bridge/simulate/sim-*.jsonl`.

Variants (all tfPartialPayment, same SendMax = what ripple_path_find says delivers `size` XRP-equivalent): a = pathfinder paths, b = forced XRP bridge + tfNoRippleDirect, c = default path (direct book + AMM), d = bridge + default. Real offer-free public accounts; simulation includes issuer transfer fees. `b-a` = bridge fill vs pathfinder fill in bps (median [min,max]); ok = simulate tesSUCCESS share.

| pair | XRP size | n | b vs a median bps [min, max] | b>a by 10bps | ok a/b/c/d | bridge vs mid | default vs mid |
|---|---|---|---|---|---|---|---|
| EUR GH>RLUSD | 25 | 9 | 487 [474, 521] | 1 | 1/1/1/1 | -68 | -536 |
| EUR GH>RLUSD | 75 | 9 | 493 [479, 523] | 1 | 1/1/1/1 | -68 | -540 |
| EUR GH>RLUSD | 250 | 9 | 510 [490, 557] | 1 | 1/1/1/1 | -147 | -625 |
| EUR GH>USD BS | 25 | 9 | 754 [704, 801] | 1 | 0.778/0.778/0.778/0.778 | -164 | -872 |
| EUR GH>USD BS | 75 | 8 | 649 [600, 698] | 1 | 0.875/0.75/1/0.875 | -590 | -1158 |
| EUR GH>USD BS | 250 | 8 | 486 [458, 564] | 1 | 1/1/1/1 | -732 | -1158 |
| EUR GH>USD GH | 25 | 9 | 1023 [978, 1117] | 1 | 0.889/0.778/0.778/0.778 | -116 | -1052 |
| EUR GH>USD GH | 75 | 9 | 971 [923, 1064] | 1 | 0.778/0.778/0.778/0.778 | -163 | -1052 |
| EUR GH>USD GH | 250 | 9 | 730 [700, 820] | 1 | 0.889/0.889/0.889/0.889 | -381 | -1052 |
| RLUSD>EUR GH | 25 | 9 | 69 [49, 129] | 1 | 1/1/1/1 | -80 | -145 |
| RLUSD>EUR GH | 75 | 9 | 55 [35, 81] | 1 | 1/1/1/1 | -91 | -145 |
| RLUSD>EUR GH | 250 | 9 | 51 [28, 60] | 1 | 1/1/1/1 | -95 | -145 |
| RLUSD>USD BS | 25 | 9 | 37 [-48, 112] | 0.75 | 1/0.889/1/0.889 | -110 | -206 |
| RLUSD>USD BS | 75 | 9 | -64 [-143, 16] | 0.111 | 1/1/1/1 | -204 | -206 |
| RLUSD>USD BS | 250 | 9 | -148 [-221, -67] | 0 | 1/1/1/1 | -284 | -206 |
| RLUSD>USD GH | 25 | 9 | 443 [370, 515] | 1 | 1/1/0.889/0.889 | -67 | -490 |
| RLUSD>USD GH | 75 | 9 | 404 [320, 468] | 1 | 0.889/0.889/0.889/0.889 | -106 | -491 |
| RLUSD>USD GH | 250 | 9 | 246 [174, 321] | 1 | 1/1/1/1 | -252 | -489 |
| USD BS>EUR GH | 25 | 9 | 753 [728, 818] | 1 | 0.889/0.889/0.889/1 | 213 | -518 |
| USD BS>EUR GH | 75 | 9 | 626 [570, 687] | 1 | 1/1/1/1 | -271 | -805 |
| USD BS>EUR GH | 250 | 9 | 492 [208, 584] | 1 | 1/1/0.778/0.778 | -328 | -844 |
| USD BS>RLUSD | 25 | 9 | 1123 [1034, 1206] | 1 | 1/1/1/1 | -93 | -1031 |
| USD BS>RLUSD | 75 | 9 | 1012 [946, 1083] | 1 | 1/1/1/1 | -188 | -1041 |
| USD BS>RLUSD | 250 | 9 | 946 [619, 1022] | 1 | 1/1/1/1 | -240 | -1087 |
| USD BS>USD GH | 25 | 9 | no pathfinder route (default path dry) | - | 0/1/0/1 | -136 | - |
| USD BS>USD GH | 75 | 9 | no pathfinder route (default path dry) | - | 0/1/0/1 | -271 | - |
| USD BS>USD GH | 250 | 9 | no pathfinder route (default path dry) | - | 0/1/0/1 | -456 | - |
| USD GH>EUR GH | 25 | 9 | 508 [488, 575] | 1 | 1/1/1/1 | -116 | -592 |
| USD GH>EUR GH | 75 | 9 | 493 [436, 570] | 1 | 1/1/1/1 | -131 | -592 |
| USD GH>EUR GH | 250 | 9 | 487 [415, 568] | 1 | 1/1/1/1 | -136 | -592 |
| USD GH>RLUSD | 25 | 9 | 1650 [1564, 1739] | 1 | 1/1/1/0.889 | -50 | -1458 |
| USD GH>RLUSD | 75 | 9 | 1664 [1637, 1750] | 1 | 0.889/0.889/0.889/0.889 | -46 | -1467 |
| USD GH>RLUSD | 250 | 9 | 1664 [1576, 1751] | 1 | 1/1/1/1 | -48 | -1468 |
| USD GH>USD BS | 25 | 9 | no pathfinder route (default path dry) | - | 0/1/0/1 | -141 | - |
| USD GH>USD BS | 75 | 9 | no pathfinder route (default path dry) | - | 0/1/0/1 | -233 | - |
| USD GH>USD BS | 250 | 9 | no pathfinder route (default path dry) | - | 0/1/0/1 | -310 | - |

## Round trips (A to B then B to A, same size, same round)

| pair | size | bridge both ways bps (median / best) | default both ways bps |
|---|---|---|---|
| EUR GH<>RLUSD | 25 | -145 / -105 | -672 |
| EUR GH<>RLUSD | 75 | -160 / -151 | -677 |
| EUR GH<>RLUSD | 250 | -244 / -213 | -760 |
| EUR GH<>USD BS | 25 | -319 / -313 | -1642 |
| EUR GH<>USD BS | 75 | -527 / -516 | -1642 |
| EUR GH<>USD BS | 250 | -877 / -693 | -1642 |
| EUR GH<>USD GH | 25 | -230 / -185 | -1582 |
| EUR GH<>USD GH | 75 | -288 / -281 | -1582 |
| EUR GH<>USD GH | 250 | -515 / -481 | -1582 |
| RLUSD<>USD BS | 25 | -202 / -192 | -1215 |
| RLUSD<>USD BS | 75 | -388 / -380 | -1225 |
| RLUSD<>USD BS | 250 | -521 / -509 | -1271 |
| RLUSD<>USD GH | 25 | -113 / -106 | -1875 |
| RLUSD<>USD GH | 75 | -157 / -152 | -1883 |
| RLUSD<>USD GH | 250 | -299 / -293 | -1885 |
| USD BS<>USD GH | 25 | -276 / -276 | - |
| USD BS<>USD GH | 75 | -499 / -498 | - |
| USD BS<>USD GH | 250 | -752 / -752 | - |

## Persistence (median b vs a per round)

- round 1 22:28Z: 569 bps, bridge better by 10bps+ in 90% of 30 samples
- round 2 22:32Z: 550 bps, bridge better by 10bps+ in 90% of 30 samples
- round 3 22:36Z: 501 bps, bridge better by 10bps+ in 92% of 25 samples
- round 4 22:40Z: 512 bps, bridge better by 10bps+ in 93% of 29 samples
- round 5 22:44Z: 508 bps, bridge better by 10bps+ in 93% of 28 samples
- round 6 22:48Z: 508 bps, bridge better by 10bps+ in 93% of 30 samples
- round 7 22:52Z: 498 bps, bridge better by 10bps+ in 93% of 27 samples
- round 8 22:56Z: 524 bps, bridge better by 10bps+ in 93% of 30 samples
- round 9 23:00Z: 490 bps, bridge better by 10bps+ in 96% of 26 samples

Simulate result codes: a:telCAN_NOT_QUEUE 10, a:tesSUCCESS 258, b:telCAN_NOT_QUEUE 13, b:tesSUCCESS 309, c:tecPATH_DRY 54, c:telCAN_NOT_QUEUE 13, c:tesSUCCESS 255, d:telCAN_NOT_QUEUE 15, d:tesSUCCESS 307

## Verdict

The pathfinder quirk is real and stable: ripple_path_find returned the direct IOU/IOU book as its best route on s2.ripple.com in every sample where it returned anything (a first probe through xrplcluster.com sometimes returned XRP paths), and its fill equalled the default path. Forcing the XRP bridge improved the fill by about 250-1,660 bps on most pairs for the same input (after transfer fees). Exceptions: RLUSD to USD.Bitstamp at 75/250 XRP (direct was 64/148 bps better; bridge+default never lost), and USD.Bitstamp <-> USD.GateHub where the pathfinder found no route and the default path was dry, so only the bridge fills. But it is not arbitrage: every A to B to A loop loses 110-880 bps even taking the best route each way, and the bridged rate itself sits 50-250 bps below the XRP-book mid. It is a savings for payers (a routing service or our own conversions), not a source of free profit.
