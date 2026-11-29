"use strict";

/**
 * Shared harness for tests that spawn real Foundry child processes
 * (mission signer, worker, diagnostic CLIs).
 *
 * Why this exists: the suites used to hard-code signer ports (18788-18798),
 * pass the whole parent environment to children and give a signer 5 seconds
 * to come up. On a machine that also runs the live Foundry services (or two
 * test runs at once) that meant:
 *   - two runs (or a stale child) shared a port, so a worker talked to the
 *     wrong signer or the poll timed out with "signer did not listen";
 *   - a signer that never answered was never killed, and its piped stdio
 *     kept the test process alive, so `npm test` stalled;
 *   - FOUNDRY_* / MISSION_* / *_TOKEN values from an operator shell leaked
 *     into children and changed their behaviour.
 *
 * This module gives each child an OS-assigned free port, an environment
 * stripped of operator settings and credentials, a startup wait that fails
 * fast (with stderr) if the child exits, and guaranteed cleanup.
 */

const net = require("node:net");
const { after } = require("node:test");

// Ports owned by long-lived Foundry services. A test never hands these out.
const LIVE_PORTS = new Set([8787, 8788, 8789, 8790, 8791, 8792, 8793, 8794, 8795]);

// Operator configuration and credentials that must never flow from the
// shell running the tests into a test child.
const SCRUB_PREFIX = /^(FOUNDRY_|MISSION_|AETHER_|HERALD_|OLLAMA_|MCP_|W\d+_|X402_|XRPL_|XAHAU_)/;
const SCRUB_SUFFIX = /(_SEED|_SECRET|_TOKEN|_PRIVATE_KEY|_API_KEY|_PASSWORD)$/;

function isolatedEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (SCRUB_PREFIX.test(key) || SCRUB_SUFFIX.test(key)) continue;
    if (key === "CI" || key === "GITHUB_ACTIONS") continue;
    env[key] = value;
  }
  return Object.assign(env, extra || {});
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => {
        if (LIVE_PORTS.has(port)) freePort().then(resolve, reject);
        else resolve(port);
      });
    });
  });
}

const tracked = new Set();

function track(child) {
  tracked.add(child);
  child.once("exit", () => tracked.delete(child));
  return child;
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch (_) { /* gone */ } }, 3000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    try { child.kill("SIGTERM"); } catch (_) { clearTimeout(timer); resolve(); }
  });
}

async function stopAll() {
  await Promise.all([...tracked].map(stopChild));
}

// Kill anything a failed test left behind so it cannot hold a port or keep
// the test process alive.
after(stopAll);
process.once("exit", () => {
  for (const child of tracked) {
    try { child.kill("SIGKILL"); } catch (_) { /* gone */ }
  }
});

const STARTUP_MS = Number(process.env.TEST_CHILD_STARTUP_MS) || 30000;

/**
 * Wait until `child` answers GET http://127.0.0.1:<port>/health with JSON.
 * Rejects early with the child's stderr if it exits first.
 */
function waitForHealth(child, port, label, timeoutMs) {
  const name = label || "signer";
  const limit = timeoutMs || STARTUP_MS;
  track(child);
  let stderr = "";
  if (child.stderr) child.stderr.on("data", (chunk) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      if (error) {
        stopChild(child).then(() => reject(error));
      } else {
        resolve();
      }
    };
    const onExit = (code, signal) => finish(new Error(`${name} exited before listening (code ${code}, signal ${signal}): ${stderr.trim().slice(-500)}`));
    const timer = setTimeout(() => finish(new Error(`${name} did not listen on 127.0.0.1:${port} within ${limit}ms: ${stderr.trim().slice(-500)}`)), limit);
    child.once("exit", onExit);
    const poll = () => {
      if (done) return;
      fetch(`http://127.0.0.1:${port}/health`).then((res) => res.json()).then(() => finish(null)).catch(() => setTimeout(poll, 50));
    };
    poll();
  });
}

module.exports = { LIVE_PORTS, isolatedEnv, freePort, track, stopChild, stopAll, waitForHealth };
