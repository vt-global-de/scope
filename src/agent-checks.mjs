import { Resolver } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tcpConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { collectDockerHost } from "./monitoring.mjs";

const reachableHttpStatuses = new Set([401, 403, 429]);

function checked(result, started) {
  return {
    ...result,
    responseTimeMs: Math.round(performance.now() - started),
    checkedAt: new Date().toISOString()
  };
}

function requestHttp(url, task, method, remainingRedirects = 5) {
  return new Promise((resolve) => {
    const requestImpl = url.protocol === "https:" ? httpsRequest : httpRequest;
    const request = requestImpl(url, {
      method,
      headers: { "User-Agent": "Scope-Agent/1.0 check" },
      ...(url.protocol === "https:" ? { rejectUnauthorized: task.rejectUnauthorized !== false } : {})
    }, (response) => {
      if (task.followRedirects && remainingRedirects > 0 && response.statusCode >= 300
        && response.statusCode < 400 && response.headers.location) {
        response.resume();
        requestHttp(new URL(response.headers.location, url), task, method, remainingRedirects - 1).then(resolve);
        return;
      }
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.setTimeout(task.timeoutMs, () => request.destroy(new Error("Request timed out")));
    request.once("error", (error) => resolve(error));
    request.end();
  });
}

async function executeHttp(task) {
  const started = performance.now();
  let url;
  try { url = new URL(task.url); }
  catch { return checked({ status: "down", detail: "Invalid URL" }, started); }
  if (!["http:", "https:"].includes(url.protocol)) {
    return checked({ status: "down", detail: "Unsupported URL protocol" }, started);
  }
  let status = await requestHttp(url, task, task.method ?? "HEAD");
  const isUp = (value) => {
    if (value instanceof Error) return false;
    return task.expectedStatuses?.length
      ? task.expectedStatuses.includes(value)
      : (value >= 200 && value < 400) || reachableHttpStatuses.has(value);
  };
  if (!task.method && !isUp(status)) status = await requestHttp(url, task, "GET");
  if (status instanceof Error) return checked({ status: "down", detail: String(status.message).slice(0, 180) }, started);
  return checked({ status: isUp(status) ? "up" : "down", httpStatus: status, detail: `HTTP ${status}` }, started);
}

function executeTcp(task) {
  return new Promise((resolve) => {
    const started = performance.now();
    const socket = tcpConnect({ host: task.hostname, port: task.port });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(checked(result, started));
    };
    socket.setTimeout(task.timeoutMs, () => finish({ status: "down", detail: "TCP timeout" }));
    socket.once("connect", () => finish({ status: "up", detail: `TCP ${task.hostname}:${task.port}` }));
    socket.once("error", (error) => finish({ status: "down", detail: String(error.message).slice(0, 180) }));
  });
}

async function executeDns(task) {
  const started = performance.now();
  const resolver = new Resolver();
  if (task.resolvers?.length) resolver.setServers(task.resolvers);
  try {
    const answers = await Promise.race([
      resolver.resolve(task.hostname, task.recordType),
      new Promise((_, reject) => setTimeout(() => reject(new Error("DNS timeout")), task.timeoutMs))
    ]);
    const normalized = answers.map((answer) => typeof answer === "string" ? answer : JSON.stringify(answer));
    const matches = !task.expected?.length || task.expected.every((value) => normalized.includes(value));
    return checked({
      status: matches ? "up" : "down",
      detail: matches ? `${normalized.length} answer(s)` : "Expected DNS answer is missing",
      answers: normalized
    }, started);
  } catch (error) {
    return checked({ status: "down", detail: String(error.message).slice(0, 180), answers: [] }, started);
  }
}

function executeTls(task) {
  return new Promise((resolve) => {
    const started = performance.now();
    const socket = tlsConnect({
      host: task.hostname, port: task.port, servername: task.serverName ?? task.hostname,
      rejectUnauthorized: false
    });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(checked(result, started));
    };
    socket.setTimeout(task.timeoutMs, () => finish({ status: "down", detail: "TLS timeout" }));
    socket.once("error", (error) => finish({ status: "down", detail: String(error.message).slice(0, 180) }));
    socket.once("secureConnect", () => {
      const peer = socket.getPeerCertificate();
      if (!peer?.valid_to) { finish({ status: "down", detail: "No certificate received" }); return; }
      const validTo = new Date(peer.valid_to);
      const daysRemaining = Math.ceil((validTo.getTime() - Date.now()) / 86_400_000);
      const trusted = task.rejectUnauthorized === false || socket.authorized;
      const valid = Number.isFinite(validTo.getTime()) && daysRemaining >= 0;
      finish({
        status: trusted && valid ? "up" : "down",
        detail: !valid ? "Certificate has expired" : !trusted ? String(socket.authorizationError || "Certificate is not trusted") : `${daysRemaining} days remaining`,
        validTo: validTo.toISOString(), daysRemaining,
        issuer: peer.issuer?.O ?? peer.issuer?.CN ?? "Unknown",
        subject: peer.subject?.CN ?? task.hostname,
        expiring: valid && daysRemaining <= task.warningDays
      });
    });
  });
}

export async function executeAgentCheck(task) {
  if (task.type === "http") return executeHttp(task);
  if (task.type === "tcp") return executeTcp(task);
  if (task.type === "dns") return executeDns(task);
  if (task.type === "tls") return executeTls(task);
  if (task.type === "docker") {
    const result = await collectDockerHost(task.host, { timeoutMs: task.timeoutMs });
    return {
      status: result.status,
      detail: result.status === "up" ? "Docker Engine API reachable" : result.error,
      ...(result.metrics ? { metrics: result.metrics } : {}),
      checkedAt: result.checkedAt
    };
  }
  throw new Error(`Unsupported agent check type: ${task.type}`);
}

export async function executeAgentChecks(tasks, { concurrency = 4 } = {}) {
  const results = new Array(tasks.length);
  let cursor = 0;
  async function worker() {
    while (cursor < tasks.length) {
      const index = cursor++;
      try { results[index] = { id: tasks[index].id, type: tasks[index].type, ...(await executeAgentCheck(tasks[index])) }; }
      catch (error) {
        results[index] = {
          id: tasks[index].id, type: tasks[index].type, status: "down",
          detail: String(error.message).slice(0, 180), checkedAt: new Date().toISOString()
        };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), tasks.length) }, worker));
  return results;
}
