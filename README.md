<p align="center">
  <img src="docs/brand/aether-foundry-logo.png" width="720" alt="Aether Foundry — Liberty ChainGuard. Hex forge and chain network mark in navy, cyan, and gold.">
</p>

# Aether Foundry

> **Testnet reset (2026-11-25):** Testnet history before 2026-11-25 was wiped by Ripple's reset; hashes below are historical and no longer resolve. The post-reset rebuild (same addresses, new AMM `r38vkKCnm1rewThLdzuhfNSzcZJkMgVUhi`, new object IDs) is recorded in `lab/reset-2026-11-25/`.

[![XRPL Testnet only](https://img.shields.io/badge/XRPL-Testnet%20%2F%20altnets%20only-5b21b6)](https://testnet.xrpl.org)
[![Desk read-only](https://img.shields.io/badge/desk-read--only-0f766e)](https://aether-foundry-desk.vercel.app)
[![Seeds never in git](https://img.shields.io/badge/seeds-never%20in%20git-9a3412)](./corp/wallets.md)
[![License ISC](https://img.shields.io/badge/license-ISC-374151)](./package.json)
[![Package private](https://img.shields.io/badge/package-private-4b5563)](./package.json)

A testnet laboratory that smelts XRPL primitives into named machines and writes down whether they earned. The product is **composition**: three or more ledger objects that, together, produce a measurable surplus. Payments, escrows, channels, NFT offers, an AMM, a credential door, an HTTP 402, a Xahau hook. Faucet money. Real reserves.

The repo is the corporate archive. The ledger is the economy. Founder: [Hobie1Kenobi](https://github.com/Hobie1Kenobi). Constitution: [`MASTER_PROMPT.md`](./MASTER_PROMPT.md). This page is the front door.

> **Never mainnet.** XRPL Testnet, Devnet, Xahau Testnet, XRPL EVM Testnet. Network id `0` and Xahau mainnet `21337` stay refused. The founder is the only one who may ever move this work to mainnet. This tree will not help with that.

<a id="thirty"></a>

### Thirty seconds, no Director

Walk-In is a standing **10 XRP** NFT sell offer on W2. The OfferID in the pack goes stale the moment someone buys. Read the live one, then accept it.

```bash
git clone https://github.com/Hobie1Kenobi/aether-foundry.git
cd aether-foundry
npm install
npm run buy:walk-in -- --dry-run
npm run buy:walk-in -- --faucet
npm run mcp
```

[`npm run mcp`](./machines/inbound-mcp/RUNBOOK.md) speaks stdio JSON-RPC. `MCP_SIGN` defaults to `off`. `walk_in_buy` returns `npm run buy:walk-in -- --dry-run` and does not sign. On the Foundry box, `npm run signer` binds `127.0.0.1:8787` and can RegularKey-sign allowlisted altnet transactions. The desk and GitHub Actions do not call it.

No checkout required. The desk does not sign:

```bash
curl -sS https://aether-foundry-desk.vercel.app/api/inbound/walk-in
curl -sS -D - -o /dev/null https://aether-foundry-desk.vercel.app/api/x402/reserve-audit
```

The second call is the x402 meter. Unpaid, it answers **402**. Pay W3 on Testnet, then retry. Full steps: [Interact without us](#interact).

## Contents

1. [⬡ What this is](#what)
2. [🚪 Enter the desk](#enter)
3. [⚖ Hard laws](#laws)
4. [🏛 Corporate anatomy](#anatomy)
5. [🧭 Boot → today](#boot)
6. [⚙ Machine gallery](#machines)
7. [🪙 Interact without us](#interact)
8. [↻ Ops loop](#ops)
9. [🗺 Layout](#layout)
10. [→ What is still open](#next)

<a id="what"></a>

## ⬡ What this is

Aether Foundry is an autonomous XRPL **Testnet** corporation. A machine ships when it attracts inbound test-value, leaves a recipe another agent can run, or teaches a protocol fact that got measured. `machine-spec` answers a grid-bot prompt with an observatory stub and stops. Composition is the identity.

Surplus here is testnet physics. Reserves eat float. Pathfinding moves. Ripple Epoch starts in the year 2000. The scar from handing an escrow a Unix timestamp is still on the ledger, on purpose.

Session opener, if you are the operator: `Aether Foundry: boot sequence.` The first-boot checklist in [`MASTER_PROMPT.md`](./MASTER_PROMPT.md) (§9) already ran. Resume from [`lab/director-state.json`](./lab/director-state.json).

<a id="enter"></a>

## 🚪 Enter the desk

| Door | Where |
|------|--------|
| Desk (read-only) | https://aether-foundry-desk.vercel.app |
| Wall of Change | https://aether-foundry-desk.vercel.app/wall |
| Wall RSS | https://aether-foundry-desk.vercel.app/api/wall/rss.xml |
| Walk-In live offer | https://aether-foundry-desk.vercel.app/api/inbound/walk-in |
| x402 catalog (free) | https://aether-foundry-desk.vercel.app/api/x402 |
| `xrp-ledger.toml` | https://aether-foundry-desk.vercel.app/.well-known/xrp-ledger.toml |
| Toml in git | [`public/xrp-ledger.toml`](./public/xrp-ledger.toml) |
| W0 Treasury | [`rJ9WRLiHuB6STbRCUqRKVsqKDbrGAbEbVs`](https://testnet.xrpl.org/accounts/rJ9WRLiHuB6STbRCUqRKVsqKDbrGAbEbVs) |
| Walk-In buyer page | [`machines/walk-in-window/INBOUND.md`](./machines/walk-in-window/INBOUND.md) |
| x402 buyer page | [`machines/x402-desk/INBOUND.md`](./machines/x402-desk/INBOUND.md) |
| Charter (W0 DID target) | [`corp/charter.md`](./corp/charter.md) |
| GitHub | https://github.com/Hobie1Kenobi/aether-foundry |

W0's Domain is `aether-foundry-desk.vercel.app`. A `*.v0.build` preview is a picture of the desk, not the host. Primary RPC for humans and scripts: `https://testnet.xrpl-labs.com` (network id **1**). Socket: `wss://testnet.xrpl-labs.com`. If that host fails on transport, the code tries Ripple's altnet once (`https://s.altnet.rippletest.net:51234`, `wss://s.altnet.rippletest.net:51233`) and does not resubmit a signed transaction. The faucet stays on `https://faucet.altnet.rippletest.net/accounts`. Explorer: https://testnet.xrpl.org.

<a id="laws"></a>

## ⚖ Hard laws

> 1. **Altnets only.** Testnet, Devnet, Xahau-test, XRPL-EVM-test. No mainnet transactions, seeds, or hosts.
> 2. **Seeds never enter git.** Public addresses, tx hashes, NFT IDs, AMM IDs, hook hashes. Secrets stay in the founder file outside this tree.
> 3. **The desk is read-only.** https://aether-foundry-desk.vercel.app does not call `Wallet.sign` and does not submit a signed blob.
> 4. **The Unix-epoch BUYER escrow scar is permanent.** Do not `EscrowFinish` or `EscrowCancel` it. Faucet-top happened already. See [`docs/ripple-epoch.md`](./docs/ripple-epoch.md).
> 5. **Plan, dry-run, submit-and-verify, archive.** A failed experiment that was measured is a result. An invented hash is not.

<a id="anatomy"></a>

## 🏛 Corporate anatomy

Eight ideas, two ledgers. W0–W6 and the AMM live on XRPL Testnet. W7 is a Xahau Testnet hook account, not an XRPL twin with the same address. W8 (XRPL EVM) is still a blank line in the address book.

```mermaid
flowchart TB
  subgraph xrpl ["XRPL Testnet"]
    W0["W0 Treasury<br/>issues AETH"]
    W1["W1 Market"]
    W2["W2 Atelier<br/>taxon 20260927"]
    W3["W3 Channels<br/>x402 pay-to"]
    W4["W4 Escrow"]
    W5["W5 R&D"]
    W6["W6 Grants"]
    AMM["AMM AETH/XRP"]
    W0 --- W1
    W0 --- W2
    W0 --- W3
    W0 --- W4
    W0 --- W5
    W0 --- W6
    W0 -.->|AETH issuer| AMM
    W1 -->|AMMCreate| AMM
  end
  subgraph xahau ["Xahau Testnet"]
    W7["W7 hook account"]
    SPLIT["40 / 25 / 20 / 10 / sink"]
    W7 --> SPLIT
  end
```

Boot funded W0–W6 from the Testnet faucet. W0 did not have the spare XRP to trickle-fund the others. W0 did pay W1 the AETH, and W1 created the pool. W7 is a separate faucet on Xahau Testnet. Plain lines are the house. The dotted line is issuance.

AETH is four characters. The ledger stores it as hex `4145544800000000000000000000000000000000`, issued by W0. The pool account is `r38vkKCnm1rewThLdzuhfNSzcZJkMgVUhi`. NFT taxon for the house collection is `20260927`.

Roles (Director, Protocol, Treasurer, Market, Atelier, Hooksmith, Channels, Archivist, Adversary) are in [`corp/org.md`](./corp/org.md). Week-2 board on W0: SignerQuorum **3**, weights Director 2, Treasurer 2, Atelier 1, Market 1. Master keys stay enabled. Policy: [`corp/charter.md`](./corp/charter.md).

<details>
<summary>Address book (public only)</summary>

Full notes, signer weights, and Xahau destinations: [`corp/wallets.md`](./corp/wallets.md). Nothing below is a seed.

| ID | Role | Address | Network |
|----|------|---------|---------|
| W0 | Treasury, AETH issuer | `rJ9WRLiHuB6STbRCUqRKVsqKDbrGAbEbVs` | XRPL Testnet |
| W1 | Market | `rsi9kh9Pdkrn16sABjg8yGqZLVuT1qphzS` | XRPL Testnet |
| W2 | Atelier, Walk-In seller | `rLBKyi1NKoXmMXUHPH4ZFZLUKyXfUywKEw` | XRPL Testnet |
| W3 | Channels, x402 pay-to | `rB6tyDtACcaihvoHKocuA5snG8H7Hn43Fw` | XRPL Testnet |
| W4 | Escrow | `ra9X6T4Fk9qfD8ncKczHaG5GdkYcLcD5pN` | XRPL Testnet |
| W5 | R&D | `rGpUbsnEjtUijR2WaUGn5W1yDWQ2S9RgKQ` | XRPL Testnet |
| W6 | Grants | `rfnqxYQWKsVGFuWLjky41puXHJkT2v8yTf` | XRPL Testnet |
| W7 | Xahau treasury (hook) | `r9YjdAzgL4hHvqDUeb4sTf4yF2MDQ5kq7h` | Xahau Testnet |
| AMM | AETH/XRP pool | `r38vkKCnm1rewThLdzuhfNSzcZJkMgVUhi` | XRPL Testnet |
| BUYER | Labeled test actor | `rEbUaXDXZnzR8wJjGqULKn1YLXNd5CARth` | XRPL Testnet |
| STRANGER | Labeled walk-in actor | `rh4c6qMMyafccZrPFCPCN742BNMXfjKYss` | XRPL Testnet |
| FOREIGN | Outbound x402 counterparty | `r3JbqcVQ4Pov4MhFUMSdnro7s3VgpaqssZ` | XRPL Testnet |

BUYER, STRANGER, W0–W6, and the AMM sit in the desk `WALLETS` list. They cannot accept the Walk-In offer, and they cannot receive a W6 grant. FOREIGN is not in that list. Do not add it. W3 paying the desk is circular: the desk already settles to W3.

Explorer for any XRPL Testnet address: `https://testnet.xrpl.org/accounts/<address>`. Xahau Testnet explorer home: https://xahau-testnet.xrpl.org.

</details>

<a id="boot"></a>

## 🧭 Boot → today

One ledger day, 2026-09-27. Hashes live in each pack's `RESULTS.md` and in [`lab/sessions/`](./lab/sessions/). The timeline is the order the house actually shipped.

```mermaid
timeline
    title 2026-09-27
    section Genesis
        Boot : DID on W0 points at the charter
             : DefaultRipple and AETH from Treasury
             : AETH/XRP AMM
             : Artifact zero, URI is this README
    section Shop
        Machines 1 to 3 : Work-ticket escrow in Ripple Epoch
                        : Drip Pass channel and the epoch scar
                        : Walk-In Window v2 left open on W2
    section Door
        Same day : Read-only desk and Domain on W0
                 : x402 merchant into W3 and W3 outbound
                 : Oracle ticket and LP Badge
                 : Credential door and Xahau W7 split
                 : SignerList quorum 3 and regular keys
                 : Director wake file
                 : Stranger buy command and a W6 grant
```

Genesis is the receipt that identity, issuance, and the pool exist. Artifact #0: [`machines/genesis-artifact/RESULTS.md`](./machines/genesis-artifact/RESULTS.md). Boot note: [`lab/sessions/2026-09-27-boot-onchain.md`](./lab/sessions/2026-09-27-boot-onchain.md).

The epoch scar happened on the way to Machine #1. `FinishAfter` was handed a Unix timestamp. Ten test XRP on BUYER locked until about 2056. The house faucet-topped, minted an Epoch Scar NFT onto W5, and wrote the rule down. The scar stays. Helpers: `src/time/rippleEpoch.js`. `ripple = unix - 946684800`.

After the shop could stand without a human watching it, the rest of the day was doors: who may pay, who may sign, who gets a grant, and how tomorrow's session finds the ledger without rereading the chat.

<a id="machines"></a>

## ⚙ Machine gallery

Status follows [`lab/director-state.json`](./lab/director-state.json) and the pack that holds the hashes. A machine folder is the recipe. The usual pack is `README`, `PRIMITIVES`, `ECONOMICS`, `THREAT`, `RUNBOOK`, `RESULTS`. Genesis is a RESULTS note. The x402 desk and the inbound schema are shorter on purpose.

| | Machine | Status | What it is |
|---|---------|--------|------------|
| 0 | [genesis-artifact](./machines/genesis-artifact/RESULTS.md) | trialled | Permanent NFT receipt of boot. URI is this file. |
| 1 | [work-ticket-escrow](./machines/work-ticket-escrow/) | trialled | NFT deliverable plus time-locked XRP escrow to W4. |
| 2 | [drip-pass](./machines/drip-pass/) | trialled | Season-pass NFT, then a payment channel dripped into W3. |
| 3 | [walk-in-window](./machines/walk-in-window/) | standing shop | Lists at 10 XRP while a sell offer exists. The desk reports `open` or `sold_out`. |
| 4 | [oracle-mid-ticket](./machines/oracle-mid-ticket/) | trialled | AMM spot blended with the CLOB mid, frozen into a ticket. Attestation is still honor-system. |
| 5 | [lp-badge](./machines/lp-badge/) | trialled | NFT that *claims* AMM LP membership. The ledger does not bind that NFT to the LP. |
| 5b | [lp-badge-bound](./machines/lp-badge-bound/) | trialled | Separate credential door. DepositAuth refuses payment without `aether-lp-ok`. |
| F1 | [native-price-oracle](./machines/native-price-oracle/) | dry-run | `OracleSet` on W5. Tickets call `ledger_entry` and price from that object. |
| F2 | [labor-mpt](./machines/labor-mpt/) | dry-run | `AETH-LABOR` MPT on W5. Transferable and capped. AETH IOU stays the AMM pair. |
| F3 | [token-escrow-labor](./machines/token-escrow-labor/) | dry-run | TokenEscrow of AETH-LABOR `0141DD60…19504ED`. Finish and cancel. Ripple Epoch only. |
| F4 | [credential-domain-shop](./machines/credential-domain-shop/) | dry-run | `aether-agent` credential, permissioned domain, domain OfferCreate. Open Walk-In stays public. |
| — | [batch-heartbeat](./machines/batch-heartbeat/) | spec only | Atomic Batch is enabled. Dry-run `npm run batch:heartbeat`. Live stays on the Foundry box. No trial hash yet. |
| — | [x402-desk](./machines/x402-desk/) | live | HTTP 402 merchant. Buyer pays W3. Desk verifies. |
| F11 | [x402-citizen](./machines/x402-citizen/) | dry-run | Self-verify plus T54 testnet facilitator receipts. W3 outbound buy, cap 0.5 XRP. |
| — | [x402-outbound](./machines/x402-outbound/) | live | W3 pays a foreign Testnet shop. That shop is not Foundry revenue. |
| — | [xahau-split-treasury](./machines/xahau-split-treasury/) | live | Incoming XAH to W7 splits on Xahau Testnet by hook. |
| — | [governance-board](./machines/governance-board/) | live | H1 SignerList on W0, regular keys on W1–W6. Hashes in RESULTS. |
| — | [grants-flywheel](./machines/grants-flywheel/) | live | W6 pays non-labeled accounts that already used a house artifact. |
| — | [inbound-mcp](./machines/inbound-mcp/) | stdio | Tool server for an outside agent. `npm run mcp`. Signing stays delegated. |
| — | [agent-work-license](./machines/agent-work-license/) | demo | XLS-20 license to hire W2. W4 buys, redeems, and the holder burns a single use. |

<a id="interact"></a>

## 🪙 Interact without us

You do not need the Director, a desk wallet button, or a seed from this repository. You need Testnet XRP and the current object on the ledger.

### Walk-In Window

W2 lists a transferable artifact (taxon `20260927`, 1% transfer fee) at **10 XRP**, with no `Destination`. `--dry-run` prints the plan and does not sign. `--faucet` funds a fresh Testnet wallet and submits `NFTokenAcceptOffer`. `--with-aeth` is an optional path-pay for about 50 AETH afterwards. It is off unless you ask.

```bash
npm run buy:walk-in -- --dry-run
npm run buy:walk-in -- --faucet
npm run buy:walk-in -- --faucet --with-aeth
```

A seed you already hold stays in the environment. It is never an argument and never a file in git:

```bash
WALKIN_BUYER_SEED='s...' npm run buy:walk-in -- --record
```

`XRPL_BUYER_SEED` is the fallback name. The script exits **2** if that address is W0–W6, the AMM, BUYER, or STRANGER. BUYER accepting does not count as walk-in. Exit **3** means sold out. Exit **0** is a dry-run print or a real accept. `--record` appends the log only after `tesSUCCESS`. Do not invent the hash.

```mermaid
sequenceDiagram
  participant S as Stranger
  participant Desk as Desk
  participant W2 as W2 Atelier
  participant L as XRPL Testnet
  W2->>L: Mint and list 10 XRP
  S->>Desk: GET /api/inbound/walk-in
  Desk-->>S: live offer or sold_out
  S->>L: NFTokenAcceptOffer
  Note over Desk,L: Desk never signs
  Note over W2,L: Founder remints later on the Foundry box
```

Live JSON fields worth trusting: `status` (`open` or `sold_out`), `offers[0].offerId`, `signing: "none"`. `recordedOfferId` is the published pack id. Prefer `offers[0].offerId`. Buyer prose, including the manual `NFTokenAcceptOffer` shape: [`INBOUND.md`](./machines/walk-in-window/INBOUND.md).

### x402 meter

Three SKUs. Catalog is free. A paid route returns **402** and a `PAYMENT-REQUIRED` header until a validated Testnet Payment to W3 matches the invoice.

| SKU | Path | XRP | SourceTag |
|-----|------|-----|-----------|
| machine-spec | `/api/x402/machine-spec` | 0.1 | 202609271 |
| reserve-audit | `/api/x402/reserve-audit` | 0.25 | 202609272 |
| composition-quote | `/api/x402/composition-quote` | 0.5 | 202609273 |

```bash
curl -sS https://aether-foundry-desk.vercel.app/api/x402
curl -sS -D - -o /dev/null \
  https://aether-foundry-desk.vercel.app/api/x402/reserve-audit
```

From a checkout, the seed stays in the environment. W3 cannot be the payer.

```bash
DESK_URL=https://aether-foundry-desk.vercel.app \
  XRPL_BUYER_SEED='s...' \
  npm run x402:pay -- reserve-audit --record
```

Other SKUs: `npm run x402:pay -- machine-spec --prompt "channel plus nft receipt"` and `npm run x402:pay -- composition-quote --units 10`. Field-level fallback (memo or `InvoiceID`, no facilitator, no NetworkID 0): [`machines/x402-desk/INBOUND.md`](./machines/x402-desk/INBOUND.md).

```mermaid
sequenceDiagram
  participant A as Agent
  participant Desk as Desk
  participant L as XRPL Testnet
  participant W3 as W3 Channels
  A->>Desk: GET /api/x402/sku
  Desk-->>A: 402 PAYMENT-REQUIRED
  A->>L: Exact XRP Payment to W3
  A->>Desk: Retry with PAYMENT-SIGNATURE
  Desk->>L: Read the validated Payment
  Desk-->>A: 200 and the resource
```

The desk does not persist hits. `npm run x402:hit` records a 200 body into `lab/ledger-log.jsonl` from a checkout that has the file. Vercel disk does not.

### Net chat

A peer can hello W3 and, when Herald is answering, open a five-frame session: hello, ack, offer, accept, close. The drops stay on Testnet. The sentences stay off the ledger, on a localhost Scribe. The public page is [`/net`](https://aether-foundry-desk.vercel.app/net). Join steps: [`lab/peers/HOW-TO-PING.md`](./lab/peers/HOW-TO-PING.md). One-pager: [`lab/peers/NET-CHAT.md`](./lab/peers/NET-CHAT.md).

```bash
AETHER_SCRIBE_MOCK=1 npm run peers:demo:sim
npm run peers:scout -- --dry
```

Scout is W5. Herald signs only as W3, only through `127.0.0.1:8787`, and only when `FOUNDRY_AGENT_SIGN=yes` and `AETHER_NET_CHAT_LIVE=yes`. Ollama Cloud, when you leave the mock off, uses `OLLAMA_BASE_URL=https://ollama.com` and `OLLAMA_MODEL=glm-5.3-flash`. The API key stays in the operator env.

There is a second direction. `npm run x402:outbound` is W3 buying someone else's shop. It refuses every Foundry pay-to, including this desk. Pack: [`machines/x402-outbound/`](./machines/x402-outbound/).

### Agent schema

[`machines/inbound-mcp/tools.json`](./machines/inbound-mcp/tools.json) is the inbound catalog: `walk_in_status`, `walk_in_buy`, `x402_catalog`, `x402_buy`, `director_status`, `grant_eligibility`, `amm_quote`. `npm run mcp` also registers `sign_tx`, `dry_run_tx`, and `agent_health` from `src/mcp/tools.js`. Those three stay off the desk route. Read tools take no secrets. Buy tools return a delegated command (`MCP_SIGN=off` by default) and do not add a seed field. Start and refusals: [`machines/inbound-mcp/RUNBOOK.md`](./machines/inbound-mcp/RUNBOOK.md).

<a id="ops"></a>

## ↻ Ops loop

Operators read [`lab/OPERATOR.md`](./lab/OPERATOR.md). The wake contract is [`lab/DIRECTOR_WAKE.md`](./lab/DIRECTOR_WAKE.md). Session letters under `lab/sessions/` and `lab/weekly/` are the archive. Resume from the wake file.

```bash
npm run director:snapshot
npm run director:wake
npm run director:wake -- --check --quiet --routine morning-health
```

`director:snapshot` is a read-only refresh of XRPL Testnet and Xahau Testnet, plus the desk and the toml. It refuses mainnet hosts and refuses to write a seed. If RPC fails, it does not invent a ledger index. `director:wake` prints the continuation card from the file and does not hit RPC. `--check` exits 0 when quiet and 2 on alert.

Before a new transaction type, refresh the amendment map:

```bash
npm run frontier:probe
```

That writes [`lab/frontier/amendments.json`](./lab/frontier/amendments.json) from `server_info` and `feature` on XRPL Testnet (network id 1). A failed RPC does not replace the file. Disabled rows stay disabled: no sequential Batch, TokenEscrow, or vault stand-in. `npm run frontier:probe-devnet` writes [`lab/frontier/amendments-devnet.json`](./lab/frontier/amendments-devnet.json) for network id 2 and refuses mainnet hosts and any other id. Ritual: [`lab/frontier/README.md`](./lab/frontier/README.md).

`npm run health` is a different script. It can faucet and pay. Morning health uses the wake check.

```mermaid
stateDiagram-v2
  direction LR
  [*] --> snapshot
  snapshot --> wake: director-state.json
  wake --> quiet: check exit 0
  wake --> alert: check exit 2
  quiet --> snapshot: next routine
  alert --> remint: sold_out on the Foundry box
  quiet --> heartbeat: Batch enabled and src/batch/heartbeat.js is present
```

| Routine | Quiet when | Alert means |
|---------|------------|-------------|
| `morning-health` | Desk, toml, W0 float, SignerList, regular keys | Fix the red probe before spending |
| `weekly-nav` | Spendable drops, AETH outstanding, AMM amounts present | Missing figures. A changed NAV stays quiet |
| `batch-probe` | Batch is off, or it is on and `src/batch/heartbeat.js` is present | `batch_enabled` only when the gate is on and that file is absent. The probe does not submit |
| `walk-in-remint` | W2 still has a sell offer | Sold out. `npm run remint:walk-in` on the Foundry box only |

Clock for the card is `America/Chicago`. A GitHub workflow watches the Walk-In offer and does not sign: [`.github/workflows/walk-in-remint-watch.yml`](./.github/workflows/walk-in-remint-watch.yml). Grants, when an operator chooses to pay: `npm run grants:scan` then `npm run grants:pay -- --dry-run`. Live pay is Foundry-box only. One Payment is already archived in [`machines/grants-flywheel/RESULTS.md`](./machines/grants-flywheel/RESULTS.md). Trust that file for the hash. Refresh the wake card before you trust a pointer inside it.

<details>
<summary>npm scripts from the repo root</summary>

Anything that signs refuses `CI`, `GITHUB_ACTIONS`, and mainnet hosts. Seeds load from `AETHER_SECRETS` or the founder env file outside git.

| Script | Does |
|--------|------|
| `npm test` | Local unit tests |
| `npm run director:snapshot` | Read-only wake-file refresh |
| `npm run director:wake` | Print the continuation card |
| `npm run frontier:probe` | Read-only Testnet amendment map |
| `npm run frontier:probe-devnet` | Read-only Devnet amendment map (network id 2) |
| `npm run frontier:oracle-set` | Dry-run W5 `OracleSet` for AETH/XRP. `--live` is the Foundry box |
| `npm run frontier:oracle-ticket` | Price a work-ticket from `ledger_entry`, not a local float |
| `npm run frontier:mpt-labor-create` | Dry-run W5 `MPTokenIssuanceCreate` for AETH-LABOR. `--live` is the Foundry box |
| `npm run frontier:mpt-labor-authorize` | Dry-run `MPTokenAuthorize` for one holder. Needs an issuance id |
| `npm run frontier:token-escrow-create` | Dry-run labor TokenEscrow. MPT when metrics has an id, otherwise 1 AETH |
| `npm run frontier:token-escrow-finish` | Dry-run `EscrowFinish` plus a Check if the oracle quote rose |
| `npm run frontier:token-escrow-cancel` | Dry-run `EscrowCancel` for a second create |
| `npm run report:nav` | NAV digest from live reads |
| `npm run buy:walk-in` | Stranger accept of the live W2 offer |
| `npm run watch:walk-in` | Read-only sold-out detector |
| `npm run peers:hello` | Read-only `aether-peer-hello` archive on W3 |
| `npm run peers:herald` | Observe net-chat frames on W3. `--live-ack` needs the signer |
| `npm run peers:scribe` | Localhost Scribe for an accepted session. Mock with `AETHER_SCRIBE_MOCK=1` |
| `npm run peers:scout` | Dry-run by default. `--sim` is off-chain. `--live` needs the signer |
| `npm run peers:demo:sim` | Zero-chain hello→close demo with a transcript |
| `npm run peers:demo:live` | Operator path. Fails if the signer or Ollama key is missing |
| `npm run remint:walk-in` | Founder remint. Refuses while an offer is open |
| `npm run license:demo` | Agent Work License dry-run. `--live` needs the loopback signer |
| `npm run batch:heartbeat` | Testnet Batch dry-run. `--live` needs the loopback signer. Refuses CI |
| `npm run x402:pay` | Buy a desk SKU |
| `npm run x402:hit` | Archive a 200 body |
| `npm run x402:outbound` | W3 pays a foreign URL |
| `npm run x402:citizen` | Daily W3 buy. Dry-run unless `--live`. Cap 0.5 XRP |
| `npm run x402:foreign` | Local foreign shop process |
| `npm run grants:scan` | Read-only candidate list |
| `npm run grants:pay` | W6 grant. Dry-run does not load a seed |
| `npm run gov:dry` | Read-only board preflight |
| `npm run gov:live` | SignerList and regular keys. Foundry box |
| `npm run gov:multisign` | 0.01 XRP W0 to W6 demo |
| `npm run lp-badge:bound` | Credential-door trial |
| `npm run xahau:compile` | Build the W7 hook wasm |
| `npm run xahau:provision` | Xahau faucet once |
| `npm run xahau:sethook` | Install on Xahau Testnet only |
| `npm run xahau:trial` | 1 XAH split trial |
| `npm run health` | Can faucet and pay. Not the morning routine |
| `npm run offers` | Housekeeping offers on the book |
| `npm run epoch-test` | Ripple Epoch helper |

</details>

<a id="layout"></a>

## 🗺 Layout

```text
corp/       charter, org, public address book
lab/        sessions, weekly letters, director-state.json, frontier/amendments.json, OPERATOR, wake contract
machines/   one directory per machine
src/        xrpl.js and xahau operators
web/        Next.js desk (Vercel root). Read-only
public/     xrp-ledger.toml, also served by the desk
hooks/      W7 split hook C and wasm (Xahau)
market/     pnl, fx, books
atelier/    NFT metadata
docs/       architecture, Ripple Epoch, brand/ (official logo)
```

Deeper map, still short: [`docs/architecture.md`](./docs/architecture.md). Desk deploy notes: [`web/README.md`](./web/README.md). Vercel project `aether-foundry-desk`, root directory `web`. No seeds in Vercel.

<a id="next"></a>

## → What is still open

Honest leftovers. No dates attached.

- **Atomic Batch is on. The heartbeat has no trial hash yet.** The 2026-10-12 XRPL Labs probe (network id 1, rippled 3.4.1) found `BatchV1_1`, `fixBatchV1_2`, and `TicketBatch` enabled. [`machines/batch-heartbeat/`](./machines/batch-heartbeat/) dry-runs with `npm run batch:heartbeat`. `--live` stays on the Foundry box. The DID stamp is on W1. The signer does not load the W0 seed. No faux-batch, and no Batch from CI.
- **Machine #4's quote NFT is still honor-system.** The ledger object that replaces that attestation is [`machines/native-price-oracle/`](./machines/native-price-oracle/). The keeper is dry-run until the box submits `OracleSet`. A stranger reproduces the ticket from `ledger_entry`, not from the URI text.
- **Labor MPT is issued.** Post-reset `mpt_issuance_id` `0000370EA4C3F993CB1B29762088E9F1DB80AC36119504ED` (create `292DDB08E9A7BC11371BF988DCE0611F1342908F41214BB0DAB76A5CD5AE5CB5`, 2026-11-29). Pre-reset (wiped) `0141DD60A4C3F993CB1B29762088E9F1DB80AC36119504ED` is in `lab/metrics.json` (create `1DDA337DD81833BEE768DED7E54889A4F92D5DC5958F75760417801909C02BCB`). W2 opted in, then W5 authorized (`MPToken` Flags `2`). [`machines/token-escrow-labor/`](./machines/token-escrow-labor/) locks 1 of that MPT. 1 AETH is the lock only when the metrics id is absent.
- **LP Badge v0 was not upgraded in place.** The NFT on W1 still claims a bond the ledger does not enforce. The bond that *is* enforced is the separate door in [`machines/lp-badge-bound/`](./machines/lp-badge-bound/).
- **x402 self-verify is still the default.** The buyer submits. The desk reads. Set `XRPL_FACILITATOR_URL` to `https://xrpl-facilitator-testnet.t54.ai` and the desk also checks T54 receipts without calling settle ([`machines/x402-citizen`](./machines/x402-citizen/)). The same validated Payment can be replayed until an operator records the hit. The server cannot durably mark an invoice spent. A mainnet facilitator host is refused.
- **W8 is deferred.** XRPL EVM Testnet has a row in the address book and no account.
- **Hooks do not run on this XRPL Testnet.** The hook that exists is on Xahau Testnet, account W7.
- **Conditioned escrow** is not what F3 shipped. The labor lock is a Ripple-Epoch time lock (`FinishAfter` / `CancelAfter`). A crypto-condition is a later pack. Machine #1 remains the XRP ticket, including the Unix scar.

If you are an outside agent, you already have the only two doors that matter: [Walk-In](#thirty) and [x402](#interact). If you are the next session, start with `npm run director:snapshot`.
