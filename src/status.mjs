import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tcpConnect } from "node:net";
import { getDashboardPanels } from "./config.mjs";
import { mapWithConcurrency } from "./check-runner.mjs";

const reachableHttpStatuses = new Set([401, 403, 429]);

export function parseHttpUrl(value) {
  if (typeof value !== "string" || value.trim() === "") return null;

  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

export function classifyHttpStatus(httpStatus) {
  if ((httpStatus >= 200 && httpStatus < 400) || reachableHttpStatuses.has(httpStatus)) {
    return "up";
  }
  return "down";
}

function nativeRequest(url, method, timeoutMs, rejectUnauthorized, followRedirects, lookup, remainingRedirects = 5) {
  return new Promise((resolve, reject) => {
    const requestImpl = url.protocol === "https:" ? httpsRequest : httpRequest;
    const request = requestImpl(url, {
      method,
      headers: { "User-Agent": "Scope/1.0 status-check" },
      ...(lookup ? { lookup } : {}),
      ...(url.protocol === "https:" ? { rejectUnauthorized } : {})
    }, (response) => {
      if (followRedirects && remainingRedirects > 0 && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        const redirected = new URL(response.headers.location, url);
        nativeRequest(redirected, method, timeoutMs, rejectUnauthorized, true, lookup, remainingRedirects - 1).then(resolve, reject);
        return;
      }
      response.resume();
      resolve({ status: response.statusCode ?? 0 });
    });
    request.setTimeout(timeoutMs, () => {
      const error = new Error("Request timed out");
      error.name = "AbortError";
      request.destroy(error);
    });
    request.once("error", reject);
    request.end();
  });
}

async function request(url, method, fetchImpl, timeoutMs, rejectUnauthorized, followRedirects, lookup) {
  if (!fetchImpl) return nativeRequest(url, method, timeoutMs, rejectUnauthorized, followRedirects, lookup);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method,
      redirect: followRedirects ? "follow" : "manual",
      signal: controller.signal,
      headers: { "User-Agent": "Scope/1.0 status-check" }
    });
    await response.body?.cancel().catch(() => {});
    return response;
  } finally {
    clearTimeout(timeout);
  }
}

export async function checkUrl(value, {
  fetchImpl, timeoutMs = 4000, rejectUnauthorized = true, method, expectedStatuses, followRedirects = false, lookup
} = {}) {
  const url = parseHttpUrl(value);
  if (!url) {
    return { status: "down", detail: "URL fehlt oder ist ungültig" };
  }

  try {
    const started = performance.now();
    let response = await request(url, method ?? "HEAD", fetchImpl, timeoutMs, rejectUnauthorized, followRedirects, lookup);
    if (!method && classifyHttpStatus(response.status) === "down") {
      response = await request(url, "GET", fetchImpl, timeoutMs, rejectUnauthorized, followRedirects, lookup);
    }
    const status = expectedStatuses?.length
      ? (expectedStatuses.includes(response.status) ? "up" : "down")
      : classifyHttpStatus(response.status);

    return {
      status,
      httpStatus: response.status,
      responseTimeMs: Math.round(performance.now() - started),
      detail: `HTTP ${response.status}`
    };
  } catch (error) {
    const timedOut = error?.name === "AbortError";
    return {
      status: "down",
      detail: timedOut ? "Zeitüberschreitung" : "Nicht erreichbar"
    };
  }
}

export function checkTcp(hostname, port, { timeoutMs = 4000, connectImpl = tcpConnect, lookup } = {}) {
  return new Promise((resolve) => {
    const started = performance.now();
    const socket = connectImpl({ host: hostname, port, ...(lookup ? { lookup } : {}) });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ...result, responseTimeMs: Math.round(performance.now() - started) });
    };
    socket.setTimeout(timeoutMs, () => finish({ status: "down", detail: "TCP-Zeitüberschreitung" }));
    socket.once("connect", () => finish({ status: "up", detail: `TCP ${hostname}:${port}` }));
    socket.once("error", (error) => finish({ status: "down", detail: String(error.message).slice(0, 180) }));
  });
}

export function createStatusChecker(getConfig, options = {}) {
  const ttlMs = options.ttlMs ?? 60000;
  let cachedResults;
  let cachedAt = 0;
  let cachedSignature = "";
  let pendingCheck;

  return async function getStatuses() {
    const config = await getConfig();
    const targets = config.groups.flatMap((group, groupIndex) =>
      getDashboardPanels(group).flatMap((panel, panelIndex) =>
        panel.items.map((item, itemIndex) => ({
          id: `${group.id ?? groupIndex}:${item.id ?? item.url}`,
          name: item.name,
          groupIndex,
          panelIndex,
          itemIndex,
          url: (() => {
            if (!item.health?.path) return item.url;
            try { const target = new URL(item.url); target.pathname = item.health.path; return target.toString(); }
            catch { return item.url; }
          })(),
          health: item.health,
          agent: item.health?.agent ?? item.agent,
          rejectUnauthorized: item.certificates?.["reject-unauthorized"] !== false
        }))
      )
    );
    const signature = JSON.stringify(targets.map(({ url, rejectUnauthorized, health, agent }) => ({ url, rejectUnauthorized, health, agent })));
    const now = Date.now();
    const effectiveTtlMs = targets.some((target) => target.agent) ? Math.min(ttlMs, 5000) : ttlMs;

    if (cachedResults && signature === cachedSignature && now - cachedAt < effectiveTtlMs) {
      return cachedResults;
    }
    if (pendingCheck && signature === cachedSignature) return pendingCheck;

    cachedSignature = signature;
    const currentCheck = mapWithConcurrency(targets, options.concurrency ?? 8,
      async ({ id, name, groupIndex, panelIndex, itemIndex, url, rejectUnauthorized, health, agent }) => {
        let result;
        if (agent && options.agentResult) {
          result = await options.agentResult(agent, `service:${id}`, Math.max(180_000, ttlMs * 3));
        } else if (health?.type === "tcp") {
          let target;
          try { target = url ? new URL(url) : null; } catch { target = null; }
          result = await checkTcp(health.hostname ?? target?.hostname,
            health.port ?? Number(target?.port || (target?.protocol === "https:" ? 443 : 80)), {
              ...options, timeoutMs: health?.["timeout-ms"] ?? options.timeoutMs
            });
        } else {
          result = await checkUrl(url, {
            ...options,
            timeoutMs: health?.["timeout-ms"] ?? options.timeoutMs,
            rejectUnauthorized,
            method: health?.method,
            expectedStatuses: health?.["expected-status"],
            followRedirects: health?.["follow-redirects"] === true
          });
        }
        return { id, name, groupIndex, panelIndex, itemIndex, ...result };
      });
    pendingCheck = currentCheck;

    try {
      const results = await currentCheck;
      if (signature === cachedSignature) {
        cachedResults = results;
        cachedAt = Date.now();
      }
      return results;
    } finally {
      if (pendingCheck === currentCheck) pendingCheck = undefined;
    }
  };
}
