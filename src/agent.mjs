import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { arch, hostname, platform } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_PROTOCOL_VERSION, AGENT_CAPABILITIES, createAgentCredential } from "./agents.mjs";
import { executeAgentChecks } from "./agent-checks.mjs";

const packageInfo = JSON.parse(await readFile(resolve(fileURLToPath(new URL("..", import.meta.url)), "package.json"), "utf8"));

function normalizeServerUrl(value, allowInsecure = false) {
  const url = new URL(String(value ?? ""));
  const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== "https:" && !(allowInsecure || local))) {
    throw new Error("SCOPE_SERVER_URL must use HTTPS and must not contain credentials.");
  }
  url.pathname = url.pathname.replace(/\/$/, "");
  url.search = "";
  url.hash = "";
  return url;
}

function normalizeCapabilities(value) {
  const requested = [...new Set(String(value ?? "http,tcp,dns,tls").split(",").map((item) => item.trim()).filter(Boolean))];
  if (requested.some((item) => !AGENT_CAPABILITIES.includes(item))) throw new Error("SCOPE_AGENT_CAPABILITIES contains an unsupported capability.");
  return requested;
}

function normalizeAgentKey(value) {
  const key = String(value ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(key)) {
    throw new Error("SCOPE_AGENT_KEY must contain 1–64 lowercase letters, digits, underscores, or hyphens.");
  }
  return key;
}

async function requestJson(url, { method = "POST", body, credential, timeoutMs = 15000 } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      "content-type": "application/json",
      ...(credential ? { authorization: `Bearer ${credential}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Scope returned HTTP ${response.status}.`);
  return result;
}

async function readIdentity(path) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeIdentity(path, identity) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
}

export function createAgentRuntime({
  serverUrl = process.env.SCOPE_SERVER_URL,
  enrollmentToken = process.env.SCOPE_AGENT_ENROLLMENT_TOKEN,
  agentKey = process.env.SCOPE_AGENT_KEY,
  agentName = process.env.SCOPE_AGENT_NAME,
  identityFile = process.env.SCOPE_AGENT_IDENTITY_FILE ?? "/var/lib/scope-agent/identity.json",
  capabilityList = process.env.SCOPE_AGENT_CAPABILITIES,
  allowInsecure = process.env.SCOPE_AGENT_ALLOW_INSECURE === "true",
  intervalMs = Number.parseInt(process.env.SCOPE_AGENT_HEARTBEAT_INTERVAL_MS ?? "30000", 10),
  checkConcurrency = Number.parseInt(process.env.SCOPE_AGENT_CHECK_CONCURRENCY ?? "4", 10),
  fetchJson = requestJson,
  logger = console,
  executeChecks = executeAgentChecks
} = {}) {
  const baseUrl = normalizeServerUrl(serverUrl, allowInsecure);
  const key = normalizeAgentKey(agentKey);
  const configuredName = String(agentName ?? "").trim();
  if (configuredName.length > 120 || /[\r\n\t]/.test(configuredName)) {
    throw new Error("SCOPE_AGENT_NAME must contain at most 120 printable characters.");
  }
  const capabilities = normalizeCapabilities(capabilityList);
  const safeIntervalMs = Math.max(5000, Number.isFinite(intervalMs) ? intervalMs : 30000);
  const safeCheckConcurrency = Math.min(16, Math.max(1, Number.isFinite(checkConcurrency) ? checkConcurrency : 4));
  const metadata = { hostname: hostname(), platform: platform(), architecture: arch(), version: packageInfo.version };
  let stopped = false;
  let identity;
  let pendingResults = [];
  const lastExecutedAt = new Map();
  let connectionAnnounced = false;
  let assignmentSignature;

  function announceAssignments(tasks = []) {
    const signature = tasks.map((task) => `${task.id}:${task.type}:${task.intervalMs ?? ""}`).sort().join("|");
    if (signature === assignmentSignature) return;
    assignmentSignature = signature;
    const types = Object.entries(tasks.reduce((summary, task) => {
      summary[task.type] = (summary[task.type] ?? 0) + 1;
      return summary;
    }, {})).map(([type, count]) => `${type.toUpperCase()}=${count}`).join(", ");
    logger.info(`Scope Agent assignments: ${tasks.length} check(s)${types ? ` (${types})` : ""}.`);
  }

  async function enroll() {
    if (!enrollmentToken) throw new Error("No agent identity exists and SCOPE_AGENT_ENROLLMENT_TOKEN is not set.");
    const result = await fetchJson(new URL("/api/agent/enroll", baseUrl), {
      body: { token: enrollmentToken, key, protocolVersion: AGENT_PROTOCOL_VERSION, capabilities, metadata }
    });
    identity = { id: result.agent.id, credential: result.credential, enrolledAt: new Date().toISOString() };
    await writeIdentity(identityFile, identity);
    logger.info(`Scope Agent enrolled as ${result.agent.name} (${result.agent.id}).`);
  }

  async function heartbeat() {
    const result = await fetchJson(new URL("/api/agent/heartbeat", baseUrl), {
      body: {
        key, ...(configuredName ? { name: configuredName } : {}),
        protocolVersion: AGENT_PROTOCOL_VERSION, capabilities, metadata
      },
      credential: identity.credential
    });
    if (result.protocolVersion !== AGENT_PROTOCOL_VERSION) throw new Error("Scope negotiated an unsupported protocol version.");
    return result;
  }

  async function submitResults(results) {
    if (!results.length) return;
    for (let offset = 0; offset < results.length; offset += 500) {
      await fetchJson(new URL("/api/agent/results", baseUrl), {
        body: { results: results.slice(offset, offset + 500) }, credential: identity.credential, timeoutMs: 30000
      });
    }
  }

  async function runChecks(tasks = []) {
    if (!tasks.length) return [];
    const supported = tasks.filter((task) => capabilities.includes(task.type));
    const results = await executeChecks(supported, { concurrency: safeCheckConcurrency });
    await submitResults(results);
    return results;
  }

  async function confirmRotation() {
    await fetchJson(new URL("/api/agent/rotation/confirm", baseUrl), { credential: identity.credential });
    const { rotationPending, ...confirmedIdentity } = identity;
    identity = confirmedIdentity;
    await writeIdentity(identityFile, identity);
    logger.info("Scope Agent credential rotation completed.");
  }

  async function rotateCredential() {
    const replacement = createAgentCredential(identity.id);
    await fetchJson(new URL("/api/agent/rotation/stage", baseUrl), {
      body: { credential: replacement }, credential: identity.credential
    });
    identity = { ...identity, credential: replacement, rotationPending: true };
    await writeIdentity(identityFile, identity);
    await confirmRotation();
  }

  return {
    async initialize() {
      identity = await readIdentity(identityFile);
      if (!identity) await enroll();
      return identity;
    },
    async run() {
      if (!identity) await this.initialize();
      let failures = 0;
      while (!stopped) {
        try {
          if (identity.rotationPending) await confirmRotation();
          if (pendingResults.length) {
            await submitResults(pendingResults);
            pendingResults = [];
          }
          const result = await heartbeat();
          if (!connectionAnnounced) {
            logger.info(`Scope Agent connected as ${key}.`);
            connectionAnnounced = true;
          }
          announceAssignments(result.tasks);
          if (result.rotationRequested) await rotateCredential();
          if (result.tasks?.length) {
            const checkStartedAt = Date.now();
            const dueTasks = result.tasks.filter((task) =>
              checkStartedAt - (lastExecutedAt.get(task.id) ?? 0) >= Math.max(5000, task.intervalMs ?? safeIntervalMs));
            const results = await executeChecks(dueTasks, { concurrency: safeCheckConcurrency });
            for (const task of dueTasks) lastExecutedAt.set(task.id, checkStartedAt);
            try { await submitResults(results); }
            catch (error) {
              pendingResults = results.slice(-500);
              throw error;
            }
          }
          if (failures) logger.info("Scope Agent connection restored.");
          failures = 0;
        } catch (error) {
          failures += 1;
          logger.warn(`Scope Agent heartbeat failed: ${error.message}`);
        }
        const backoff = Math.min(300000, safeIntervalMs * (2 ** Math.min(failures, 4)));
        await new Promise((resolvePromise) => setTimeout(resolvePromise, backoff));
      }
    },
    stop() { stopped = true; },
    heartbeat,
    runChecks,
    rotateCredential,
    confirmRotation,
    get identity() { return identity; }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const runtime = createAgentRuntime();
    process.once("SIGTERM", () => runtime.stop());
    process.once("SIGINT", () => runtime.stop());
    await runtime.run();
  } catch (error) {
    console.error(`Scope Agent could not start: ${error.message}`);
    process.exitCode = 1;
  }
}
