# RESULTS — LP Badge Bound

**Network:** XRPL Testnet  
**Enforcement:** Credentials + DepositPreauth  
**Honor-system:** **no** for the door. The v0 NFT remains honor-system and was not modified.

## Amendment probe

Live `feature` + `server_info` on `https://s.altnet.rippletest.net:51234` before the trial.

| Check | Result |
|-------|--------|
| rippled | 3.4.1 |
| network id | 1 |
| `Credentials` `1CB67D082CF7D9102412D34258CEDB400E659352D3B207348889297A6D90F5EF` | **enabled** |
| `DepositPreauth` / `DepositAuth` | **enabled** |
| Enabled amendment whose name contains `Hook` | **none** (107 amendments scanned) |
| Chosen primitive | **Credentials**. Hooks were not faked. AMM stayed on this testnet. |

TokenEscrow is also enabled. An escrow condition is a crypto-condition, not an LP predicate, so it does not bind the trust line. It was not used as the gate.

## On-chain trial

Validated on XRPL Testnet, rippled 3.4.1, 2026-09-27. Raw rows: `trial.json` and `lab/ledger-log.jsonl`.

| Account | Address | Not this anchor |
|---------|---------|-----------------|
| Issuer | `rPXJrQEJN2K9grJJBqQHQ2V5nazcZQo5Cn` | not W2 |
| Holder | `rLDbAi71mciJwCDKyTn6dohD3ypDsMLRwm` | not W1 |
| Door | `r3UBPs7Lakfic2Mjq2QcgSqwfn6iYVGtFQ` | new |
| Stranger | `rUpVvDQWBQVvrdazFZfb6E7DPmoafN2jNj` | new |

LP after `AMMDeposit`: **4062.1154719097** (≥ 1000). LP after `AMMWithdraw`: **0**. Credential id `CF1E832E647C8B753B29D848651494AC64D6E5B7E3D3820F65EE7EFCCC2FB935` matched the keylet computed in `src/lp-badge-bound-guard.js` and is no longer on the ledger.

| Step | Engine | Ledger | Hash |
|------|--------|--------|------|
| AETH TrustSet | tesSUCCESS | 21100645 | `4B1A69114B1D21E2B9B4146CC19C2F376CEA5488487135CE42F8D73235FFA367` |
| Buy 50 AETH | tesSUCCESS | 21100647 | `C09E87E00DCF3CAA594E3FF7D947891AC7D61501C0D85AE6884C1FCDE2CA8249` |
| AMMDeposit | tesSUCCESS | 21100648 | `1FDDE1A94C759554DE3F1B8D457F7D6E0338F9AEF01E177B5671345803605AF0` |
| DepositAuth | tesSUCCESS | 21100650 | `DB7761E2E2B1D945E317CEDB1552EF54BA7FDF5C10ECB20717ECCD6B4020146C` |
| DepositPreauth | tesSUCCESS | 21100652 | `EB4387CB79C01E17C16AD66C4287E3DC208EBFAFDF066F2429D58906EEE2103B` |
| Stranger payment, no credential | **tecNO_PERMISSION** | 21100654 | `27AE8639E52729C1085D9D36C8E36145450502F580E4D0894804DCC01B1C6C92` |
| CredentialCreate (LP 4062.12) | tesSUCCESS | 21100655 | `12529E5C6324D9316F6D61F29BDE878F47AC8EB33108B7FAF2E57DDA5845EAA1` |
| CredentialAccept | tesSUCCESS | 21100657 | `831D1F016204F59C0B005B22CD734319D0DCFBF3CB1A414B2097736716ADBCA5` |
| Holder payment, credential exists, id omitted | **tecNO_PERMISSION** | 21100659 | `311CBEA7D2008ADE45093067A4536CE771DCD55439D930BD128F953C684DE944` |
| Holder payment, `CredentialIDs` presented | **tesSUCCESS** | 21100661 | `D21E08CC086310E2FA15B1F0E717FEF406F8BD3EF29ED5137AE9ACC64875FED2` |
| AMMWithdraw all trial LP | tesSUCCESS | 21100663 | `943FD9A5DAB346623F3C6E18FD159950F91EBC68DA9092E1CBDA3DD986CD1F60` |
| CredentialDelete (LP 0) | tesSUCCESS | 21100664 | `F02F11856EAA7BB22E66017AFAD985838C7FC27CAEF64B0F5F425028F99187AB` |
| Holder payment, stale credential id | **tecBAD_CREDENTIALS** | 21100666 | `919C1C7721EB178EBD4BC95DE35817D0F5410E3F5EA7FB6C08EE4CCA4437EE48` |

`deposit_authorized` with the id before the delete was true, and without an id was false. After the delete the same id returns `badCredentials`.

W1 `rsi9kh9Pdkrn16sABjg8yGqZLVuT1qphzS` was not a signer. Its 500000 LP and the v0 NFT were not moved.

## Follow-ups (not this cut)

| Machine | Why it is still open |
|---------|----------------------|
| `lp-badge` v0 NFT on W1 | Still unbound. Binding that token would not make `DepositPreauth` consult it. W1's 500000 LP was left in place. |
| `oracle-mid-ticket` | Quote in the URI is still operator-attested. A credential or hook on quote expiry is a different predicate and was not folded in. |
| Xahau hook that reads LP in the same execution | Stronger atomicity, but only on a ledger that holds the LP. This testnet has no Hooks amendment. Not started. |

## Post-reset trial (2026-11-29)

Ripple wiped XRPL Testnet on 2026-11-25 and the LPB seeds were not in the secrets file, so the door was rebuilt with four new faucet accounts (`faucet.altnet.rippletest.net`; XRPL Labs `wss://testnet.xrpl-labs.com` has no faucet and was the submit server). Pre-reset record: `lab/reset-2026-11-25/lpb-pre-reset/`. Same script, `npm run lp-badge:bound -- --record`, rippled 3.4.1, network id 1. `submitTx` now signs and submits once; an uncertain result is looked up by hash before anything else happens (no blind retries).

| Account | Address | Faucet hash |
|---------|---------|-------------|
| Issuer | `ra4pmMwGr3ceS4DohforbEMaaQ25iNkRdf` | `C40D7CFBB90539AE2E256ED452E874AC4DF4597299B99DC0CF2E4CAE25543F12` |
| Holder | `rh6KKn3bDukLFKwMo3MfEj1CGXoCW7qKAe` | `6456B01B9C67D69E2332F342BB317103CE32A9ED4F019328498BC641BE74A0BB` |
| Door | `raGDwFn8u4e75YwqNjHzT5wyNBwXKHoYAZ` | `095CF75C520029577C2DB68D34FFAA90020194D9087DB00D6487568201F9FCF0` |
| Stranger | `rwKAkjm5Ba8DRE8RjxqMkeb8h6TYdZ8ny4` | `7E1A7E53D4E5080EE841CB1A303EE9C1D049646AD33C663EFE11E85E95327D76` |

| Step | Hash | Engine | Ledger |
|------|------|--------|--------|
| Holder TrustSet AETH | `219A01366C69074E785D25471F08ADBDCF8ACF4973CE0F4EABE20A31DD424339` | tesSUCCESS | 95388 |
| Holder buys 50 AETH via AMM (0.544252 XRP) | `665CB833CF485B976C7E34A428482C0973EE3348B9A6C6F5DEF22AA609C523AE` | tesSUCCESS | 95390 |
| AMMDeposit tfTwoAsset (40 AETH + 0.437691 XRP → LP 4184.0063448211) | `1425584D20B1551A1249731244C15D113404F2997D68B5AB620FCD467462E095` | tesSUCCESS | 95392 |
| Door AccountSet DepositAuth | `9122CE1ED48654F043701CED6EE71E8B85EE9EE76BEAD08928E4395EAE24589F` | tesSUCCESS | 95393 |
| Door DepositPreauth `aether-lp-ok` | `18871D0C4811171876BE4F895162E31940392B9AC41F403D30964FFA85BB5BF6` | tesSUCCESS | 95395 |
| Stranger → door | `A15CA4BC72328BDCA6A9B5ADCA483B75DA167E6010014F0E081BD1CBC129A8BC` | tecNO_PERMISSION | 95397 |
| CredentialCreate | `3580049ED46A49C0B3A0CB54295FA5AEA8101B303CD64D3C228C9DC97A2D5B3C` | tesSUCCESS | 95399 |
| CredentialAccept | `2CAD82A6CC34C39F5F2759DE2812E71C97ACD2335A9E98365F3524FB62523C5C` | tesSUCCESS | 95400 |
| Holder → door, no CredentialIDs | `8788B014CD16711CE77EE5B3C608B0195C0307F47236DC6B0E3C76E259AE370A` | tecNO_PERMISSION | 95402 |
| Holder → door + CredentialIDs (PASS, 0.1 XRP) | `47DA600D5C891351FE37761F71E6970A9E998CC97A9122228A165D11F747ECC3` | tesSUCCESS | 95403 |
| AMMWithdraw tfWithdrawAll (LP → 0) | `F199723EA1769EF5C9E001EA55B9A62ACF931CEEF8DD999727E32498FDEB83EC` | tesSUCCESS | 95405 |
| CredentialDelete | `834946B71323B2AF9073F7D91DFC7247AE780DBF7DB91E3FCD736A7669B427DF` | tesSUCCESS | 95407 |
| Holder → door + stale id | `B2156AE4BB0FAA3A1E7DE809EA2270A36B9D83CF7EB89503BFAA6430FD72AE67` | tecBAD_CREDENTIALS | 95409 |

Credential id `8C1B411DDCC3A8FC4C51F629EBB443DE6E5F8E2F70457B36A3500DE494F1E8E0` (deleted by design). Door DepositPreauth object `610BC03D2EF7AA84530D3BC384ADAEB25671D1EDC8C53FDDEA5D5282B1F66450` stays in place. `deposit_authorized`: with credential true, bare false, after delete `badCredentials`.

Pool `r38vkKCnm1rewThLdzuhfNSzcZJkMgVUhi` (XRP / AETH / LP):

| Ledger | XRP | AETH | LP | Note |
|--------|-----|------|----|------|
| 95387 | 51.783389 | 4923.542951524584 | 504933.401466971 | before |
| 95388 | 52.783389 | 4923.542951524584 | 509773.3657734317 | W1 single-asset 1 XRP deposit (W1 supervisor, not this trial) |
| 95391 | 53.327641 | 4873.542951524584 | 509773.3657734317 | after holder buy |
| 95404 | 53.765332 | 4913.542951524584 | 513957.3721182528 | holder LP in |
| 95409 | 53.327642 | 4873.542951524584 | 509773.3657734317 | after withdraw |

The holder keeps ~50 AETH bought from the pool (no new issuance; outstanding stays 10,100). Seeds: `/workspace/aether-foundry-secrets/.env` only.
