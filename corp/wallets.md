# Wallet address book (public addresses only — no seeds)

| ID | Role | Address | Network | Funded |
|----|------|---------|---------|--------|
| W0 | TREASURY | rJ9WRLiHuB6STbRCUqRKVsqKDbrGAbEbVs | XRPL Testnet | yes |
| W1 | MARKET | rsi9kh9Pdkrn16sABjg8yGqZLVuT1qphzS | XRPL Testnet | yes |
| W2 | ATELIER | rLBKyi1NKoXmMXUHPH4ZFZLUKyXfUywKEw | XRPL Testnet | yes |
| W3 | CHANNELS | rB6tyDtACcaihvoHKocuA5snG8H7Hn43Fw | XRPL Testnet | yes |
| W4 | ESCROW | ra9X6T4Fk9qfD8ncKczHaG5GdkYcLcD5pN | XRPL Testnet | yes |
| W5 | R&D | rGpUbsnEjtUijR2WaUGn5W1yDWQ2S9RgKQ | XRPL Testnet | yes |
| W6 | GRANTS | rfnqxYQWKsVGFuWLjky41puXHJkT2v8yTf | XRPL Testnet | yes |
| W7 | XAHAU treasury (hook account) | r9YjdAzgL4hHvqDUeb4sTf4yF2MDQ5kq7h | Xahau Testnet | yes (faucet, 1000 XAH) |
| W8 | EVM | _deferred_ | XRPL EVM Testnet | n/a |
| BUYER | work-ticket client (session-2) | rEbUaXDXZnzR8wJjGqULKn1YLXNd5CARth | XRPL Testnet | yes (faucet) |
| STRANGER | walk-in purchaser (session-4) | rh4c6qMMyafccZrPFCPCN742BNMXfjKYss | XRPL Testnet | yes (faucet) |
| AMM | AETH/XRP pool | r38vkKCnm1rewThLdzuhfNSzcZJkMgVUhi | XRPL Testnet | re-created 2026-11-26 after the reset |
| AMM (pre-reset, wiped 2026-11-25) | AETH/XRP pool | r4nTCaJ83W7HX3dHMrLrWTWCkFBeRSrS4w | XRPL Testnet | historical |
| FOREIGN | x402 outbound counterparty (not a Foundry anchor; do not add to desk `WALLETS`) | r3JbqcVQ4Pov4MhFUMSdnro7s3VgpaqssZ | XRPL Testnet | yes (faucet) |

Seeds live in founder local `.env` only (`/workspace/aether-foundry-secrets/.env`, mode 600 — outside git tree).

## XRPL Devnet placeholders (Day 7)

Opened because `lab/frontier/amendments-devnet.json` (network id **2**, rippled 3.4.1) reports Band C enabled, and `lab/frontier/amendments.json` (network id **1**) reports the same names disabled. These rows are not Testnet anchors. Do not add them to desk `WALLETS`, director NAV, or Testnet P&L. No address was funded or invented.

| ID | Role | Address | Network | Funded |
|----|------|---------|---------|--------|
| D0 | DEVNET treasury (F9 vault owner, F8 sponsor source) | `rEizYPsEi1GMqiV5igtYVGzxsvwEENTFS1` | XRPL Devnet | yes (faucet) |
| D1 | DEVNET depositor / loan counterparty (F9) | `rNk7hv8UekyPCpq4sfgtvxrdTBxa3VLFit` | XRPL Devnet | yes (faucet) |
| D2 | DEVNET sponsoree (F8 create-account; leave unfunded until Sponsor) | `rGK3QfP57LzBzS8KcYHmpBa8NvUHxoxAgV` | XRPL Devnet | no (sponsored create; 1 drop reserve via D0) |
| D3 | DEVNET confidential counterparty (F10) | `rNqcmmEm9TP4pmK7UDHLf21Xr7N4xEHWG8` | XRPL Devnet | yes (faucet) |

Prior faucet-funded D2 `rpxsXpi7UwaPUp7opKkMGHJY6GR7MzsR1m` kept as historical (`D2_FUNDED_*` in box secrets). That address blocked create with `tecNO_SPONSOR_PERMISSION`; DepositPreauth object path already succeeded on it. Active D2 is the fresh unfunded classic address above; create-account Sponsor `tesSUCCESS` hash `002F5E3D285FADCEED03D8CFA602C73363539BFCB1190D30E56BA4F4E3BB8BE4` (ledger `5694766`).

Addresses returned by the Devnet faucet on the Foundry box (public classic addresses only; seeds stay outside git). Faucet: https://xrpl.org/resources/dev-tools/xrp-faucets (Devnet) / `POST https://faucet.devnet.rippletest.net/accounts`. F8/F9/F10 live on network id 2; see pack `RESULTS.md`. Spec notes: `lab/frontier/port-forward.md` / `lab/frontier/DEVNET.md`.

## Week-2 board (XRPL Testnet, public addresses only)

Hunch H1. SignerQuorum **3**. Weights: Director 2, Treasurer 2, Atelier 1, Market 1. Master keys stay enabled. No Xahau twin.

Activated 2026-09-27 on the Foundry box (`SignerListSet` `EDD27C458D314602E6059D8351D2DDA322A5E4BD1FD55602B3D2E667EA970299`). Public addresses also in `machines/governance-board/activated.json`. Seeds stay outside git.

| Persona / key | Weight | Address | Seed env |
|---------------|-------:|---------|----------|
| Director signer | 2 | `rpEpjesFRPcpWWVKoheDT59YKtoA6Xureg` | `SIGNER_DIRECTOR_SEED` |
| Treasurer signer | 2 | `rHG25YbFNqFL9HzVqa9JQhXFY9Zignxznh` | `SIGNER_TREASURER_SEED` |
| Atelier signer | 1 | `rGfkxsMvv833ioy2QjmTXhYF49J94N9WRu` | `SIGNER_ATELIER_SEED` |
| Market signer | 1 | `r4Qc6iUKrLZQwM9sPdPWCCHAK2bcMsrxVr` | `SIGNER_MARKET_SEED` |
| W1 regular key | — | `rDyiGKuMgL2F8S7TjB6m6Wg1pLg5KDPJYY` | `W1_REGULAR_SEED` |
| W2 regular key | — | `rNNzhkcScozB7Nzv3cWCZAEnu6MMC64rmy` | `W2_REGULAR_SEED` |
| W3 regular key | — | `rJRxr1E1Dzz5TXJsCHhwQAm4qS68Y73dQj` | `W3_REGULAR_SEED` |
| W4 regular key | — | `rfXBxqPjprj1J5Ekq5v82D3BDqRm7ms7p2` | `W4_REGULAR_SEED` |
| W5 regular key | — | `rav5cYVarjSaXeeqCbsghMmmVGcJWB5y7Q` | `W5_REGULAR_SEED` |
| W6 regular key | — | `rGjdFjMz577GF4uvb4N9ayCqP5Q74kwVq5` | `W6_REGULAR_SEED` |

## Xahau Testnet split destinations (W7 hook)

These are Xahau accounts. They are not the XRPL Testnet twins and they are not in the desk `WALLETS` map. Public addresses only. Seed env names are placeholders in `.env.example`.

| Role | Share | Address | Seed env | XRPL Testnet twin |
|------|------:|---------|----------|-------------------|
| W7 treasury | hook account | `r9YjdAzgL4hHvqDUeb4sTf4yF2MDQ5kq7h` | `W7_SEED` | none |
| MARKET | 40% | `rUV6zDW72xLRWtECfAivjfQ67EXUE5cq38` | `W7_MARKET_SEED` | W1 `rsi9kh9Pdkrn16sABjg8yGqZLVuT1qphzS` |
| ATELIER | 25% | `rU98zDxthCRjoQLURzhrPJoo2t851gvExk` | `W7_ATELIER_SEED` | W2 `rLBKyi1NKoXmMXUHPH4ZFZLUKyXfUywKEw` |
| R&D | 20% | `rB5jFnmc7BdBAJdquSMwhkTKjJaJGfnB8m` | `W7_RD_SEED` | W5 `rGpUbsnEjtUijR2WaUGn5W1yDWQ2S9RgKQ` |
| GRANTS | 10% | `rHjzEwwBAB7BRwfjFMVGsmGduEahSCPkBh` | `W7_GRANTS_SEED` | W6 `rfnqxYQWKsVGFuWLjky41puXHJkT2v8yTf` |
| SINK | remainder | `rLwvjUEuSBe8PByEnpwWxUryG4KRCXqt6K` | `W7_SINK_SEED` | none |
| Trial payer | n/a | `rKteu2WyN5nm7i8txzw1VCgN14DDGxztC9` | `W7_PAYER_SEED` | none |

HookHash `B9B6A6D5DDCF4212CC046217500AB3D90D54C7E63684F98E7991F4EBA9BC6C09`. SetHook `7DBFE10ECFFDB2ACE8D83CA570ECF64F64712DBDE962B9C6756F83E655273447`. Details: `machines/xahau-split-treasury/RESULTS.md`.

## On-chain identity / issuance (2026-09-27 boot-onchain)

| Item | Value |
|------|-------|
| DID URI (W0) | https://raw.githubusercontent.com/Hobie1Kenobi/aether-foundry/main/corp/charter.md |
| DefaultRipple (W0) | enabled (`Flags` includes `lsfDefaultRipple`) |
| AETH issuer | W0 `rJ9WRLiHuB6STbRCUqRKVsqKDbrGAbEbVs` |
| AETH currency hex | `4145544800000000000000000000000000000000` (ASCII `AETH`, 4-char nonstandard) |
| AMM account | `r38vkKCnm1rewThLdzuhfNSzcZJkMgVUhi` |
| LP token currency | `0330E60FAE706EAD2C7D511D790B07A6F3B89931` (issuer = AMM) |
| Artifact #0 NFTokenID | `000803E8D25E64BC6D436EA502CE71902FE64120C571FCF129D634CE0141DD56` |
| NFT taxon | `20260927` |
| NFT issuer / minter | W2 ATELIER |
| Artifact #1 NFTokenID | `000803E8D25E64BC6D436EA502CE71902FE64120C571FCF13EFDC5CD0141DD57` |
| Artifact #1 holder | BUYER `rEbUaXDXZnzR8wJjGqULKn1YLXNd5CARth` |

Booted 2026-09-27 via faucet + on-chain boot. Explorer: https://testnet.xrpl.org

| Drip Pass NFTokenID | `000803E8D25E64BC6D436EA502CE71902FE64120C571FCF1579B96CC0141DD58` |
| Drip Pass holder | BUYER `rEbUaXDXZnzR8wJjGqULKn1YLXNd5CARth` |
| Epoch Scar NFTokenID | `000803E8D25E64BC6D436EA502CE71902FE64120C571FCF16CA1A7CB0141DD59` |
| Epoch Scar holder | W5 `rGpUbsnEjtUijR2WaUGn5W1yDWQ2S9RgKQ` |
| PayChannel (session-3, settled) | `DCE8401B0DFFE4031FBB15935D0EC33F72B010C8B89E2F60E6E6AC8B0572E9F5` |

| Walk-In NFTokenID | `000803E8D25E64BC6D436EA502CE71902FE64120C571FCF1854F48CA0141DD5A` |
| Walk-In holder | STRANGER `rh4c6qMMyafccZrPFCPCN742BNMXfjKYss` |
| Path-pay (STRANGER) | 50 AETH via AMM; hash `BAF7B71ADCC203985D5686B201CE2E1FA94677D73A59428C02C902747E8C1158` |

| Domain (W0) | `aether-foundry-desk.vercel.app` (AccountSet hash `15D20D72A5BECEE3A84998503F8D357B68D321563959497D2FF629A6D0685F76`, ledger 21096168) |
| Oracle Mid-Ticket NFTokenID | `000803E8D25E64BC6D436EA502CE71902FE64120C571FCF19A5519C90141DD5B` |
| Oracle Mid-Ticket holder | BUYER `rEbUaXDXZnzR8wJjGqULKn1YLXNd5CARth` |
| Oracle quote file | `lab/oracle/2026-09-27-1144.json` |
| F1 OracleSet | W5 document `1`, pair AETH/XRP, scale 8. No `oracle_id` until the box submits. Pack `machines/native-price-oracle/`. |
| F2 Labor MPT | Issuer W5. Symbol `AETH-LABOR`, ticker `LABOR`, cap `1000000`. `mpt_issuance_id` `0000370EA4C3F993CB1B29762088E9F1DB80AC36119504ED` (post-reset; pre-reset `0141DD60…19504ED` wiped). W2 authorized (Flags `2`). Pack `machines/labor-mpt/`. |

| LP Badge v0 NFTokenID | `000803E8D25E64BC6D436EA502CE71902FE64120C571FCF1B3732AC80141DD5C` |
| LP Badge bound issuer | `ra4pmMwGr3ceS4DohforbEMaaQ25iNkRdf` (XRPL Testnet, not W2; post-reset 2026-11-29) |
| LP Badge bound holder | `rh6KKn3bDukLFKwMo3MfEj1CGXoCW7qKAe` (XRPL Testnet, not W1) |
| LP Badge bound door | `raGDwFn8u4e75YwqNjHzT5wyNBwXKHoYAZ` (DepositAuth on; DepositPreauth `610BC03D…1F66450`) |
| LP Badge bound stranger | `rwKAkjm5Ba8DRE8RjxqMkeb8h6TYdZ8ny4` |
| LP Badge bound credential | `8C1B411DDCC3A8FC4C51F629EBB443DE6E5F8E2F70457B36A3500DE494F1E8E0` (created, used, deleted by design) |
| LP Badge bound (pre-reset, wiped) | issuer `rPXJ…o5Cn`, holder `rLDb…Rwm`, door `r3UB…tFQ`, stranger `rUpV…jNj`; record in `lab/reset-2026-11-25/lpb-pre-reset/` |
| LP Badge holder | W1 `rsi9kh9Pdkrn16sABjg8yGqZLVuT1qphzS` |
| LP Badge mint | `A8185AFA42F082A85792D3AF534A852B7060726D44A29420C14DD4A673E36E5C` |

## Post-reset rebuild (2026-11-26 / 2026-11-29)

Ripple wiped XRPL Testnet on 2026-11-25. Same addresses were re-funded; object IDs are new. Full step log with hashes: `lab/reset-2026-11-25/rebuild-log.jsonl`.

| What | Post-reset value |
|---|---|
| AMM AETH/XRP | `r38vkKCnm1rewThLdzuhfNSzcZJkMgVUhi` (create `775704F5E7FA9BD11BCED515E14F69E8CB5AFCE99711DDD73E36351AC5DB5DD9`) |
| AETH outstanding | 10,100 (W1 incl. pool 9,950 with LPB_HOLDER's 50 reissued to W1; W4 50; BUYER 50; STRANGER 50) |
| Walk-In NFTokenID | `000803E8D25E64BC6D436EA502CE71902FE64120C571FCF1332EB6A6000036FE` |
| Walk-In sell offer (10 XRP, open) | `AE9CC8F126B7A5F23B36A3662AC8F53B7C300D173A8F517BB3DCBD3A1DC46D5B` |
| Artifact #0 NFTokenID (W2) | `000803E8D25E64BC6D436EA502CE71902FE64120C571FCF1483447A5000036FF` (mint `2FDBF987B5453A81F42BCF4DAAF6B8483D005A81779DABF3293809D340599728`) |
| Oracle doc 1 (W5) | `oracle_id` `7CD1AB908C3A8D2E3C426E0D3083F4DD9A8A3A753AA60EB73682AA11A06DFA4E` |
| Labor MPT | `0000370EA4C3F993CB1B29762088E9F1DB80AC36119504ED` |
| CDS PermissionedDomain | `99349A0CDE603F76CFB9131684EE1AC02F5D6A740BD71064F509C46BBDFD774D` |
| RLUSD lines | Skipped: Ripple's Testnet RLUSD issuer `rQhWct2f…9iLKV` does not exist after the reset. |
| LP-badge-bound door | Rebuilt 2026-11-29 with 4 new faucet accounts (see LP Badge bound rows). PASS `47DA600D…4ECC3`, revoked FAIL `B2156AE4…72AE67` (`tecBAD_CREDENTIALS`). |
