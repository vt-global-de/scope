import { getDashboardPanels } from "./config.mjs";
import { inventoryCertificates, inventoryDnsChecks, toServersConfig, toServicesConfig } from "./inventory-config.mjs";
import { toMonitoringConfig } from "./servers-config.mjs";

export const agentKeyPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function normalizeAgentKey(value) {
  const key = String(value ?? "").trim().toLowerCase();
  if (!agentKeyPattern.test(key)) throw new Error("Agent key must contain 1–64 lowercase letters, digits, underscores, or hyphens.");
  return key;
}

function serviceCheck(group, item, groupIndex, panelIndex, itemIndex, intervalMs) {
  const agentKey = item.health?.agent ?? item.agent;
  if (!agentKey) return null;
  const id = `${group.id ?? groupIndex}:${item.id ?? item.url}`;
  const type = item.health?.type ?? "http";
  if (type === "tcp") {
    let url;
    try { url = item.url ? new URL(item.url) : null; } catch { url = null; }
    return {
      id: `service:${id}`, type, agentKey, targetId: id, name: item.name,
      hostname: item.health.hostname ?? url?.hostname,
      port: item.health.port ?? Number(url?.port || (url?.protocol === "https:" ? 443 : 80)),
      timeoutMs: item.health["timeout-ms"] ?? 4000,
      intervalMs,
      owner: { kind: "service", groupIndex, panelIndex, itemIndex }
    };
  }
  let url = item.url;
  if (item.health?.path) {
    try { const target = new URL(url); target.pathname = item.health.path; url = target.toString(); } catch {}
  }
  return {
    id: `service:${id}`, type: "http", agentKey, targetId: id, name: item.name, url,
    method: item.health?.method, expectedStatuses: item.health?.["expected-status"],
    followRedirects: item.health?.["follow-redirects"] === true,
    timeoutMs: item.health?.["timeout-ms"] ?? 4000,
    intervalMs,
    rejectUnauthorized: item.certificates?.["reject-unauthorized"] !== false,
    owner: { kind: "service", groupIndex, panelIndex, itemIndex }
  };
}

export function buildAgentTasks(inventory, {
  serviceIntervalMs = 60_000, monitoringIntervalMs = 60_000,
  dnsIntervalMs = 300_000, tlsIntervalMs = 3_600_000
} = {}) {
  const serviceConfig = toServicesConfig(inventory);
  const services = serviceConfig.groups.flatMap((group, groupIndex) =>
    getDashboardPanels(group).flatMap((panel, panelIndex) => panel.items.map((item, itemIndex) =>
      serviceCheck(group, item, groupIndex, panelIndex, itemIndex, serviceIntervalMs)).filter(Boolean)));
  const certificates = inventoryCertificates(inventory).filter((check) => check.agent).map((check) => ({
    id: `certificate:${check.id}`, type: "tls", agentKey: check.agent, targetId: check.id, name: check.name,
    hostname: check.hostname, port: Number(check.port ?? 443), serverName: check["server-name"],
    rejectUnauthorized: check["reject-unauthorized"] !== false,
    warningDays: check["warning-days"] ?? 30, timeoutMs: 5000, intervalMs: tlsIntervalMs, owner: check.owner
  }));
  const dns = inventoryDnsChecks(inventory).filter((check) => check.agent).map((check) => ({
    id: `dns:${check.id}`, type: "dns", agentKey: check.agent, targetId: check.id, name: check.name,
    hostname: check.hostname, recordType: check.type ?? "A", expected: check.expected,
    resolvers: check.resolvers, timeoutMs: 4000, intervalMs: dnsIntervalMs, owner: check.owner
  }));
  const docker = toMonitoringConfig(toServersConfig(inventory)).hosts
    .filter((host) => host.enabled !== false && host.agent)
    .map((host) => ({
      id: `monitoring:${host.id}`, type: "docker", agentKey: host.agent, targetId: host.id,
      intervalMs: monitoringIntervalMs, timeoutMs: 15_000,
      host: { id: host.id, name: host.name, connection: host.connection }
    }));
  return [...services, ...certificates, ...dns, ...docker];
}

export function publicAgentTask(task) {
  const { agentKey, targetId, owner, ...result } = task;
  return result;
}

export function createAgentResultReader(database, {
  now = () => new Date(), offlineAfterMs = 90_000, resultMaxAgeMs = 180_000, cacheMs = 1000
} = {}) {
  let cache = [];
  let cachedAt = 0;
  return async function agentResult(agentKey, taskId, taskMaxAgeMs = resultMaxAgeMs) {
    if (Date.now() - cachedAt >= cacheMs) {
      cache = await database.listAgentCheckResults();
      cachedAt = Date.now();
    }
    const agent = cache.find((entry) => entry.agentKey === agentKey);
    const result = cache.find((entry) => entry.agentKey === agentKey && entry.taskId === taskId);
    const agentSeen = agent?.lastSeenAt ? new Date(agent.lastSeenAt).getTime() : 0;
    const agentAvailable = Boolean(agent?.active && agentSeen && now().getTime() - agentSeen <= offlineAfterMs);
    const resultFresh = Boolean(result && now().getTime() - new Date(result.observedAt).getTime() <= taskMaxAgeMs);
    if (!agentAvailable) {
      return {
        status: "pending", detail: `Scope Agent ${agentKey} is unavailable`, source: "agent",
        agentKey, agentStatus: "unavailable", checkedAt: result?.observedAt ?? now().toISOString()
      };
    }
    if (!resultFresh) {
      return {
        status: "pending", detail: `Waiting for a current result from Scope Agent ${agentKey}`,
        source: "agent", agentKey, agentStatus: "online", checkedAt: result?.observedAt ?? now().toISOString()
      };
    }
    return { ...result.result, source: "agent", agentKey, agentStatus: "online", checkedAt: result.observedAt };
  };
}
