#!/usr/bin/env node
"use strict";

/**
 * Loopback agent signer. RegularKeys on XRPL Testnet and the W7 hook account
 * on Xahau Testnet. Bind is 127.0.0.1. The desk and GitHub Actions never call this.
 *
 *   FOUNDRY_AGENT_SIGN=yes npm run signer
 *   npm run signer:dry
 */

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const anchors = require("../director/anchors");
const grants = require("../grants/policy");
const hosts = require("../xrpl-hosts");
const daemon = require("./daemon");
const metrics = require("./metrics");
const policy = require("./policy");
const licenseChallenge = require("../license/challenge");
const licenseLedger = require("../license/ledger");
const heartbeat = require("../batch/heartbeat");
const dexGates = require("../business/dex/gates");

const DEFAULT_BIND = "127.0.0.1";
const DEFAULT_PORT = 8787;
const HELP = `Usage: node src/runtime/signer.js [--self-test-dry]

Listens on 127.0.0.1:8787 unless FOUNDRY_SIGNER_BIND / FOUNDRY_SIGNER_PORT are set.
POST /sign submits an allowlisted transaction.
POST /sign-challenge signs one aether-license-redeem/v1 string for W4 and rejects a tx.
Requires FOUNDRY_AGENT_SIGN=yes and FOUNDRY_SIGNER_TOKEN. Refuses CI and GITHUB_ACTIONS.
--self-test-dry prints an unsigned autofill and does not read a key.`;

function richAccount() {
  return {
    balance: "80000000",
    ownerCount: 0,
    reserveBase: "1000000",
    reserveInc: "200000",
  };
}

function assertBind(host) {
  const value = String(host == null || host === "" ? DEFAULT_BIND : host).trim().toLowerCase();
  if (value === "localhost" || value === "127.0.0.1") return "127.0.0.1";
  if (value === "::1") return "::1";
  throw policy.coded("refusing non-loopback signer bind", "BIND");
}

function assertPort(raw) {
  const port = Number(raw == null || raw === "" ? DEFAULT_PORT : raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw policy.coded("refusing signer port", "BIND");
  }
  return port;
}

function assertBearer(header, token) {
  const expected = String(token || "");
  if (expected.length < 16) throw policy.coded("refusing empty signer token", "TOKEN");
  const match = String(header || "").match(/^Bearer\s+(\S+)\s*$/);
  if (!match) throw policy.coded("refusing missing bearer token", "TOKEN");
  const got = Buffer.from(match[1]);
  const want = Buffer.from(expected);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
    throw policy.coded("refusing signer token", "TOKEN");
  }
}

function rpcFor(wallet, env) {
  const source = env || {};
  if (wallet.network === "xahau_testnet") {
    return {
      http: source.XAHAU_HTTP || anchors.XAHAU_HTTP,
      ws: source.XAHAU_WS || anchors.XAHAU_WS,
    };
  }
  return {
    http: hosts.resolveHttp(source),
    ws: hosts.resolveWs(source),
  };
}

async function tryCandidates(urls, fn) {
  let last;
  for (let i = 0; i < urls.length; i += 1) {
    try {
      const out = await fn(urls[i]);
      hosts.recordEndpoint(urls[i], true);
      return out;
    } catch (error) {
      last = error;
      if (hosts.isTransportFailure(error)) hosts.recordEndpoint(urls[i], false, error);
      if (i === urls.length - 1 && hosts.isTransportFailure(error) && !(error && error.code === "RPC")) {
        throw policy.coded(`no approved Testnet RPC reachable (${String(error && error.message).slice(0, 80)})`, "RPC");
      }
      if (i === urls.length - 1 || !hosts.isTransportFailure(error)) throw error;
    }
  }
  throw last;
}

function loadDirector(root) {
  const file = path.join(root, "lab", "director-state.json");
  if (!fs.existsSync(file)) return { watched: { batch: { atomic_enabled: false } } };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed.watched) parsed.watched = {};
    if (!parsed.watched.batch) parsed.watched.batch = { atomic_enabled: false };
    return parsed;
  } catch {
    return { watched: { batch: { atomic_enabled: false } } };
  }
}

function walletsReady(env) {
  const ready = [];
  for (const id of ["W1", "W2", "W3", "W4", "W5", "W6", "W7"]) {
    const name = policy.AGENT_ACCOUNTS[id].key_env;
    if (env && env[name]) ready.push(id);
  }
  return ready;
}

function statusFor(code) {
  if (code === "TOKEN") return 401;
  if (code === "CI" || code === "AGENT_SIGN" || code === "W0" || code === "BATCH" || code === "EPOCH_SCAR" || code === "MAINNET" || code === "MASTER" || code === "DESK") {
    return 403;
  }
  if (code === "RPC") return 503;
  return 400;
}

function batchAmount(body, prepared, fields) {
  const base = policy.xrpOut(prepared);
  if (!body || body.intent !== "batch_heartbeat") return base.toString();
  const extra = fields && fields.offerAmount ? grants.dropsOf(fields.offerAmount) : 0n;
  return (base + extra).toString();
}

function archiveAction(intent, tx) {
  const memos = grants.decodeMemos(tx);
  if (intent === "heartbeat" || intent === "aether-heartbeat" || memos.purpose === "aether-heartbeat") return "heartbeat";
  if (intent === "grant_pay" || intent === "aether-grant" || memos.purpose === "aether-grant") return "grant_paid";
  if (intent === "x402_outbound" || intent === "x402_buy") return "x402_outbound";
  if (intent === "walk_in_remint") return "walk_in_remint";
  if (intent === "license_mint" || intent === "license_list" || intent === "license_buy" || intent === "license_burn") {
    return intent;
  }
  if (intent === "batch_heartbeat" || intent === "batch_heartbeat_prepare") return intent;
  if (intent === "w3_pool_taker" || intent === "w4_resting_quote" || intent === "w5_rlusd_oracle") return intent;
  return "agent-sign";
}

function activatedRoot(root) {
  if (root && fs.existsSync(path.join(root, "machines", "governance-board", "activated.json"))) return root;
  return anchors.repoRoot();
}

function assertRegularKey(walletId, classic, root) {
  if (walletId === "W7") {
    if (classic !== anchors.WALLETS.W7.address) {
      throw policy.coded("W7 key is not the hook account", "SIGNER");
    }
    return;
  }
  const activated = anchors.loadActivated(activatedRoot(root));
  const row = (activated.regular_keys || []).find((item) => item.id === walletId);
  if (!row || classic !== row.regular_key) {
    throw policy.coded(`${walletId} key is not the regular key in activated.json`, "SIGNER");
  }
  if (row.account !== anchors.WALLETS[walletId].address) {
    throw policy.coded(`${walletId} activated account drifted`, "SIGNER");
  }
}

function publicArchive(root, row, secrets) {
  if (!row || row.result !== "tesSUCCESS") {
    throw policy.coded("refusing to archive without tesSUCCESS", "RECORD");
  }
  const hash = String(row.hash || "").toUpperCase();
  if (!anchors.HASH_RE.test(hash)) throw policy.coded("refusing to archive without a ledger hash", "RECORD");
  const clean = {
    ts: row.ts,
    source: "agent-signer",
    action: row.action,
    wallet: row.wallet,
    account: row.account,
    hash,
    ledger_index: row.ledger_index == null ? null : row.ledger_index,
    result: "tesSUCCESS",
    network_id: row.network_id,
    transaction_type: row.transaction_type,
    amount_drops: row.amount_drops || "0",
  };
  if (row.intent && !anchors.SECRET_KEY_RE.test("intent")) clean.intent = row.intent;
  policy.assertNoSeedFields(clean);
  const text = JSON.stringify(clean);
  for (const secret of secrets || []) {
    if (secret && text.includes(secret)) throw policy.coded("refusing to archive a secret", "SEED");
  }
  policy.assertPrintSafe(text);
  const file = path.join(root, "lab", "ledger-log.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${text}\n`);
  return clean;
}

const RPC_TIMEOUT_MS = Number(process.env.FOUNDRY_RPC_TIMEOUT_MS) || 8000;

async function rpcPost(httpUrl, wallet, method, params, fetchImpl) {
  policy.assertAgentRpc(httpUrl, wallet);
  const init = {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ method, params: [params || {}] }),
  };
  if (!fetchImpl && typeof AbortSignal !== "undefined" && AbortSignal.timeout) init.signal = AbortSignal.timeout(RPC_TIMEOUT_MS);
  const response = await (fetchImpl || globalThis.fetch)(httpUrl, init);
  // A gateway answer such as Cloudflare's text "error code: 502" is a transport failure, not a
  // bad RPC reply; say so in the message so the next approved endpoint is tried.
  if (response.status >= 500) throw policy.coded(`RPC ${method} HTTP ${response.status}`, "RPC");
  let body;
  try {
    body = await response.json();
  } catch {
    throw policy.coded(`RPC ${method} non-JSON reply (HTTP ${response.status})`, "RPC");
  }
  const result = body && body.result;
  if (!response.ok || !result || result.error || result.status === "error") {
    throw policy.coded(`RPC ${method} failed`, "RPC");
  }
  return result;
}

function reserveDrops(value) {
  if (value == null || value === "") return null;
  const text = String(value);
  if (/^[0-9]+$/.test(text) && BigInt(text) >= 100000n) return text;
  const xrpl = require("xrpl");
  return xrpl.xrpToDrops(text);
}

function accountFrom(infoResult, serverInfo) {
  const data = infoResult && infoResult.account_data;
  if (!data || data.Balance == null) throw policy.coded("account_info omitted Balance", "RPC");
  const ledger = serverInfo && serverInfo.info && serverInfo.info.validated_ledger;
  const reserveBase = reserveDrops(ledger && (ledger.reserve_base_xrp != null ? ledger.reserve_base_xrp : ledger.reserve_base));
  const reserveInc = reserveDrops(ledger && (ledger.reserve_inc_xrp != null ? ledger.reserve_inc_xrp : ledger.reserve_inc));
  if (reserveBase == null || reserveInc == null) throw policy.coded("RPC omitted reserves", "RPC");
  return {
    balance: String(data.Balance),
    ownerCount: Number(data.OwnerCount || 0),
    reserveBase,
    reserveInc,
  };
}

async function proveHttp(httpUrl, wallet, fetchImpl) {
  const info = await rpcPost(httpUrl, wallet, "server_info", {}, fetchImpl);
  const networkId = info.info && info.info.network_id;
  if (networkId == null || networkId === "") throw policy.coded("RPC did not prove network id", "RPC");
  policy.assertAltnet({
    networkId,
    kind: wallet && wallet.network === "xahau_testnet" ? "xahau" : undefined,
  });
  const expect = wallet && wallet.network === "xahau_testnet" ? anchors.XAHAU_NETWORK_ID : anchors.XRPL_NETWORK_ID;
  if (Number(networkId) !== expect) throw policy.coded(`refusing network id ${networkId}`, "MAINNET");
  return { networkId: Number(networkId), info };
}

async function fetchAccount(httpUrl, wallet, fetchImpl) {
  const proved = await proveHttp(httpUrl, wallet, fetchImpl);
  const info = await rpcPost(httpUrl, wallet, "account_info", {
    account: wallet.address,
    ledger_index: "validated",
  });
  return { networkId: proved.networkId, account: accountFrom(info, proved.info), info: proved.info };
}

async function health(ctx) {
  const options = ctx || {};
  const env = options.env || {};
  const signing = env.FOUNDRY_AGENT_SIGN === "yes" && !policy.envIsCi(env);
  let networkId = options.networkId;
  if (networkId == null && options.proveNetwork) networkId = await options.proveNetwork();
  if (networkId == null && options.skipRpc !== true) {
    const probe = policy.agentWallet("W1");
    const proved = await tryCandidates(hosts.candidates(rpcFor(probe, env).http), (url) => proveHttp(url, probe, options.fetchImpl));
    networkId = proved.networkId;
  }
  if (networkId == null) throw policy.coded("RPC did not prove network id", "RPC");
  policy.assertAltnet({ networkId });
  const body = {
    network_id: Number(networkId),
    wallets_ready: walletsReady(env),
    signing,
    mission_spend: false,
    rpc: hosts.endpointState(),
  };
  policy.assertNoSeedFields(body);
  return { status: 200, body };
}

function requestFields(body, ctx, dry) {
  const options = ctx || {};
  const env = options.env || {};
  const root = options.root || anchors.repoRoot();
  const wallet = policy.agentWallet(body.wallet);
  const urls = rpcFor(wallet, env);
  const state = options.state || loadDirector(root);
  return {
    env,
    wallet: body.wallet,
    tx: body.tx,
    intent: body.intent,
    offerAmount: options.offerAmount,
    sellOffer: options.sellOffer,
    url: options.skipRpc ? undefined : urls.http,
    networkId: options.networkId,
    account: options.account,
    requireAccount: options.account != null || options.requireAccount === true,
    feeDrops: options.feeDrops,
    history: options.history || policy.readJsonl(path.join(root, "lab", "ledger-log.jsonl"), options.io),
    motions: options.motions || (options.skipMotions ? [] : policy.loadMotions(root, options.io)),
    now: options.now || new Date(),
    state,
    index: options.index,
    has402: options.has402,
    dry,
    urls,
    root,
  };
}

function finishSuccess(body, prepared, submitted, fields, seed, env, options) {
  const result = (submitted && submitted.result) || submitted || {};
  const meta = result.meta || result.metaData || {};
  const outcome = meta.TransactionResult || result.engine_result || result.result;
  const hash = result.hash || (submitted && submitted.hash);
  if (outcome !== "tesSUCCESS" || !hash) {
    throw policy.coded(`result ${outcome || "missing"}`, "SUBMIT");
  }
  const row = {
    ts: (options.now || new Date()).toISOString(),
    action: archiveAction(body.intent, prepared),
    intent: typeof body.intent === "string" ? body.intent : "agent-sign",
    wallet: fields.wallet,
    account: prepared.Account,
    hash: String(hash).toUpperCase(),
    ledger_index: result.ledger_index == null ? (submitted.ledger_index == null ? null : submitted.ledger_index) : result.ledger_index,
    result: "tesSUCCESS",
    network_id: fields.networkId == null ? null : Number(fields.networkId),
    transaction_type: prepared.TransactionType,
    amount_drops: batchAmount(body, prepared, fields),
  };
  try {
    publicArchive(fields.root, row, [seed, env.FOUNDRY_SIGNER_TOKEN]);
    if (options.metrics !== false) {
      try {
        if (row.action === "heartbeat") {
          metrics.recordHeartbeat(fields.root, {
            hash: row.hash,
            ledger_index: row.ledger_index,
            ts: row.ts,
            now: options.now,
          }, options.io);
        }
        metrics.refresh(fields.root, { now: options.now, io: options.io });
      } catch (error) {
        if (error && error.code === "SEED") throw error;
      }
    }
  } catch (error) {
    if (error && error.code === "SEED") throw error;
  }
  return {
    status: 200,
    body: {
      hash: row.hash,
      ledger_index: row.ledger_index,
      result: "tesSUCCESS",
    },
  };
}

async function connectForSign(wsUrl, wallet, clientFactory) {
  const xahau = wallet && wallet.network === "xahau_testnet";
  const list = xahau ? [wsUrl] : hosts.candidates(wsUrl);
  const expectId = xahau ? anchors.XAHAU_NETWORK_ID : anchors.XRPL_NETWORK_ID;
  let last;
  for (let i = 0; i < list.length; i += 1) {
    const url = list[i];
    policy.assertAgentRpc(url, wallet);
    const xrpl = require("xrpl");
    const client = clientFactory ? clientFactory(url) : new xrpl.Client(url);
    try {
      await client.connect();
      const info = await client.request({ command: "server_info" });
      const networkId = info.result && info.result.info && info.result.info.network_id;
      if (networkId == null || networkId === "") throw policy.coded("RPC did not prove network id", "RPC");
      policy.assertAltnet({
        networkId,
        kind: xahau ? "xahau" : undefined,
      });
      if (Number(networkId) !== expectId) throw policy.coded(`refusing network id ${networkId}`, "MAINNET");
      return { client, networkId: Number(networkId), url, info: info.result };
    } catch (error) {
      try {
        await client.disconnect();
      } catch {
        /* already closed */
      }
      last = error;
      if (i === list.length - 1 || !hosts.isTransportFailure(error)) throw error;
    }
  }
  throw last;
}

async function autofillLive(tx, wallet, env, extra) {
  const options = extra || {};
  const urls = rpcFor(wallet, env);
  const opened = await connectForSign(options.ws || urls.ws, wallet, options.clientFactory);
  try {
    const prepared = await opened.client.autofill(tx);
    if (Number(prepared.NetworkID) === 0) throw policy.coded("refusing NetworkID 0", "MAINNET");
    return { prepared, networkId: opened.networkId, url: opened.url };
  } finally {
    try {
      await opened.client.disconnect();
    } catch {
      /* already closed */
    }
  }
}

async function submitLive(tx, wallet, env, ctx, loadSeed) {
  const xrpl = require("xrpl");
  const context = ctx || {};
  const urls = rpcFor(wallet, env);
  const opened = await connectForSign(context.ws || urls.ws, wallet, context.clientFactory);
  const client = opened.client;
  let seed = "";
  try {
    const accountRpc = await client.request({
      command: "account_info",
      account: wallet.address,
      ledger_index: "validated",
    });
    const account = accountFrom(accountRpc.result, opened.info);
    const filled = await client.autofill(tx);
    if (Number(filled.NetworkID) === 0) throw policy.coded("refusing NetworkID 0", "MAINNET");
    policy.assertAgentRequest(Object.assign({}, context.fields, {
      tx: filled,
      networkId: opened.networkId,
      account,
      requireAccount: true,
      feeDrops: filled.Fee,
      url: opened.url,
    }));
    seed = loadSeed(wallet.key_env);
    if (!seed) throw policy.coded(`${wallet.key_env} is not loaded. Refusing to sign.`, "NO_SEED");
    let key;
    try {
      key = xrpl.Wallet.fromSeed(seed);
    } catch {
      throw policy.coded(`${wallet.key_env} is not a usable seed`, "NO_SEED");
    }
    assertRegularKey(wallet.id, key.classicAddress || key.address, ctx.root);
    const signed = key.sign(filled);
    const submitted = await client.submitAndWait(signed.tx_blob);
    return { submitted, networkId: opened.networkId, prepared: filled, seed };
  } catch (error) {
    if (error && error.code && error.message && !String(error.message).includes(seed || "\0")) throw error;
    throw policy.coded(
      policy.redact(error && error.message ? error.message : "submit failed", [seed, env.FOUNDRY_SIGNER_TOKEN]),
      (error && error.code) || "SUBMIT"
    );
  } finally {
    seed = "";
    try {
      await client.disconnect();
    } catch {
      /* already closed */
    }
  }
}

async function evaluateMissionSpend(body, ctx) {
  const options = ctx || {};
  const env = options.env || {};
  policy.assertNotCi(env);
  policy.assertAgentGate(env);
  if (!options.skipAuth) assertBearer(options.authorization, env.FOUNDRY_SIGNER_TOKEN);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw policy.coded("refusing empty body", "ARGS");
  if (body.intent !== "mission_spend") throw policy.coded("mission signer intent mismatch", "TX");
  policy.assertNoSeedFields(body);
  policy.assertMissionSpend(body.tx, env);
  const execute = options.execute === true && body.execute === true && env.FOUNDRY_MISSION_EXECUTE === "yes";
  if (!execute || options.dry === true || body.dry_run === true) {
    return {
      status: 200,
      body: {
        dry_run: true,
        intent: "mission_spend",
        key_loaded: false,
        signed: false,
        submitted: false,
        live: false,
        tx: body.tx,
        network_id: 1,
        account: env.MISSION_XRPL_ADDRESS,
      },
    };
  }
  const seed = typeof env.MISSION_XRPL_SEED === "string" ? env.MISSION_XRPL_SEED : "";
  if (!seed) throw policy.coded("MISSION_XRPL_SEED is not loaded. Refusing to sign.", "NO_SEED");
  if (options.io && options.io.readFileSync) {
    throw policy.coded("mission signer does not read a secrets file", "SEED");
  }
  let key;
  try {
    key = options.openWallet ? options.openWallet(seed) : require("xrpl").Wallet.fromSeed(seed);
  } catch (error) {
    if (error && error.code) throw error;
    throw policy.coded("MISSION_XRPL_SEED is not a usable seed", "NO_SEED");
  }
  const classic = key.classicAddress || key.address;
  if (classic !== env.MISSION_XRPL_ADDRESS) throw policy.coded("isolated key does not match MISSION_XRPL_ADDRESS", "WALLET");
  if (!options.submit) throw policy.coded("refusing live submit without an explicit box submit hook", "SUBMIT");
  let submitted;
  try {
    submitted = await options.submit(body.tx, { classicAddress: classic, sign: (tx) => key.sign(tx) });
  } catch (error) {
    throw policy.coded(policy.redact(error && error.message ? error.message : "submit failed", [seed, env.FOUNDRY_SIGNER_TOKEN]), (error && error.code) || "SUBMIT");
  }
  const text = JSON.stringify(submitted || {});
  if (seed && text.includes(seed)) throw policy.coded("refusing to return a seed", "SEED");
  return {
    status: 200,
    body: {
      dry_run: false,
      intent: "mission_spend",
      key_loaded: true,
      signed: true,
      submitted: true,
      live: true,
      network_id: 1,
      result: submitted,
    },
  };
}

async function evaluate(body, ctx) {
  if (body && body.intent === "mission_spend") return evaluateMissionSpend(body, ctx);
  if (body && body.tx && body.tx.TransactionType === "OracleSet") {
    dexGates.assertOracleWallet(body.wallet, body.tx);
  }
  const options = ctx || {};
  const env = options.env || {};
  policy.assertAgentGate(env);
  if (!options.skipAuth) assertBearer(options.authorization, env.FOUNDRY_SIGNER_TOKEN);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw policy.coded("refusing empty body", "ARGS");
  policy.assertNoSeedFields(body);
  const dry = options.dry === true || body.dry_run === true;
  const pre = Object.assign({}, options);
  if (!pre.skipRpc && body.wallet && body.wallet !== "W0") {
    const early = policy.agentWallet(body.wallet);
    const urls = rpcFor(early, env);
    if (pre.networkId == null || pre.account == null) {
      const fetched = await tryCandidates(hosts.candidates(urls.http), async (url) => {
        const row = await fetchAccount(url, early, options.fetchImpl);
        return Object.assign({ url }, row);
      });
      if (pre.networkId == null) pre.networkId = fetched.networkId;
      if (pre.account == null) pre.account = fetched.account;
      pre.ws = hosts.matchingWs(fetched.url, urls.ws);
    }
  }
  if (body.intent === "license_buy" && !pre.skipRpc) {
    const buyer = policy.agentWallet(body.wallet);
    const urls = rpcFor(buyer, env);
    const offerId = body.tx && body.tx.NFTokenSellOffer;
    const node = await tryCandidates(hosts.candidates(urls.http), (url) => {
      return licenseLedger.sellOfferAt(url, offerId, options.fetchImpl);
    });
    pre.sellOffer = node;
    pre.offerAmount = node.Amount;
  }
  if (policy.isBatchIntent(body.intent) && !pre.skipRpc) {
    const batchWallet = policy.agentWallet(body.wallet);
    const urls = rpcFor(batchWallet, env);
    const probe = await tryCandidates(hosts.candidates(urls.http), async (url) => {
      const feature = await rpcPost(url, batchWallet, "feature", {}, options.fetchImpl);
      const info = await rpcPost(url, batchWallet, "server_info", {}, options.fetchImpl);
      const networkId = info.info && info.info.network_id;
      if (Number(networkId) !== anchors.XRPL_NETWORK_ID) {
        throw policy.coded(`refusing network id ${networkId}`, "MAINNET");
      }
      return heartbeat.probeFromFeature(feature, { networkId: anchors.XRPL_NETWORK_ID });
    });
    const prior = pre.state || loadDirector(pre.root || anchors.repoRoot());
    pre.state = heartbeat.withBatchProbe(prior, probe);
  }
  if (body.intent === "batch_heartbeat" && !pre.skipRpc) {
    const offerId = heartbeat.sellOfferId(body.tx);
    const urls = rpcFor(policy.agentWallet(body.wallet), env);
    const node = await tryCandidates(hosts.candidates(urls.http), (url) => {
      return heartbeat.readSellOffer(url, offerId, options.fetchImpl);
    });
    pre.sellOffer = node;
    pre.offerAmount = node.Amount;
  }
  const fields = requestFields(body, pre, dry);
  const checked = policy.assertAgentRequest(fields);
  let prepared = checked.tx;
  if (options.autofill) prepared = await options.autofill(prepared, checked.wallet);
  else if (!options.skipRpc) {
    const filled = await autofillLive(prepared, checked.wallet, env, {
      ws: pre.ws,
      clientFactory: options.clientFactory,
    });
    prepared = filled.prepared;
    fields.networkId = filled.networkId;
  }
  if (prepared !== checked.tx) {
    policy.assertAgentRequest(Object.assign({}, fields, { tx: prepared, feeDrops: prepared.Fee || fields.feeDrops }));
  }
  if (dry) {
    return {
      status: 200,
      body: {
        dry_run: true,
        key_loaded: false,
        signed: false,
        submitted: false,
        tx: prepared,
        wallet: checked.wallet.id,
        network_id: fields.networkId == null ? null : Number(fields.networkId),
      },
    };
  }
  const loadSeed = options.loadSeed || ((name) => daemon.readSeed(name, env, options.io, policy.AGENT_KEY_ENVS));
  if (!options.submit) {
    const live = await submitLive(prepared, checked.wallet, env, {
      fields,
      root: fields.root,
      ws: pre.ws,
      clientFactory: options.clientFactory,
    }, loadSeed);
    prepared = live.prepared;
    fields.networkId = live.networkId;
    const submitted = live.submitted;
    const seed = live.seed;
    return finishSuccess(body, prepared, submitted, fields, seed, env, options);
  }
  const seed = loadSeed(checked.wallet.key_env);
  if (!seed) throw policy.coded(`${checked.wallet.key_env} is not loaded. Refusing to sign.`, "NO_SEED");
  let key;
  try {
    if (options.openWallet) key = options.openWallet(seed);
    else {
      const xrpl = require("xrpl");
      key = xrpl.Wallet.fromSeed(seed);
    }
  } catch (error) {
    if (error && error.code) throw error;
    throw policy.coded(`${checked.wallet.key_env} is not a usable seed`, "NO_SEED");
  }
  const classic = key.classicAddress || key.address;
  assertRegularKey(checked.wallet.id, classic, fields.root);
  let submitted;
  try {
    submitted = await options.submit(prepared, { classicAddress: classic, sign: (tx) => key.sign(tx) });
  } catch (error) {
    throw policy.coded(policy.redact(error && error.message ? error.message : "submit failed", [seed, env.FOUNDRY_SIGNER_TOKEN]), (error && error.code) || "SUBMIT");
  }
  fields.wallet = checked.wallet.id;
  return finishSuccess(body, prepared, submitted, fields, seed, env, options);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 65536) {
        reject(policy.coded("body too large", "ARGS"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(policy.coded("body is not JSON", "ARGS"));
      }
    });
    req.on("error", () => reject(policy.coded("body unreadable", "ARGS")));
  });
}

async function signChallenge(body, ctx) {
  const options = ctx || {};
  const env = options.env || {};
  policy.assertAgentGate(env);
  if (!options.skipAuth) assertBearer(options.authorization, env.FOUNDRY_SIGNER_TOKEN);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw policy.coded("refusing empty body", "ARGS");
  policy.assertNoSeedFields(body);
  if (body.tx || body.TransactionType) throw policy.coded("refusing tx on the challenge endpoint", "TX");
  const wallet = policy.agentWallet(body.wallet);
  if (wallet.id !== "W4") throw policy.coded("challenge signing is only for W4", "WALLET");
  const parsed = licenseChallenge.parseChallenge(body.challenge);
  if (parsed.account !== wallet.address) {
    throw policy.coded("challenge account is not the W4 account", "CHALLENGE");
  }
  licenseChallenge.assertFresh(parsed, options.now || new Date());
  let networkId = options.networkId;
  if (networkId == null && !options.skipRpc) {
    const urls = rpcFor(wallet, env);
    const proved = await tryCandidates(hosts.candidates(urls.http), (url) => proveHttp(url, wallet, options.fetchImpl));
    networkId = proved.networkId;
  }
  if (Number(networkId) !== anchors.XRPL_NETWORK_ID) {
    throw policy.coded(`refusing network id ${networkId}`, "MAINNET");
  }
  const dry = options.dry === true || body.dry_run === true;
  if (dry) {
    return {
      status: 200,
      body: {
        dry_run: true,
        key_loaded: false,
        signed: false,
        wallet: "W4",
        account: wallet.address,
        network_id: 1,
      },
    };
  }
  const loadSeed = options.loadSeed || ((name) => daemon.readSeed(name, env, options.io, policy.AGENT_KEY_ENVS));
  let seed = "";
  try {
    seed = loadSeed(wallet.key_env);
    if (!seed) throw policy.coded(`${wallet.key_env} is not loaded. Refusing to sign.`, "NO_SEED");
    const xrpl = require("xrpl");
    let key;
    try {
      key = options.openWallet ? options.openWallet(seed) : xrpl.Wallet.fromSeed(seed);
    } catch (error) {
      if (error && error.code) throw error;
      throw policy.coded(`${wallet.key_env} is not a usable seed`, "NO_SEED");
    }
    const classic = key.classicAddress || key.address;
    assertRegularKey(wallet.id, classic, options.root || anchors.repoRoot());
    const signed = options.signMessage
      ? options.signMessage(parsed.text, key)
      : licenseChallenge.signMessage(parsed.text, key);
    const out = {
      wallet: "W4",
      account: wallet.address,
      address: signed.address,
      public_key: signed.public_key,
      signature: signed.signature,
      network_id: 1,
    };
    const text = JSON.stringify(out);
    if (seed && text.includes(seed)) throw policy.coded("refusing to return a seed", "SEED");
    if (env.FOUNDRY_SIGNER_TOKEN && text.includes(env.FOUNDRY_SIGNER_TOKEN)) {
      throw policy.coded("refusing to echo the signer token", "TOKEN");
    }
    policy.assertNoSeedFields(out);
    return { status: 200, body: out };
  } catch (error) {
    if (error && error.code && error.message && !String(error.message).includes(seed || "\0")) throw error;
    throw policy.coded(
      policy.redact(error && error.message ? error.message : "challenge sign failed", [seed, env.FOUNDRY_SIGNER_TOKEN]),
      (error && error.code) || "SUBMIT"
    );
  } finally {
    seed = "";
  }
}

async function handleNodeRequest(req, ctx) {
  const options = ctx || {};
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/health") return health(options);
  if (req.method === "POST" && url.pathname === "/sign-challenge") {
    const body = await readBody(req);
    return signChallenge(body, Object.assign({}, options, {
      authorization: req.headers && (req.headers.authorization || req.headers.Authorization),
    }));
  }
  if (req.method === "POST" && (url.pathname === "/sign" || url.pathname === "/dry-run")) {
    const body = await readBody(req);
    return evaluate(body, Object.assign({}, options, {
      dry: url.pathname === "/dry-run" || body.dry_run === true,
      authorization: req.headers && (req.headers.authorization || req.headers.Authorization),
    }));
  }
  return { status: 404, body: { error: "not found", code: "PATH" } };
}

function startServer(ctx) {
  const options = ctx || {};
  const env = options.env || process.env;
  policy.assertAgentGate(env);
  assertBearer(`Bearer ${env.FOUNDRY_SIGNER_TOKEN}`, env.FOUNDRY_SIGNER_TOKEN);
  const host = assertBind(options.host || env.FOUNDRY_SIGNER_BIND || DEFAULT_BIND);
  const port = assertPort(options.port || env.FOUNDRY_SIGNER_PORT || DEFAULT_PORT);
  const server = http.createServer(async (req, res) => {
    try {
      const outcome = await handleNodeRequest(req, options);
      const text = JSON.stringify(outcome.body);
      policy.assertPrintSafe(text);
      const token = env.FOUNDRY_SIGNER_TOKEN;
      if (token && text.includes(token)) throw policy.coded("refusing to echo the signer token", "TOKEN");
      res.writeHead(outcome.status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(text);
    } catch (error) {
      const code = error && error.code ? error.code : "FATAL";
      const message = policy.redact(error && error.message ? error.message : "signer failed", [env.FOUNDRY_SIGNER_TOKEN]);
      res.writeHead(statusFor(code), { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      const failBody = { error: message, code };
      if (code === "RPC") failBody.rpc = hosts.endpointState();
      res.end(JSON.stringify(failBody));
    }
  });
  hosts.setStateLogger((line) => console.log(`${new Date().toISOString()} signer ${line}`));
  if (options.reprobeMs !== 0) {
    // Re-probe the primary (and backups) every 5 min even when idle, so the active endpoint
    // and /health state are fresh and a recovery of XRPL Labs is noticed and logged.
    const timer = setInterval(() => {
      health({ env }).catch(() => {});
    }, options.reprobeMs || 300000);
    if (timer.unref) timer.unref();
    server.on("close", () => clearInterval(timer));
  }
  server.listen(port, host);
  return server;
}

async function selfTestDry(deps) {
  const options = deps || {};
  let loads = 0;
  const env = Object.assign({ FOUNDRY_AGENT_SIGN: "yes" }, options.env || {});
  delete env.CI;
  delete env.GITHUB_ACTIONS;
  const outcome = await evaluate({
    wallet: "W5",
    intent: "self-test",
    dry_run: true,
    tx: {
      TransactionType: "Payment",
      Account: anchors.WALLETS.W5.address,
      Destination: anchors.WALLETS.W3.address,
      Amount: "1",
    },
  }, {
    env,
    dry: true,
    skipAuth: true,
    skipRpc: true,
    skipMotions: true,
    metrics: false,
    networkId: 1,
    account: options.account || richAccount(),
    history: [],
    motions: [],
    state: { watched: { batch: { atomic_enabled: false }, walk_in_offer: { status: "open", offer_count: 1 } } },
    now: options.now || new Date("2026-09-28T20:00:00.000Z"),
    loadSeed: () => {
      loads += 1;
      throw policy.coded("dry-run loaded a key", "SEED");
    },
    autofill: async (tx) => Object.assign({}, tx, { Fee: "12", Sequence: 1 }),
  });
  if (loads !== 0 || !outcome.body || outcome.body.key_loaded !== false) {
    throw policy.coded("dry-run loaded a key", "SEED");
  }
  policy.assertNoSeedFields(outcome.body);
  return outcome.body;
}

async function main(argv, deps) {
  const args = Array.isArray(argv) ? argv : [];
  const options = deps || {};
  if (args.includes("--help") || args.includes("-h")) {
    const write = options.stdout || ((text) => console.log(text));
    write(HELP);
    return 0;
  }
  if (args.includes("--self-test-dry")) {
    const body = await selfTestDry(options);
    const text = JSON.stringify(body);
    policy.assertPrintSafe(text);
    const write = options.stdout || ((line) => console.log(line));
    write(text);
    return 0;
  }
  if (args.length) throw policy.coded(`unknown arg ${args[0]}`, "ARGS");
  const env = options.env || process.env;
  if (options.listen === false) {
    policy.assertAgentGate(env);
    assertBearer(`Bearer ${env.FOUNDRY_SIGNER_TOKEN}`, env.FOUNDRY_SIGNER_TOKEN);
    assertBind(env.FOUNDRY_SIGNER_BIND || DEFAULT_BIND);
    return 0;
  }
  startServer(Object.assign({ env }, options));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => {
      if (process.argv.includes("--self-test-dry") || process.argv.includes("--help") || process.argv.includes("-h")) {
        process.exit(code);
      }
    })
    .catch((error) => {
      const code = error && error.code ? error.code : "FATAL";
      console.error(`${code}: ${policy.redact(error && error.message, [process.env.FOUNDRY_SIGNER_TOKEN])}`);
      process.exit(1);
    });
}

module.exports = {
  HELP,
  DEFAULT_BIND,
  evaluateMissionSpend,
  DEFAULT_PORT,
  assertBind,
  assertPort,
  assertBearer,
  assertRegularKey,
  evaluate,
  signChallenge,
  health,
  connectForSign,
  handleNodeRequest,
  startServer,
  selfTestDry,
  publicArchive,
  archiveAction,
  main,
  richAccount,
  walletsReady,
};
