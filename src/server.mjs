import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify as stringifyYaml } from "yaml";
import { createCertificateChecker } from "./certificates.mjs";
import { createAgentService } from "./agents.mjs";
import { buildAgentTasks, createAgentResultReader } from "./agent-tasks.mjs";
import { createDatabase } from "./database.mjs";
import { createDnsChecker } from "./dns-checks.mjs";
import { guestViewEnabled } from "./guest-services.mjs";
import { applyGuestLayout, createGuestLayoutReader, guestAreas, validateGuestLayout } from "./guest-layout.mjs";
import { createCachedLookup } from "./dns-cache.mjs";
import { diagnoseServer, diagnoseUrl } from "./diagnostics.mjs";
import { createDiscoveryManager, discoveryProviderDependencies } from "./discovery.mjs";
import { mergeInventoryYaml, orderServiceFields, prepareDiscoveredService } from "./discovery-export.mjs";
import {
  categoryIdentifier, createGuestServices, createInventoryConfigStore, inventoryCapabilities, inventoryCertificates, inventoryDnsChecks,
  toServersConfig, toServicesConfig
} from "./inventory-config.mjs";
import { createMonitoringCollector } from "./monitoring.mjs";
import { createMetricsRegistry } from "./metrics.mjs";
import { createNotificationIconPng } from "./notification-brand.mjs";
import { createNotificationDispatcher } from "./notification-dispatcher.mjs";
import { publicNotificationChannels, resolveNotificationChannel } from "./notifications-config.mjs";
import { sendTestNotification } from "./notifications.mjs";
import {
  createOidcFlow, expiredOidcCookie, oidcCallbackPath, oidcSessionTtlMs, oidcStartPath, readOidcSettings
} from "./oidc-auth.mjs";
import {
  createUserAuthenticator, hashPassword, sanitizePreferences, secureRequest, validateAccountCredentials, verifyPassword
} from "./user-auth.mjs";
import { createLocalMfa, mfaAttemptKey, mfaFailure, mfaLimit } from "./local-mfa.mjs";
import { effectivePermissions } from "./access-policy.mjs";
import { resolveConnection, toPublicConnection } from "./remote-config.mjs";
import { createRemoteSessionManager } from "./remote-sessions.mjs";
import { checkRemoteConnection, createRemoteStatusChecker } from "./remote-status.mjs";
import { inventoryTargetIds, scopedTargetIds } from "./scope-targets.mjs";
import { toMonitoringConfig, toRemoteConfig } from "./servers-config.mjs";
import { createStatusChecker } from "./status.mjs";

const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const publicDir = resolve(rootDir, "public");
const xtermDir = resolve(rootDir, "node_modules/@xterm/xterm");
const xtermFitDir = resolve(rootDir, "node_modules/@xterm/addon-fit");
const noVncDir = resolve(process.env.NOVNC_PUBLIC_DIR ?? "/usr/share/novnc");
const inventoryConfigFile = resolve(process.env.INVENTORY_CONFIG_FILE ?? resolve(rootDir, "config/inventory.yaml"));
const host = process.env.HOST ?? "0.0.0.0";
const port = Number.parseInt(process.env.PORT ?? "3000", 10);
const authRequired = process.env.REMOTE_AUTH_REQUIRED !== "false";
const userHeader = (process.env.REMOTE_USER_HEADER ?? "x-authentik-username").toLowerCase();
const remoteAccessRole = process.env.REMOTE_ACCESS_ROLE ?? "operator";
if (!["operator", "admin"].includes(remoteAccessRole)) throw new Error("REMOTE_ACCESS_ROLE muss operator oder admin sein.");
const rawPublicUrl = (process.env.SCOPE_PUBLIC_URL ?? "").trim();
let instanceUrl;
if (rawPublicUrl) {
  try {
    const parsed = new URL(rawPublicUrl);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
    parsed.search = "";
    parsed.hash = "";
    instanceUrl = parsed.toString().replace(/\/$/, "");
  } catch {
    throw new Error("SCOPE_PUBLIC_URL muss eine gültige HTTP- oder HTTPS-URL ohne Zugangsdaten sein.");
  }
}
const rawIconBaseUrl = (process.env.ICON_BASE_URL ?? "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons").trim();
const iconBaseUrl = rawIconBaseUrl.replace(/\/+$/, "");
let validIconBaseUrl = iconBaseUrl.startsWith("/") && !iconBaseUrl.startsWith("//");
if (!validIconBaseUrl) {
  try {
    validIconBaseUrl = new URL(iconBaseUrl).protocol === "https:";
  } catch {
    validIconBaseUrl = false;
  }
}
if (!validIconBaseUrl) throw new Error("ICON_BASE_URL muss ein relativer Pfad oder eine HTTPS-URL sein.");
const getInventory = createInventoryConfigStore(inventoryConfigFile);
const getValidatedInventory = async () => {
  return getInventory();
};
const getConfig = async () => {
  const inventory = await getInventory();
  return inventoryCapabilities(inventory).services
    ? toServicesConfig(inventory)
    : { title: inventory.title, subtitle: inventory.subtitle, groups: [] };
};
const getServersConfig = async () => {
  const inventory = await getInventory();
  return inventoryCapabilities(inventory).servers ? toServersConfig(inventory) : { servers: [] };
};
const getRemoteConfig = async () => toRemoteConfig(await getServersConfig());
const getMonitoringConfig = async () => toMonitoringConfig(await getServersConfig());
const packageInfo = JSON.parse(await readFile(resolve(rootDir, "package.json"), "utf8"));
const database = createDatabase();
const getAgentTasks = async (agentKey) => buildAgentTasks(await getInventory(), {
  serviceIntervalMs: Number.parseInt(process.env.STATUS_CACHE_TTL_MS ?? "60000", 10),
  monitoringIntervalMs: Number.parseInt(process.env.MONITORING_CACHE_TTL_MS ?? "60000", 10),
  dnsIntervalMs: Number.parseInt(process.env.DNS_CACHE_TTL_MS ?? "300000", 10),
  tlsIntervalMs: Number.parseInt(process.env.CERTIFICATE_CACHE_TTL_MS ?? "3600000", 10)
})
  .filter((task) => task.agentKey === agentKey);
const agents = createAgentService({ database, getTasks: getAgentTasks });
const getAgentResult = createAgentResultReader(database, {
  offlineAfterMs: Number.parseInt(process.env.SCOPE_AGENT_OFFLINE_AFTER_MS ?? "90000", 10),
  resultMaxAgeMs: Number.parseInt(process.env.SCOPE_AGENT_RESULT_MAX_AGE_MS ?? "180000", 10)
});
const notificationIcon = createNotificationIconPng();
const notificationDispatcher = createNotificationDispatcher({ database, getInventory, instanceUrl });
const localMfa = createLocalMfa();
const userAuthenticator = createUserAuthenticator(database, { mfa: localMfa });
let oidcSettings;
try {
  oidcSettings = readOidcSettings();
} catch (error) {
  console.warn(`OIDC ist deaktiviert: ${error.message}`);
}
const oidcFlow = oidcSettings && createOidcFlow(oidcSettings);
const metrics = createMetricsRegistry({ version: packageInfo.version });

async function recordAgentAudit(event) {
  try {
    await database.recordAudit(event);
  } catch (error) {
    console.error(`Agent-Audit konnte nicht gespeichert werden (${event.action}): ${error.message}`);
  }
}

let shuttingDown = false;
let startupFailure;
const checkConcurrency = Number.parseInt(process.env.STATUS_CHECK_CONCURRENCY ?? "8", 10);
const configuredHistoryIntervalMs = Number.parseInt(process.env.STATUS_HISTORY_INTERVAL_MS ?? "60000", 10);
const historyIntervalMs = Number.isInteger(configuredHistoryIntervalMs)
  ? Math.max(15000, configuredHistoryIntervalMs)
  : 60000;
const historyJitterMs = Math.max(0, Number.parseInt(process.env.STATUS_HISTORY_JITTER_MS ?? "5000", 10) || 0);
const statusTtlMs = Number.parseInt(process.env.STATUS_CACHE_TTL_MS ?? "60000", 10);
const cachedLookup = createCachedLookup({
  ttlMs: Number.parseInt(process.env.DNS_LOOKUP_CACHE_TTL_MS ?? "300000", 10)
});
const sessions = createRemoteSessionManager({
  attachTimeoutMs: Number.parseInt(process.env.REMOTE_SESSION_ATTACH_TIMEOUT_MS ?? "30000", 10),
  maxDurationMs: Number.parseInt(process.env.REMOTE_SESSION_MAX_DURATION_MS ?? String(8 * 60 * 60 * 1000), 10),
  idleTimeoutMs: Number.parseInt(process.env.REMOTE_SESSION_IDLE_TIMEOUT_MS ?? String(15 * 60 * 1000), 10),
  maxSessions: Number.parseInt(process.env.REMOTE_SESSION_MAX_CONCURRENT ?? "4", 10)
});
const getStatuses = createStatusChecker(getConfig, {
  timeoutMs: Number.parseInt(process.env.STATUS_CHECK_TIMEOUT_MS ?? "4000", 10),
  ttlMs: statusTtlMs,
  concurrency: checkConcurrency,
  lookup: cachedLookup,
  agentResult: getAgentResult
});
const guestSnapshots = new WeakMap();
const guestLayout = createGuestLayoutReader(() => database.getGuestLayout());
function guestServiceSnapshot(inventory) {
  if (!guestSnapshots.has(inventory)) {
    guestSnapshots.set(inventory, inventoryCapabilities(inventory).services ? createGuestServices(inventory) : []);
  }
  return guestSnapshots.get(inventory);
}
const remoteStatusOptions = {
  timeoutMs: Number.parseInt(process.env.REMOTE_STATUS_CHECK_TIMEOUT_MS ?? "3000", 10),
  concurrency: checkConcurrency,
  lookup: cachedLookup
};
const getRemoteStatuses = createRemoteStatusChecker(getRemoteConfig, {
  ...remoteStatusOptions,
  ttlMs: Number.parseInt(process.env.REMOTE_STATUS_CACHE_TTL_MS ?? "60000", 10)
});
const getMonitoring = createMonitoringCollector(getMonitoringConfig, {
  timeoutMs: Number.parseInt(process.env.MONITORING_CHECK_TIMEOUT_MS ?? "15000", 10),
  ttlMs: Number.parseInt(process.env.MONITORING_CACHE_TTL_MS ?? "60000", 10),
  concurrency: checkConcurrency,
  lookup: cachedLookup,
  agentResult: getAgentResult
});
const getDiscovery = createDiscoveryManager(getInventory, {
  timeoutMs: Number.parseInt(process.env.DISCOVERY_TIMEOUT_MS ?? "5000", 10),
  ttlMs: Number.parseInt(process.env.DISCOVERY_CACHE_TTL_MS ?? "300000", 10),
  lookup: cachedLookup
});

function exportableSuggestion(suggestion) {
  const { providerId, newCategory, newGroup, ...service } = suggestion;
  return orderServiceFields(Object.fromEntries(Object.entries(service).filter(([, value]) =>
    value !== "" && value !== undefined)));
}

function reviewedSuggestion(discovered, input, { newCategory, newGroup, serverIds = new Set() } = {}) {
  const identifier = String(input?.id ?? discovered.id).trim().toLowerCase();
  const name = String(input?.name ?? discovered.name).trim();
  const description = String(input?.description ?? discovered.description ?? "").trim();
  const icon = String(input?.icon ?? discovered.icon ?? "").trim();
  const dependencies = input?.["depends-on"] ?? discovered["depends-on"] ?? [];
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(identifier)) throw new HttpError(400, "Die Service-ID ist ungültig.");
  if (!name || name.length > 120) throw new HttpError(400, "Der Service-Name muss zwischen 1 und 120 Zeichen lang sein.");
  if (description.length > 240) throw new HttpError(400, "Die Beschreibung darf höchstens 240 Zeichen lang sein.");
  if (icon.length > 240 || /[\r\n]/.test(icon)) throw new HttpError(400, "Das Icon ist ungültig.");
  if (!Array.isArray(dependencies) || dependencies.some((id) => typeof id !== "string" || !serverIds.has(id))
    || new Set(dependencies).size !== dependencies.length) {
    throw new HttpError(400, "depends-on enthält unbekannte oder doppelte Server-IDs.");
  }
  return {
    id: identifier, name,
    ...(description ? { description } : {}),
    url: discovered.url,
    ...(icon ? { icon } : {}),
    "depends-on": dependencies,
    providerId: discovered.providerId,
    ...(newCategory ? { newCategory } : {}),
    ...(newGroup ? { newGroup } : {})
  };
}

async function persistDiscovery(discovery) {
  metrics.updateDiscovery(discovery);
  await Promise.all([
    database.recordDiscoverySnapshot(discovery),
    database.syncDiscoveryProposals(discovery.drift?.suggestions ?? [])
  ]);
  return discovery;
}

function discoveryDestinations(inventory) {
  return (inventory.menu.services?.groups ?? []).flatMap((group, groupIndex) => group.categories.map((category, categoryIndex) => ({
    groupId: group.id,
    groupName: group.name,
    categoryId: categoryIdentifier(category, categoryIndex),
    categoryName: category.name,
    groupIndex,
    categoryIndex
  })));
}

function discoveryGroups(inventory) {
  return (inventory.menu.services?.groups ?? []).map((group, groupIndex) => ({
    groupId: group.id, groupName: group.name, groupIndex
  }));
}

async function discoveryPayload(discovery) {
  const proposals = await database.listDiscoveryProposals();
  const review = { pending: 0, accepted: 0, rejected: 0 };
  proposals.forEach((proposal) => {
    const state = proposal.state === "ignored" ? "rejected" : proposal.state;
    review[state] = (review[state] ?? 0) + 1;
  });
  const proposalStates = new Map(proposals.map((proposal) => [
    `${proposal.suggestion.providerId}:${proposal.suggestion.url}`, proposal.state
  ]));
  return {
    ...discovery,
    providerInventory: {
      ...discovery.providerInventory,
      providers: discovery.providerInventory.providers.map((provider) => ({
        ...provider,
        available: provider.available.map((service) => ({
          ...service,
          reviewState: proposalStates.get(`${provider.provider.id}:${service.url}`) === "ignored"
            ? "rejected"
            : proposalStates.get(`${provider.provider.id}:${service.url}`) ?? "pending"
        }))
      })),
      summary: { ...discovery.providerInventory.summary, review }
    },
    history: await database.discoveryHistory({ limit: 20 })
  };
}

async function discoveryExport(inventory, format) {
  const proposals = (await database.listDiscoveryProposals()).filter((proposal) => proposal.state === "accepted");
  const destinations = discoveryDestinations(inventory);
  const changes = proposals.map((proposal) => {
    const newCategory = proposal.suggestion.newCategory;
    const newGroup = proposal.suggestion.newGroup;
    const destination = destinations.find((item) => item.groupId === proposal.targetGroup && item.categoryId === proposal.targetCategory)
      ?? (newGroup && newCategory ? {
        groupId: newGroup.id, groupName: newGroup.name, groupIndex: null, isNewGroup: true,
        categoryId: newCategory.id, categoryName: newCategory.name, categoryIndex: null, isNew: true
      } : newCategory ? {
        ...discoveryGroups(inventory).find((item) => item.groupId === proposal.targetGroup),
        categoryId: newCategory.id, categoryName: newCategory.name, categoryIndex: null, isNew: true
      } : undefined);
    if (!destination) throw new Error(`Discovery-Ziel für Vorschlag ${proposal.id} ist nicht mehr verfügbar.`);
    const provider = (inventory.discovery?.providers ?? []).find((item) => item.id === proposal.suggestion.providerId);
    const suggestion = Object.hasOwn(proposal.suggestion, "depends-on") || !provider
      ? proposal.suggestion
      : { ...proposal.suggestion, "depends-on": discoveryProviderDependencies(inventory, provider) };
    return {
      ...proposal,
      destination,
      service: prepareDiscoveredService(inventory, destination, exportableSuggestion(suggestion))
    };
  });
  if (format === "review") {
    return { version: 1, generatedAt: new Date().toISOString(), changes: changes.map((item) => ({
      group: item.destination.groupId,
      ...(item.destination.isNewGroup ? { groupName: item.destination.groupName } : {}),
      category: item.destination.categoryId,
      ...(item.destination.isNew ? { categoryName: item.destination.categoryName } : {}),
      service: item.service
    })) };
  }
  const additions = changes.filter((change) => {
    if (change.destination.isNewGroup) return true;
    if (change.destination.isNew) return Number.isInteger(change.destination.groupIndex);
    const category = inventory.menu.services.groups[change.destination.groupIndex]
      ?.categories[change.destination.categoryIndex];
    return category && !category.services.some((service) => service.id === change.service.id || service.url === change.service.url);
  });
  return mergeInventoryYaml(await readFile(inventoryConfigFile, "utf8"), additions);
}
const getCertificateStatuses = createCertificateChecker(async () => {
  const inventory = await getInventory();
  return inventoryCapabilities(inventory).certificates ? inventoryCertificates(inventory) : [];
}, {
  timeoutMs: Number.parseInt(process.env.CERTIFICATE_CHECK_TIMEOUT_MS ?? "5000", 10),
  ttlMs: Number.parseInt(process.env.CERTIFICATE_CACHE_TTL_MS ?? "3600000", 10),
  concurrency: checkConcurrency,
  lookup: cachedLookup,
  agentResult: getAgentResult
});
const getDnsStatuses = createDnsChecker(async () => {
  const inventory = await getInventory();
  return inventoryCapabilities(inventory).dns ? inventoryDnsChecks(inventory) : [];
}, {
  timeoutMs: Number.parseInt(process.env.DNS_CHECK_TIMEOUT_MS ?? "4000", 10),
  ttlMs: Number.parseInt(process.env.DNS_CACHE_TTL_MS ?? "300000", 10),
  concurrency: checkConcurrency,
  agentResult: getAgentResult
});

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml"
};

class HttpError extends Error {
  constructor(statusCode, message, { expose = false } = {}) {
    super(message);
    this.statusCode = statusCode;
    this.expose = expose;
  }
}

function sendJson(response, statusCode, body) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(body));
}

function redirect(response, location) {
  response.writeHead(302, { Location: location, "Cache-Control": "no-store" });
  response.end();
}

function sendText(response, statusCode, body, contentType = "text/plain; charset=utf-8") {
  response.writeHead(statusCode, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(body);
}

function metricRoute(pathname) {
  return pathname
    .replace(/^\/api\/notifications\/[^/]+\/test$/, "/api/notifications/:id/test")
    .replace(/^\/api\/notifications\/[^/]+\/enabled$/, "/api/notifications/:id/enabled")
    .replace(/^\/api\/remote\/connections\/[^/]+\/launch$/, "/api/remote/connections/:id/launch")
    .replace(/^\/api\/remote\/sessions\/[^/]+\/diagnostics$/, "/api/remote/sessions/:id/diagnostics")
    .replace(/^\/api\/remote\/sessions\/[^/]+$/, "/api/remote/sessions/:id")
    .replace(/^\/api\/admin\/users\/[^/]+\/active$/, "/api/admin/users/:id/active")
    .replace(/^\/api\/admin\/agents\/[^/]+\/(rotate|revoke)$/, "/api/admin/agents/:id/:action")
    .replace(/^\/api\/admin\/agents\/[^/]+$/, "/api/admin/agents/:id");
}

export function requestOriginAllowed(request, publicUrl = instanceUrl) {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return true;
  if (String(request.headers["sec-fetch-site"] ?? "").toLowerCase() === "cross-site") return false;
  const origin = request.headers.origin;
  if (!origin) return true;
  const trustProxy = process.env.TRUST_PROXY_HEADERS === "true";
  const forwardedHost = trustProxy ? String(request.headers["x-forwarded-host"] ?? "").split(",", 1)[0].trim() : "";
  const forwardedProto = trustProxy ? String(request.headers["x-forwarded-proto"] ?? "").split(",", 1)[0].trim() : "";
  const target = publicUrl
    ? new URL(publicUrl).origin
    : `${forwardedProto || (request.socket?.encrypted ? "https" : "http")}://${forwardedHost || request.headers.host}`;
  try { return new URL(origin).origin === target; } catch { return false; }
}

async function requireMetricsAccess(request) {
  const expected = process.env.METRICS_BEARER_TOKEN;
  if (!expected) {
    const inventory = await getValidatedInventory().catch(() => null);
    if (inventory && !guestViewEnabled(inventory)) return;
    throw new HttpError(401, "Metrik-Zugriff verweigert.");
  }
  if (request.headers.authorization !== `Bearer ${expected}`) throw new HttpError(401, "Metrik-Zugriff verweigert.");
}

function remoteAddress(request) {
  return request.socket?.remoteAddress ?? "";
}

async function readJson(request, maximumBytes = 4096) {
  if (!String(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "Content-Type application/json erforderlich.");
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maximumBytes) throw new HttpError(413, "Anfrage ist zu groß.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "Ungültige JSON-Anfrage.");
  }
}

async function authenticatedUser(request) {
  if (request.scopeUser !== undefined) return request.scopeUser;
  const user = await userAuthenticator.user(request);
  request.scopeUser = user?.oidcIssuer && (!oidcSettings || user.oidcIssuer !== oidcSettings.issuerIdentifier
    || user.oidcPolicy !== `${oidcSettings.policy}:${user.role}` || (await getInventory()).authenticate !== true) ? null : user;
  return request.scopeUser;
}

async function getRequestUser(request) {
  if ((await getInventory()).authenticate === true) {
    const user = await authenticatedUser(request);
    if (user) return user.username;
    throw new HttpError(401, "Anmeldung erforderlich.");
  }
  const value = request.headers[userHeader];
  const username = Array.isArray(value) ? value[0] : value;
  if (typeof username === "string" && username.trim()) return username.trim();
  const user = await authenticatedUser(request);
  if (user) return user.username;
  if (!authRequired) return "anonymous";
  throw new HttpError(401, `Remote-Zugriff erfordert den Proxy-Header ${userHeader}.`);
}

async function getEnabledConnections() {
  const config = await getRemoteConfig();
  const connections = config.connections.filter((connection) => connection.enabled !== false);
  await database.syncConnections(connections);
  return connections;
}

async function launchConnection(connectionId, request) {
  const username = await getRequestUser(request);
  const connection = (await getEnabledConnections()).find((candidate) => candidate.id === connectionId);
  if (!connection) throw new HttpError(404, "Remote-Verbindung nicht gefunden.");
  const resolvedConnection = resolveConnection(connection);
  const targetStatus = await checkRemoteConnection(resolvedConnection, remoteStatusOptions);
  if (targetStatus.status === "down") throw new HttpError(409, `Remote-Ziel ist nicht erreichbar: ${targetStatus.detail}`);

  const session = await sessions.create(resolvedConnection, username);
  await database.recordLaunch({ connectionId, username, protocol: connection.protocol });
  await database.recordAudit({
    actor: username, action: "remote.launched", targetType: "connection", targetId: connectionId,
    detail: { protocol: connection.protocol, source: "direct" }, remoteAddress: remoteAddress(request)
  });
  metrics.recordRemoteSession();
  return session;
}

async function persistStatuses(targetType, items, mapper = (item) => item) {
  const entries = items.map(mapper).filter((entry) => entry && ["up", "down"].includes(entry.status)).map((entry) => ({
    targetType,
    targetId: String(entry.targetId ?? entry.id),
    name: entry.name ?? entry.id,
    status: entry.status,
    detail: entry.detail ?? entry.error ?? ""
  }));
  metrics.updateStatuses(targetType, entries);
  if (targetType === "monitoring") metrics.updateDockerHosts(items);
  if (targetType === "certificate") metrics.updateCertificates(items);
  try {
    const transitions = await database.recordStatuses(entries);
    metrics.setDatabaseUp(database.enabled);
    const inventory = await getInventory();
    if (inventoryCapabilities(inventory).notifications && transitions.length) {
      const included = scopedTargetIds(inventory, targetType);
      await notificationDispatcher.handle(transitions.filter((event) => included.has(event.targetId)));
    }
  } catch (error) {
    metrics.setDatabaseUp(false);
    console.error(`Statushistorie konnte nicht gespeichert werden: ${error.message}`);
  }
  return items;
}

async function recordStatusSnapshot() {
  const inventory = await getInventory();
  const capabilities = inventoryCapabilities(inventory);
  const checks = [];
  if (capabilities.services) checks.push(getStatuses().then((items) => persistStatuses("service", items)));
  if (capabilities.remote) checks.push(getRemoteStatuses().then((items) => persistStatuses("remote", items)));
  if (capabilities.monitoring) checks.push(getMonitoring().then((items) => persistStatuses("monitoring", items)));
  if (capabilities.certificates) checks.push(getCertificateStatuses().then((items) => persistStatuses("certificate", items)));
  if (capabilities.dns) checks.push(getDnsStatuses().then((items) => persistStatuses("dns", items)));
  await Promise.all(checks);
}

function resolveStaticFile(pathname) {
  if (pathname === "/vendor/xterm/xterm.mjs") return resolve(xtermDir, "lib/xterm.mjs");
  if (pathname === "/vendor/xterm/xterm.css") return resolve(xtermDir, "css/xterm.css");
  if (pathname === "/vendor/xterm-addon-fit/addon-fit.mjs") return resolve(xtermFitDir, "lib/addon-fit.mjs");
  if (pathname.startsWith("/vendor/novnc/")) {
    const filePath = resolve(noVncDir, pathname.slice("/vendor/novnc/".length));
    if (filePath === noVncDir || filePath.startsWith(`${noVncDir}${sep}`)) return filePath;
    return null;
  }
  const requestedPath = pathname === "/" ? "/index.html" : pathname;
  const filePath = resolve(publicDir, `.${requestedPath}`);
  return filePath === publicDir || filePath.startsWith(`${publicDir}${sep}`) ? filePath : null;
}

async function serveStatic(pathname, response, { cacheControl = "public, max-age=300", referrerPolicy = "no-referrer" } = {}) {
  const filePath = resolveStaticFile(pathname);
  if (!filePath) {
    sendJson(response, 403, { error: "Zugriff verweigert" });
    return;
  }

  try {
    const content = await readFile(filePath);
    response.writeHead(200, {
      "Content-Type": mimeTypes[extname(filePath)] ?? "application/octet-stream",
      "Cache-Control": cacheControl,
      "Content-Security-Policy": "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data: https:; connect-src 'self' ws: wss:; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      "Referrer-Policy": referrerPolicy,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY"
    });
    response.end(content);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "EISDIR") {
      sendJson(response, 404, { error: "Nicht gefunden" });
      return;
    }
    throw error;
  }
}

export function buildServer() {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host ?? "localhost"}`);
    response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (instanceUrl?.startsWith("https://")) response.setHeader("Strict-Transport-Security", "max-age=31536000");
    response.once("finish", () => metrics.recordRequest(request.method, metricRoute(url.pathname), response.statusCode));
    try {
      if (request.method === "GET" && url.pathname === "/metrics") {
        if (!metrics.enabled) throw new HttpError(404, "Metriken sind deaktiviert.");
        await requireMetricsAccess(request);
        sendText(response, 200, metrics.render(), "text/plain; version=0.0.4; charset=utf-8");
        return;
      }
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/livez") {
        sendJson(response, 200, { status: "ok" });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/config/validation") {
        if (startupFailure) {
          sendJson(response, 200, { valid: false, error: "Scope is unavailable. See the server logs for details." });
          return;
        }
        try {
          await getValidatedInventory();
          sendJson(response, 200, { valid: true });
        } catch {
          sendJson(response, 200, { valid: false, error: "The inventory is invalid. See the server logs or run npm run config:check." });
        }
        return;
      }
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/notification-icon.png") {
        response.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": notificationIcon.length,
          "Cache-Control": "public, max-age=86400",
          "X-Content-Type-Options": "nosniff"
        });
        response.end(request.method === "HEAD" ? undefined : notificationIcon);
        return;
      }
      if ((request.method === "GET" || request.method === "HEAD")
        && ["/config-error.css", "/config-error.js", "/theme-init.js", "/i18n.mjs", "/favicon.svg"].includes(url.pathname)) {
        await serveStatic(url.pathname, response);
        return;
      }
      if (startupFailure) {
        if (["/healthz", "/readyz"].includes(url.pathname)) {
          sendJson(response, 503, { error: "Scope wird vorbereitet oder ist nicht verfügbar." });
          return;
        }
        if ((request.method === "GET" || request.method === "HEAD")
          && !url.pathname.startsWith("/api/")) {
          await serveStatic("/config-error.html", response);
          return;
        }
        throw new HttpError(503, "Scope wird vorbereitet oder ist nicht verfügbar.");
      }
      let inventory;
      try {
        inventory = await getValidatedInventory();
      } catch (error) {
        if ((request.method === "GET" || request.method === "HEAD")
          && !["/healthz", "/readyz"].includes(url.pathname) && !url.pathname.startsWith("/api/")) {
          await serveStatic("/config-error.html", response);
          return;
        }
        throw new HttpError(503, "Das Scope-Inventory ist ungültig.", { expose: true });
      }
      const passwordAuthEnabled = inventory.authenticate === true;
      async function requirePermission(permission, { legacy = false } = {}) {
        const user = await authenticatedUser(request);
        if (!passwordAuthEnabled && legacy) return user;
        if (!effectivePermissions(inventory, user, remoteAccessRole).includes(permission)) {
          throw new HttpError(403, "Berechtigung für diese Aktion fehlt.");
        }
        return user;
      }

      if ((request.method === "GET" || request.method === "HEAD") && ["/healthz", "/readyz"].includes(url.pathname)) {
        if (shuttingDown) throw new HttpError(503, "Scope wird beendet.", { expose: true });
        await database.health();
        sendJson(response, 200, { status: "ok", database: database.enabled ? "connected" : "disabled" });
        return;
      }
      if (url.pathname.startsWith("/api/") && !requestOriginAllowed(request)) {
        throw new HttpError(403, "Cross-Origin-Anfrage wurde abgelehnt.");
      }
      if (request.method === "GET" && url.pathname === "/api/auth/config") {
        const setupRequired = passwordAuthEnabled && await database.countUsers() === 0;
        sendJson(response, 200, {
          enabled: passwordAuthEnabled,
          setupRequired,
          oidcEnabled: Boolean(oidcFlow && passwordAuthEnabled && database.enabled && !setupRequired),
          guestEnabled: guestViewEnabled(inventory),
          title: inventory.title,
          subtitle: inventory.subtitle ?? ""
        });
        return;
      }
      if (url.pathname === oidcStartPath || url.pathname === oidcCallbackPath) {
        if (!oidcFlow || !passwordAuthEnabled || !database.enabled) throw new HttpError(404, "SSO ist nicht aktiviert.");
        const isStart = url.pathname === oidcStartPath;
        const method = isStart ? "POST" : "GET";
        if (request.method !== method) {
          response.setHeader("Allow", method);
          throw new HttpError(405, "Methode nicht erlaubt.");
        }
        response.setHeader("Referrer-Policy", "no-referrer");
        if (isStart && !requestOriginAllowed(request)) throw new HttpError(403, "Cross-Origin-Anfrage wurde abgelehnt.");
        const existingUser = await authenticatedUser(request);
        if (existingUser || await database.countUsers() === 0) {
          redirect(response, existingUser ? "/" : "/login");
          return;
        }
        let failure = "failed";
        try {
          if (isStart) {
            const result = await oidcFlow.start(request.headers.cookie);
            response.setHeader("Set-Cookie", result.cookie);
            response.writeHead(303, { Location: result.location, "Cache-Control": "no-store" });
            response.end();
            return;
          }
          response.setHeader("Set-Cookie", expiredOidcCookie);
          const identity = await oidcFlow.complete(url.searchParams, request.headers.cookie);
          const user = identity.role ? await database.upsertOidcUser(identity) : null;
          if (user) {
            const session = await userAuthenticator.startSession(user, {
              maxTtlMs: oidcSessionTtlMs, oidcPolicy: `${oidcSettings.policy}:${user.role}`
            });
            await database.recordAudit({
              actor: user.username, action: "auth.oidc_login", targetType: "user", targetId: String(user.id),
              detail: { username: user.username, displayName: user.displayName, role: user.role }, remoteAddress: remoteAddress(request)
            });
            response.setHeader("Set-Cookie", [expiredOidcCookie, userAuthenticator.sessionCookie(session.token, request, session.ttlMs)]);
            await serveStatic("/oidc-complete.html", response, { cacheControl: "no-store" });
            return;
          }
          await database.revokeOidcSessions(identity);
          failure = "denied";
        } catch (error) {
          // Provider errors can contain authorization codes and tokens. Log only the reason code.
          const reason = typeof error.code === "string" && /^[a-z0-9_]{1,60}$/i.test(error.code) ? error.code : "unexpected_error";
          console.warn(`OIDC-${isStart ? "Start" : "Callback"} fehlgeschlagen: ${reason}`);
          if (isStart) failure = "unavailable";
        }
        if (!isStart) {
          await database.recordAudit({
            actor: "oidc", action: "auth.oidc_failed", targetType: "user",
            detail: { reason: failure }, remoteAddress: remoteAddress(request)
          }).catch(() => console.warn("OIDC-Audit konnte nicht gespeichert werden."));
        }
        response.setHeader("Set-Cookie", expiredOidcCookie);
        response.writeHead(303, { Location: `/login?oidc=${failure}`, "Cache-Control": "no-store" });
        response.end();
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/auth/setup") {
        if (!passwordAuthEnabled) throw new HttpError(404, "Anmeldung ist nicht aktiviert.");
        if (await database.countUsers() > 0) throw new HttpError(409, "Scope wurde bereits eingerichtet.");
        const body = await readJson(request);
        const username = String(body.username ?? "");
        if (body.password !== body.passwordConfirmation) throw new HttpError(400, "Die Passwörter stimmen nicht überein.");
        try { validateAccountCredentials(username, body.password); }
        catch (error) { throw new HttpError(400, error.message); }
        const displayName = String(body.displayName ?? "").trim().slice(0, 100) || username;
        const user = await database.createInitialUser({
          username: username.toLowerCase(), displayName, passwordHash: await hashPassword(body.password)
        });
        if (!user) throw new HttpError(409, "Scope wurde bereits eingerichtet.");
        const session = await userAuthenticator.startSession(user);
        await database.recordAudit({ actor: user.username, action: "user.initial_admin_created", targetType: "user", targetId: String(user.id), remoteAddress: remoteAddress(request) });
        response.setHeader("Set-Cookie", userAuthenticator.sessionCookie(session.token, request));
        sendJson(response, 201, { configured: true, user: session.user });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/auth/login") {
        if (!passwordAuthEnabled) throw new HttpError(404, "Anmeldung ist nicht aktiviert.");
        if (await database.countUsers() === 0) throw new HttpError(409, "Scope muss zuerst eingerichtet werden.");
        const body = await readJson(request);
        if (typeof body.username !== "string") throw new HttpError(400, "Benutzername fehlt.");
        if (typeof body.password !== "string") throw new HttpError(400, "Passwort fehlt.");
        const result = await userAuthenticator.authenticate(body.username, body.password, request, body.code);
        if (result.rateLimited) {
          response.setHeader("Retry-After", String(result.retryAfterSeconds));
          throw new HttpError(429, "Zu viele Anmeldeversuche. Bitte später erneut versuchen.");
        }
        if (result.mfaRequired) {
          sendJson(response, 401, { mfaRequired: true, invalidCode: result.invalidCode === true });
          return;
        }
        if (!result.ok) throw new HttpError(401, "Passwort ist nicht korrekt.");
        response.setHeader("Set-Cookie", userAuthenticator.sessionCookie(result.token, request));
        sendJson(response, 200, { authenticated: true, user: result.user });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/auth/logout") {
        const user = await authenticatedUser(request);
        await userAuthenticator.invalidate(request);
        if (user) await database.recordAudit({ actor: user.username, action: "auth.logout", targetType: "user", targetId: String(user.id), remoteAddress: remoteAddress(request) });
        response.setHeader("Set-Cookie", userAuthenticator.expiredCookie(request));
        sendJson(response, 200, { authenticated: false });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/agent/enroll") {
        const body = await readJson(request, 16_384);
        const result = await agents.enroll(body);
        await recordAgentAudit({
          actor: `agent:${result.agent.id}`, action: "agent.enrolled", targetType: "agent",
          targetId: result.agent.id, detail: { name: result.agent.name, key: result.agent.key, capabilities: result.agent.capabilities },
          remoteAddress: remoteAddress(request)
        });
        sendJson(response, 201, result);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/agent/heartbeat") {
        const body = await readJson(request, 16_384);
        sendJson(response, 200, await agents.heartbeat(request.headers.authorization, body));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/agent/results") {
        const body = await readJson(request, 1_048_576);
        sendJson(response, 202, await agents.submitResults(request.headers.authorization, body));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/agent/rotation/stage") {
        const body = await readJson(request, 16_384);
        sendJson(response, 200, await agents.stageRotation(request.headers.authorization, body));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/agent/rotation/confirm") {
        const result = await agents.confirmRotation(request.headers.authorization);
        await recordAgentAudit({
          actor: `agent:${result.agent.id}`, action: "agent.credential_rotated", targetType: "agent",
          targetId: result.agent.id, remoteAddress: remoteAddress(request)
        });
        sendJson(response, 200, result);
        return;
      }
      if (["/guest", "/guest/", "/guest.html", "/api/guest/services"].includes(url.pathname)) {
        if (!guestViewEnabled(inventory)) throw new HttpError(404, "Gastansicht ist nicht aktiviert.");
        if (!["GET", "HEAD"].includes(request.method)) {
          response.setHeader("Allow", "GET, HEAD");
          throw new HttpError(405, "Die Gastansicht ist schreibgeschützt.");
        }
        response.setHeader("X-Robots-Tag", "noindex, nofollow");
        if (url.pathname === "/api/guest/services") {
          const services = guestServiceSnapshot(inventory);
          sendJson(response, 200, { areas: services.length
            ? guestAreas(services, await guestLayout.read())
            : [] });
        } else {
          await serveStatic("/guest.html", response, { cacheControl: "no-store" });
        }
        return;
      }
      if ((request.method === "GET" || request.method === "HEAD") && ["/login", "/login.html"].includes(url.pathname)) {
        if (!passwordAuthEnabled || await authenticatedUser(request)) redirect(response, "/");
        // Keep the Origin on a same-origin form POST, without sending a referrer to the IdP.
        else await serveStatic("/login.html", response, { referrerPolicy: "same-origin" });
        return;
      }
      if ((request.method === "GET" || request.method === "HEAD")
        && (["/login.css", "/login.js", "/theme-init.js", "/i18n.mjs", "/favicon.svg"].includes(url.pathname)
          || (guestViewEnabled(inventory) && ["/guest.css", "/guest.js", "/guest-cards.mjs", "/styles.css",
            "/service-card.mjs", "/card-layout-ui.mjs", "/icons.mjs"].includes(url.pathname)))) {
        await serveStatic(url.pathname, response);
        return;
      }
      if (passwordAuthEnabled && !await authenticatedUser(request)) {
        if (url.pathname.startsWith("/api/")) throw new HttpError(401, "Anmeldung erforderlich.");
        redirect(response, "/login");
        return;
      }

      if (url.pathname === "/api/admin/guest-layout") {
        const user = await requirePermission("admin.manage");
        if (!guestViewEnabled(inventory) || !database.enabled || !inventoryCapabilities(inventory).services) {
          throw new HttpError(404, "Gastansicht ist nicht aktiviert.");
        }
        const services = guestServiceSnapshot(inventory);
        let layout;
        if (request.method === "GET") {
          layout = await database.getGuestLayout();
        } else if (request.method === "PUT") {
          const body = await readJson(request, 512_000);
          try { layout = validateGuestLayout(body, services); }
          catch (error) { throw new HttpError(400, error.message); }
          await database.setGuestLayout(layout);
          guestLayout.publish(layout);
          await database.recordAudit({
            actor: user.username, action: "guest.layout_updated", targetType: "guest-layout", targetId: "default",
            detail: { count: layout.length }, remoteAddress: remoteAddress(request)
          }).catch(() => console.warn("Gastlayout-Audit konnte nicht gespeichert werden."));
        } else {
          response.setHeader("Allow", "GET, PUT");
          throw new HttpError(405, "Methode nicht erlaubt.");
        }
        sendJson(response, 200, {
          cards: applyGuestLayout(services, layout, { includeIds: true }),
          defaultOrder: services.map(({ id }) => id)
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/account") {
        const user = await authenticatedUser(request);
        if (!user) throw new HttpError(404, "Persönliche Konten sind nicht aktiviert.");
        sendJson(response, 200, { user: { username: user.username, displayName: user.displayName, role: user.role,
          authMethod: user.oidcIssuer ? "oidc" : "local", permissions: effectivePermissions(inventory, user, remoteAccessRole) } });
        return;
      }
      if (url.pathname === "/api/account/mfa" || url.pathname === "/api/account/mfa/setup") {
        const user = await authenticatedUser(request);
        if (!user || user.oidcIssuer) throw new HttpError(403, "MFA kann hier nur für lokale Konten verwaltet werden.");
        const account = await database.findUserByUsername(user.username);
        if (!account || account.id !== user.id) throw new HttpError(403, "Lokales Konto nicht verfügbar.");
        const available = localMfa.available && secureRequest(request);
        const setup = url.pathname.endsWith("/setup");
        if (!setup && request.method === "GET") {
          sendJson(response, 200, { available, enabled: Boolean(account.mfaSecret) });
          return;
        }
        if (setup ? request.method !== "POST" : !["PUT", "DELETE"].includes(request.method)) {
          response.setHeader("Allow", setup ? "POST" : "GET, PUT, DELETE");
          throw new HttpError(405, "Methode nicht erlaubt.");
        }
        if (!available) throw new HttpError(403, "Für MFA sind HTTPS und ein MFA-Schlüssel erforderlich.");
        const enabled = Boolean(account.mfaSecret);
        const disabling = request.method === "DELETE";
        if (enabled !== disabling) throw new HttpError(409, "Der MFA-Status hat sich geändert. Lade die Einstellungen neu.");
        const body = await readJson(request, 4096);
        const limit = await mfaLimit(database, account.id);
        if (limit.rateLimited) {
          response.setHeader("Retry-After", String(limit.retryAfterSeconds));
          throw new HttpError(429, "Zu viele Versuche.");
        }
        async function rejectProof() {
          const failure = await mfaFailure(database, account.id);
          if (failure.rateLimited) response.setHeader("Retry-After", String(failure.retryAfterSeconds));
          throw new HttpError(failure.rateLimited ? 429 : 401, "Passwort oder Sicherheitscode ist ungültig.");
        }
        if (typeof body?.password !== "string" || !await verifyPassword(body.password, account.passwordHash)) await rejectProof();
        const session = userAuthenticator.sessionKey(request);
        if (setup) {
          // Use the configured hostname to distinguish environments; never trust a request Host for the issuer.
          const issuer = instanceUrl ? `Scope (${new URL(instanceUrl).hostname.replaceAll(":", "-")})` : "Scope";
          sendJson(response, 200, localMfa.enroll(account, session, issuer));
          return;
        }
        const enrollment = disabling ? null : localMfa.confirm(account, session, body.token, body.code);
        const proof = disabling ? localMfa.verify(account, body.code) : null;
        if (!(enrollment || proof) || !await database.changeUserMfa(account, session, enrollment, proof)) await rejectProof();
        await database.clearLoginAttempt(mfaAttemptKey(account.id));
        await database.recordAudit({
          actor: user.username, action: disabling ? "auth.mfa_disabled" : "auth.mfa_enabled", targetType: "user",
          targetId: String(user.id), remoteAddress: remoteAddress(request)
        }).catch(() => console.warn("MFA-Audit konnte nicht gespeichert werden."));
        response.setHeader("Set-Cookie", userAuthenticator.expiredCookie(request));
        sendJson(response, 200, { enabled: !disabling, ...(enrollment ? { recoveryCodes: enrollment.recoveryCodes } : {}) });
        return;
      }
      if (url.pathname === "/api/account/sessions" || url.pathname.startsWith("/api/account/sessions/")) {
        const user = await authenticatedUser(request);
        if (!user) throw new HttpError(403, "Persönliche Konten sind nicht aktiviert.");
        const current = userAuthenticator.sessionKey(request);
        if (url.pathname === "/api/account/sessions" && request.method === "GET") {
          sendJson(response, 200, { sessions: await database.listOwnSessions(user.id, current) });
          return;
        }
        const target = /^\/api\/account\/sessions\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(url.pathname);
        if (!target || request.method !== "DELETE") throw new HttpError(404, "Sitzung nicht gefunden.");
        if (!await database.revokeOwnOtherSession(user.id, target[1], current)) throw new HttpError(404, "Sitzung nicht gefunden.");
        await database.recordAudit({
          actor: user.username, action: "auth.session_revoked", targetType: "session",
          targetId: target[1], remoteAddress: remoteAddress(request)
        }).catch(() => console.warn("Sitzungs-Audit konnte nicht gespeichert werden."));
        sendJson(response, 200, { revoked: true });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/account/preferences") {
        const user = await authenticatedUser(request);
        if (!user) throw new HttpError(404, "Persönliche Konten sind nicht aktiviert.");
        sendJson(response, 200, { preferences: sanitizePreferences(await database.getUserPreferences(user.id)) });
        return;
      }
      if (request.method === "PUT" && url.pathname === "/api/account/preferences") {
        const user = await authenticatedUser(request);
        if (!user) throw new HttpError(404, "Persönliche Konten sind nicht aktiviert.");
        const body = await readJson(request, 600_000);
        const preferences = sanitizePreferences(body.preferences);
        await database.setUserPreferences(user.id, preferences);
        sendJson(response, 200, { preferences });
        return;
      }
      if (request.method === "PUT" && url.pathname === "/api/account/password") {
        const user = await authenticatedUser(request);
        if (!user) throw new HttpError(404, "Persönliche Konten sind nicht aktiviert.");
        if (user.oidcIssuer) throw new HttpError(403, "SSO-Passwörter werden beim Identitätsanbieter verwaltet.");
        const body = await readJson(request);
        const account = await database.findUserByUsername(user.username);
        if (!account || !await verifyPassword(body.currentPassword, account.passwordHash)) {
          throw new HttpError(401, "Das aktuelle Passwort ist nicht korrekt.");
        }
        try { validateAccountCredentials(user.username, body.newPassword); }
        catch (error) { throw new HttpError(400, error.message); }
        await database.updateUserPassword(user.id, await hashPassword(body.newPassword));
        await database.recordAudit({ actor: user.username, action: "user.password_changed", targetType: "user", targetId: String(user.id), remoteAddress: remoteAddress(request) });
        response.setHeader("Set-Cookie", userAuthenticator.expiredCookie(request));
        sendJson(response, 200, { changed: true, reauthenticationRequired: true });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/admin/users") {
        await requirePermission("admin.manage");
        sendJson(response, 200, { users: await database.listUsers() });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/admin/agents") {
        await requirePermission("agents.view");
        sendJson(response, 200, { agents: await agents.list() });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/admin/agents/enrollments") {
        const user = await requirePermission("agents.manage");
        const body = await readJson(request);
        const enrollment = await agents.createEnrollment({
          name: body.name, expiresInMinutes: body.expiresInMinutes, createdBy: user.username
        });
        await recordAgentAudit({
          actor: user.username, action: "agent.enrollment_created", targetType: "agent", targetId: "pending",
          detail: { name: String(body.name ?? "").trim(), expiresAt: enrollment.expiresAt }, remoteAddress: remoteAddress(request)
        });
        sendJson(response, 201, { enrollment });
        return;
      }
      const agentActionMatch = url.pathname.match(/^\/api\/admin\/agents\/([0-9a-f-]{36})\/(rotate|revoke)$/i);
      if (request.method === "POST" && agentActionMatch) {
        const user = await requirePermission("agents.manage");
        const [, agentId, action] = agentActionMatch;
        if (action === "rotate") {
          const rotated = await agents.rotate(agentId);
          await recordAgentAudit({
            actor: user.username, action: "agent.credential_rotation_requested", targetType: "agent", targetId: agentId,
            remoteAddress: remoteAddress(request)
          });
          sendJson(response, 200, rotated);
        } else {
          await agents.revoke(agentId);
          await recordAgentAudit({
            actor: user.username, action: "agent.revoked", targetType: "agent", targetId: agentId,
            remoteAddress: remoteAddress(request)
          });
          sendJson(response, 200, { revoked: true });
        }
        return;
      }
      const agentDeleteMatch = url.pathname.match(/^\/api\/admin\/agents\/([0-9a-f-]{36})$/i);
      if (request.method === "DELETE" && agentDeleteMatch) {
        const user = await requirePermission("agents.manage");
        const agentId = agentDeleteMatch[1];
        await agents.delete(agentId);
        await recordAgentAudit({
          actor: user.username, action: "agent.deleted", targetType: "agent", targetId: agentId,
          remoteAddress: remoteAddress(request)
        });
        sendJson(response, 200, { deleted: true });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/admin/users") {
        const user = await requirePermission("admin.manage");
        const body = await readJson(request);
        const username = String(body.username ?? "");
        try { validateAccountCredentials(username, body.password); }
        catch (error) { throw new HttpError(400, error.message); }
        if (await database.userExists(username)) throw new HttpError(409, "Der Benutzername ist bereits vergeben.");
        const displayName = String(body.displayName ?? "").trim().slice(0, 100) || username;
        const created = await database.createUser({
          username: username.toLowerCase(),
          displayName,
          passwordHash: await hashPassword(body.password),
          role: ["admin", "operator", "viewer"].includes(body.role) ? body.role : "viewer"
        });
        await database.recordAudit({ actor: user.username, action: "user.created", targetType: "user", targetId: String(created.id), detail: { username: created.username, role: created.role }, remoteAddress: remoteAddress(request) });
        sendJson(response, 201, { user: created });
        return;
      }
      const userActiveMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/active$/);
      if (request.method === "PUT" && userActiveMatch) {
        const user = await requirePermission("admin.manage");
        if (String(user.id) === userActiveMatch[1]) throw new HttpError(409, "Das eigene Konto kann nicht deaktiviert werden.");
        const body = await readJson(request);
        if (typeof body.active !== "boolean") throw new HttpError(400, "active muss true oder false sein.");
        const result = await database.setUserActive(userActiveMatch[1], body.active);
        if (result === "not_found") throw new HttpError(404, "Benutzerkonto nicht gefunden.");
        if (result === "last_local_admin") throw new HttpError(409, "Das letzte aktive lokale Administratorkonto muss als Notfallzugang erhalten bleiben.");
        await database.recordAudit({ actor: user.username, action: body.active ? "user.activated" : "user.deactivated", targetType: "user", targetId: userActiveMatch[1], remoteAddress: remoteAddress(request) });
        sendJson(response, 200, { updated: true });
        return;
      }

      const launchMatch = url.pathname.match(/^\/api\/remote\/connections\/([a-z0-9_-]+)\/launch$/);

      const notificationTestMatch = url.pathname.match(/^\/api\/notifications\/([a-z0-9_-]+)\/test$/);
      if (request.method === "POST" && notificationTestMatch) {
        const user = await requirePermission("notifications.test");
        if (!inventoryCapabilities(inventory).notifications) throw new HttpError(404, "Benachrichtigungen sind nicht aktiviert.");
        const channel = resolveNotificationChannel(inventory.menu.notifications, notificationTestMatch[1]);
        if (!channel) throw new HttpError(404, "Benachrichtigungskanal nicht gefunden.");
        if (!channel.enabled) throw new HttpError(409, "Benachrichtigungskanal ist deaktiviert.");
        if (!channel.ready) {
          const missing = [...channel.missingVariables, ...channel.missingFields].join(", ");
          throw new HttpError(409, `Benachrichtigungskanal ist unvollständig: ${missing}`);
        }
        try {
          await sendTestNotification(channel, { appName: inventory.title || "Scope", instanceUrl });
        } catch (error) {
          throw new HttpError(502, `Testversand fehlgeschlagen: ${error.message}`, { expose: true });
        }
        await database.recordAudit({ actor: user.username, action: "notification.test", targetType: "channel", targetId: channel.id, remoteAddress: remoteAddress(request) });
        sendJson(response, 200, {
          sent: true,
          channel: { id: channel.id, name: channel.name, type: channel.type }
        });
        return;
      }

      const notificationEnabledMatch = url.pathname.match(/^\/api\/notifications\/([a-z0-9_-]+)\/enabled$/);
      if (request.method === "PUT" && notificationEnabledMatch) {
        const user = await requirePermission("notifications.manage");
        if (!inventoryCapabilities(inventory).notifications) throw new HttpError(404, "Benachrichtigungen sind nicht aktiviert.");
        const channel = resolveNotificationChannel(inventory.menu.notifications, notificationEnabledMatch[1]);
        if (!channel) throw new HttpError(404, "Benachrichtigungskanal nicht gefunden.");
        if (!channel.enabled) throw new HttpError(409, "Der Kanal ist im Inventory deaktiviert.");
        const body = await readJson(request);
        if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled muss true oder false sein.");
        const state = await database.setNotificationChannelEnabled(channel.id, body.enabled);
        await database.recordAudit({ actor: user.username, action: body.enabled ? "notification.enabled" : "notification.disabled", targetType: "channel", targetId: channel.id, remoteAddress: remoteAddress(request) });
        sendJson(response, 200, { updated: true, channelId: state.channelId, deliveryEnabled: state.enabled });
        return;
      }

      if (request.method === "POST" && launchMatch) {
        await requirePermission("remote.connect", { legacy: remoteAccessRole !== "admin" });
        sendJson(response, 200, await launchConnection(launchMatch[1], request));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/inventory/refresh") {
        await requirePermission("discovery.review", { legacy: true });
        if (!inventoryCapabilities(inventory).inventory) throw new HttpError(404, "Discovery ist nicht konfiguriert.");
        const discovery = await persistDiscovery(await getDiscovery({ refresh: true }));
        sendJson(response, 200, await discoveryPayload(discovery));
        return;
      }
      const proposalMatch = url.pathname.match(/^\/api\/admin\/discovery-proposals\/(\d+)$/);
      if (request.method === "PUT" && proposalMatch) {
        const user = await requirePermission("discovery.review", { legacy: true });
        const body = await readJson(request);
        if (!["accepted", "rejected"].includes(body.state)) throw new HttpError(400, "Ungültiger Review-Status.");
        const destinations = discoveryDestinations(inventory);
        const groups = discoveryGroups(inventory);
        const proposals = await database.listDiscoveryProposals();
        let newCategory;
        let newGroup;
        if (body.state === "accepted" && body.newGroup) {
          const id = String(body.newGroup.id ?? "").trim().toLowerCase();
          const name = String(body.newGroup.name ?? "").trim();
          if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw new HttpError(400, "Die neue Area-ID ist ungültig.");
          if (!name || name.length > 120) throw new HttpError(400, "Der neue Areaname muss zwischen 1 und 120 Zeichen lang sein.");
          if (groups.some((item) => item.groupId === id)) throw new HttpError(409, "Eine Area mit dieser ID existiert bereits.");
          const acceptedDraft = proposals.find((item) => item.state === "accepted" && item.suggestion.newGroup?.id === id);
          newGroup = { id, name: acceptedDraft?.suggestion.newGroup.name ?? name };
        }
        if (body.state === "accepted" && (body.newCategory || newGroup)) {
          if (!body.newCategory || typeof body.newCategory !== "object") {
            throw new HttpError(400, "Eine neue Area benötigt ein neues Panel.");
          }
          const id = String(body.newCategory.id ?? "").trim().toLowerCase();
          const name = String(body.newCategory.name ?? "").trim();
          const group = newGroup ?? groups.find((item) => item.groupId === body.targetGroup);
          if (!group) throw new HttpError(400, "Die gewählte Service-Gruppe existiert nicht.");
          if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw new HttpError(400, "Die neue Kategorie-ID ist ungültig.");
          if (!name || name.length > 120) throw new HttpError(400, "Der neue Kategoriename muss zwischen 1 und 120 Zeichen lang sein.");
          if (!newGroup && destinations.some((item) => item.groupId === group.groupId && item.categoryId === id)) {
            throw new HttpError(409, "Eine Kategorie mit dieser ID existiert in der gewählten Gruppe bereits.");
          }
          const groupId = group.groupId ?? group.id;
          const acceptedDraft = proposals.find((item) => item.state === "accepted"
            && item.targetGroup === groupId && item.suggestion.newCategory?.id === id);
          newCategory = { id, name: acceptedDraft?.suggestion.newCategory.name ?? name, groupId };
        }
        const selectedDestination = newGroup && newCategory
          ? { groupId: newGroup.id, groupName: newGroup.name, groupIndex: null, isNewGroup: true, categoryId: newCategory.id, categoryName: newCategory.name, categoryIndex: null, isNew: true }
          : newCategory
          ? { ...groups.find((item) => item.groupId === body.targetGroup), categoryId: newCategory.id, categoryName: newCategory.name, categoryIndex: null, isNew: true }
          : destinations.find((item) => item.groupId === body.targetGroup && item.categoryId === body.targetCategory);
        if (body.state === "accepted" && !selectedDestination) {
          throw new HttpError(400, "Die gewählte Zielkategorie existiert nicht.");
        }
        const proposal = proposals.find((item) => item.id === proposalMatch[1]);
        if (!proposal) throw new HttpError(404, "Discovery-Vorschlag nicht gefunden.");
        const suggestion = body.state === "accepted"
          ? reviewedSuggestion(proposal.suggestion, body.suggestion, {
            newCategory, newGroup,
            serverIds: new Set(toServersConfig(inventory).servers.map((server) => server.id))
          })
          : undefined;
        if (suggestion && selectedDestination) {
          const category = selectedDestination.isNew ? null
            : inventory.menu.services.groups[selectedDestination.groupIndex]?.categories[selectedDestination.categoryIndex];
          const configuredConflict = category?.services?.some((service) => service.id === suggestion.id && service.url !== suggestion.url);
          const reviewConflict = proposals.some((item) => item.id !== proposal.id && item.state === "accepted"
            && item.targetGroup === selectedDestination.groupId && item.targetCategory === selectedDestination.categoryId
            && item.suggestion.id === suggestion.id && item.suggestion.url !== suggestion.url);
          if (configuredConflict || reviewConflict) {
            throw new HttpError(409, "Die Service-ID wird in der gewählten Zielkategorie bereits verwendet.");
          }
        }
        const id = await database.updateDiscoveryProposal(proposalMatch[1], {
          state: body.state,
          targetGroup: body.state === "accepted" ? selectedDestination.groupId : "",
          targetCategory: body.state === "accepted" ? selectedDestination.categoryId : "",
          suggestion,
          reviewedBy: user?.username ?? "anonymous"
        });
        if (!id) throw new HttpError(404, "Discovery-Vorschlag nicht gefunden.");
        await database.recordAudit({
          actor: user?.username ?? "anonymous", action: `discovery.proposal.${body.state}`,
          targetType: "discovery-proposal", targetId: id, remoteAddress: remoteAddress(request)
        });
        sendJson(response, 200, { updated: true, id });
        return;
      }
      const closeMatch = url.pathname.match(/^\/api\/remote\/sessions\/([A-Za-z0-9_-]+)$/);
      if (request.method === "DELETE" && closeMatch) {
        const username = await getRequestUser(request);
        if (!sessions.close(closeMatch[1], username)) throw new HttpError(404, "Remote-Session nicht gefunden.");
        await database.recordAudit({ actor: username, action: "remote.closed", targetType: "session", targetId: closeMatch[1], remoteAddress: remoteAddress(request) });
        sendJson(response, 200, { closed: true });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/admin/maintenance") {
        const user = await requirePermission("maintenance.manage");
        const body = await readJson(request);
        if (!['service', 'remote', 'monitoring', 'certificate', 'dns'].includes(body.targetType)) throw new HttpError(400, "Ungültiger Zieltyp.");
        if (typeof body.targetId !== "string" || !body.targetId.trim()) throw new HttpError(400, "targetId fehlt.");
        if (!inventoryTargetIds(inventory, body.targetType).has(body.targetId.trim())) throw new HttpError(400, "targetId verweist auf kein bekanntes Ziel.");
        const durationMinutes = Number.parseInt(body.durationMinutes, 10);
        if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 10080) throw new HttpError(400, "durationMinutes muss zwischen 1 und 10080 liegen.");
        const id = await database.createMaintenanceWindow({
          targetType: body.targetType, targetId: body.targetId.trim(), reason: String(body.reason ?? "").slice(0, 300),
          endsAt: new Date(Date.now() + durationMinutes * 60000), createdBy: user.username
        });
        await database.recordAudit({ actor: user.username, action: "maintenance.created", targetType: body.targetType, targetId: body.targetId, detail: { id, durationMinutes }, remoteAddress: remoteAddress(request) });
        sendJson(response, 201, { id });
        return;
      }
      const maintenanceMatch = url.pathname.match(/^\/api\/admin\/maintenance\/(\d+)$/);
      if (request.method === "DELETE" && maintenanceMatch) {
        const user = await requirePermission("maintenance.manage");
        if (!await database.deleteMaintenanceWindow(maintenanceMatch[1])) throw new HttpError(404, "Wartungsfenster nicht gefunden.");
        await database.recordAudit({ actor: user.username, action: "maintenance.deleted", targetType: "maintenance", targetId: maintenanceMatch[1], remoteAddress: remoteAddress(request) });
        sendJson(response, 200, { deleted: true });
        return;
      }
      const diagnosticMatch = url.pathname.match(/^\/api\/remote\/sessions\/([A-Za-z0-9_-]+)\/diagnostics$/);
      if (request.method === "GET" && diagnosticMatch) {
        const username = await getRequestUser(request);
        const diagnostic = sessions.diagnostics(diagnosticMatch[1], username);
        if (!diagnostic) throw new HttpError(404, "Remote-Session nicht gefunden.");
        response.setHeader("Content-Disposition", `attachment; filename=scope-session-${diagnosticMatch[1].slice(0, 12)}.json`);
        sendJson(response, 200, diagnostic);
        return;
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.setHeader("Allow", "GET, HEAD, POST, PUT, DELETE");
        sendJson(response, 405, { error: "Methode nicht erlaubt" });
        return;
      }
      if (url.pathname === "/api/config") {
        sendJson(response, 200, await getConfig());
        return;
      }
      if (url.pathname === "/api/meta") {
        const capabilities = inventoryCapabilities(inventory);
        sendJson(response, 200, {
          name: inventory.title,
          title: inventory.title,
          subtitle: inventory.subtitle ?? "",
          menu: Object.fromEntries(
            Object.entries(inventory.menu).map(([name, section]) => [name, {
              subtitle: section.subtitle ?? "",
              navigationLabel: section["navigation-label"] ?? "Groups",
              groups: (section.groups ?? []).map((group) => ({
                id: group.id,
                name: group.name,
                categories: group.categories.map((category, categoryIndex) => ({
                  id: categoryIdentifier(category, categoryIndex),
                  name: category.name,
                  collapsed: category.collapsed === true,
                  layout: category.layout ?? {}
                }))
              }))
            }])
          ),
          version: packageInfo.version,
          iconBaseUrl,
          authenticationRequired: passwordAuthEnabled,
          guestLayoutAvailable: guestViewEnabled(inventory) && database.enabled && capabilities.services,
          capabilities
        });
        return;
      }
      if (url.pathname === "/api/status") {
        const items = await getStatuses();
        await persistStatuses("service", items);
        sendJson(response, 200, { checkedAt: new Date().toISOString(), items });
        return;
      }
      if (url.pathname === "/api/inventory") {
        await requirePermission("discovery.review", { legacy: true });
        if (!inventoryCapabilities(inventory).inventory) throw new HttpError(404, "Discovery ist nicht konfiguriert.");
        const discovery = await persistDiscovery(await getDiscovery());
        sendJson(response, 200, await discoveryPayload(discovery));
        return;
      }
      if (url.pathname === "/api/inventory/suggestions") {
        await requirePermission("discovery.review", { legacy: true });
        if (!inventoryCapabilities(inventory).inventory) throw new HttpError(404, "Discovery ist nicht konfiguriert.");
        const discovery = await getDiscovery();
        response.setHeader("Content-Disposition", "attachment; filename=scope-inventory-suggestions.yaml");
        sendText(response, 200, stringifyYaml({
          categories: [{ id: "discovered-routes", name: "Discovered routes", services: discovery.drift.suggestions.map(exportableSuggestion) }]
        }), "application/yaml; charset=utf-8");
        return;
      }
      if (url.pathname === "/api/admin/discovery-proposal-count") {
        await requirePermission("discovery.review", { legacy: true });
        if (!inventoryCapabilities(inventory).inventory) throw new HttpError(404, "Discovery ist nicht konfiguriert.");
        const proposals = await database.listDiscoveryProposals();
        sendJson(response, 200, { pending: proposals.filter((proposal) => proposal.state === "pending").length });
        return;
      }
      if (url.pathname === "/api/admin/discovery-proposals") {
        await requirePermission("discovery.review", { legacy: true });
        if (!inventoryCapabilities(inventory).inventory) throw new HttpError(404, "Discovery ist nicht konfiguriert.");
        const discovery = await persistDiscovery(await getDiscovery());
        const proposals = await database.listDiscoveryProposals();
        const destinations = discoveryDestinations(inventory);
        const groups = discoveryGroups(inventory);
        for (const proposal of proposals.filter((item) => item.state === "accepted")) {
          const newGroup = proposal.suggestion.newGroup;
          const newCategory = proposal.suggestion.newCategory;
          if (newGroup && !groups.some((item) => item.groupId === newGroup.id)) {
            groups.push({ groupId: newGroup.id, groupName: newGroup.name, groupIndex: null, isDraft: true });
          }
          if (newCategory && !destinations.some((item) => item.groupId === proposal.targetGroup && item.categoryId === newCategory.id)) {
            const group = groups.find((item) => item.groupId === proposal.targetGroup);
            destinations.push({
              groupId: proposal.targetGroup,
              groupName: group?.groupName ?? newGroup?.name ?? proposal.targetGroup,
              groupIndex: group?.groupIndex ?? null,
              categoryId: newCategory.id,
              categoryName: newCategory.name,
              categoryIndex: null,
              isDraft: true,
              ...(newGroup ? { newGroup } : {}),
              newCategory
            });
          }
        }
        sendJson(response, 200, {
          proposals,
          destinations,
          groups,
          checkedAt: discovery.checkedAt,
          providers: discovery.snapshots.map((snapshot) => ({
            id: snapshot.provider.id,
            name: snapshot.provider.name ?? snapshot.provider.id,
            type: snapshot.provider.type,
            driver: snapshot.provider.driver,
            status: snapshot.status,
            checkedAt: snapshot.checkedAt,
            error: snapshot.error ?? "",
            routes: snapshot.routes.length,
            targets: snapshot.targets.length,
            dependsOn: snapshot.provider.dependsOn ?? []
          })),
          servers: toServersConfig(inventory).servers.map((server) => ({ id: server.id, name: server.name }))
        });
        return;
      }
      if (url.pathname === "/api/admin/discovery-export") {
        await requirePermission(url.searchParams.get("format") === "review" ? "discovery.review" : "discovery.export", { legacy: true });
        if (!inventoryCapabilities(inventory).inventory) throw new HttpError(404, "Discovery ist nicht konfiguriert.");
        const format = url.searchParams.get("format") === "review" ? "review" : "full";
        const filename = format === "review" ? "scope-discovery-review.yaml" : "scope-inventory-merged.yaml";
        response.setHeader("Content-Disposition", `attachment; filename=${filename}`);
        const exported = await discoveryExport(inventory, format);
        sendText(response, 200, format === "review" ? stringifyYaml(exported) : exported, "application/yaml; charset=utf-8");
        return;
      }
      if (url.pathname === "/api/diagnostics/service") {
        const user = await requirePermission("diagnostics.run", { legacy: true });
        const id = url.searchParams.get("id");
        const services = (await getConfig()).groups.flatMap((group) => group.panels.flatMap((panel) =>
          panel.items.map((service) => ({ ...service, targetId: `${group.id}:${service.id ?? service.url}` }))
        ));
        const service = services.find((candidate) => candidate.targetId === id);
        if (!service) throw new HttpError(404, "Service nicht gefunden.");
        let diagnosticUrl = service.url;
        if (service.health?.path) {
          const parsed = new URL(diagnosticUrl);
          parsed.pathname = service.health.path;
          diagnosticUrl = parsed.toString();
        }
        const result = await diagnoseUrl(diagnosticUrl, {
          timeoutMs: service.health?.["timeout-ms"] ?? Number.parseInt(process.env.STATUS_CHECK_TIMEOUT_MS ?? "4000", 10),
          checkOptions: {
            method: service.health?.method,
            expectedStatuses: service.health?.["expected-status"],
            followRedirects: service.health?.["follow-redirects"] === true,
            rejectUnauthorized: service.certificates?.["reject-unauthorized"] !== false
          }
        });
        await database.recordAudit({ actor: user?.username ?? "anonymous", action: "diagnostics.executed", targetType: "service",
          targetId: id, detail: { source: "direct" }, remoteAddress: remoteAddress(request) });
        sendJson(response, 200, result);
        return;
      }
      if (url.pathname === "/api/diagnostics/server") {
        const user = await requirePermission("diagnostics.run", { legacy: true });
        const server = (await getServersConfig()).servers.find((candidate) => candidate.id === url.searchParams.get("id"));
        if (!server) throw new HttpError(404, "Server nicht gefunden.");
        const result = await diagnoseServer(server, {
          timeoutMs: Number.parseInt(process.env.REMOTE_STATUS_CHECK_TIMEOUT_MS ?? "4000", 10)
        });
        await database.recordAudit({ actor: user?.username ?? "anonymous", action: "diagnostics.executed", targetType: "server",
          targetId: server.id, detail: { source: "direct" }, remoteAddress: remoteAddress(request) });
        sendJson(response, 200, result);
        return;
      }
      if (url.pathname === "/api/remote/connections") {
        const connections = await getEnabledConnections();
        sendJson(response, 200, {
          authRequired,
          connections: connections.map(toPublicConnection)
        });
        return;
      }
      if (url.pathname === "/api/remote/status") {
        const items = await getRemoteStatuses();
        await persistStatuses("remote", items);
        sendJson(response, 200, { checkedAt: new Date().toISOString(), items });
        return;
      }
      if (url.pathname === "/api/monitoring") {
        await getRequestUser(request);
        const items = await getMonitoring();
        await persistStatuses("monitoring", items);
        sendJson(response, 200, { checkedAt: new Date().toISOString(), hosts: items });
        return;
      }
      if (url.pathname === "/api/certificates") {
        await getRequestUser(request);
        const items = await getCertificateStatuses();
        await persistStatuses("certificate", items);
        sendJson(response, 200, { checkedAt: new Date().toISOString(), items });
        return;
      }
      if (url.pathname === "/api/dns") {
        await getRequestUser(request);
        const items = await getDnsStatuses();
        await persistStatuses("dns", items);
        sendJson(response, 200, { checkedAt: new Date().toISOString(), items });
        return;
      }
      if (url.pathname === "/api/history") {
        sendJson(response, 200, await database.statusHistory({ limit: url.searchParams.get("limit") ?? 20 }));
        return;
      }
      if (url.pathname === "/api/notifications") {
        await getRequestUser(request);
        const channels = inventoryCapabilities(inventory).notifications
          ? publicNotificationChannels(inventory.menu.notifications)
          : [];
        const states = await database.getNotificationChannelStates(channels.map((channel) => channel.id));
        sendJson(response, 200, {
          channels: channels.map((channel) => ({
            ...channel,
            deliveryEnabled: channel.enabled && states[channel.id] !== false
          }))
        });
        return;
      }
      if (url.pathname === "/api/admin/notification-history") {
        await requirePermission("notifications.manage");
        sendJson(response, 200, { deliveries: await database.notificationHistory({ limit: url.searchParams.get("limit") ?? 50 }) });
        return;
      }
      if (url.pathname === "/api/admin/maintenance") {
        await requirePermission("maintenance.manage");
        sendJson(response, 200, { windows: await database.listMaintenanceWindows({ activeOnly: url.searchParams.get("active") === "true" }) });
        return;
      }
      if (["/api/admin/audit", "/api/admin/login-history"].includes(url.pathname)) {
        await requirePermission("audit.read");
        const signins = url.pathname.endsWith("/login-history") || url.searchParams.get("view") === "signins";
        const limit = url.searchParams.get("limit");
        const events = signins
          ? await database.loginHistory({ filter: url.searchParams.get("filter"), limit: limit ?? 50 })
          : await database.auditHistory({ limit: limit ?? 100 });
        sendJson(response, 200, { events });
        return;
      }
      await serveStatic(url.pathname, response);
    } catch (error) {
      const statusCode = error.statusCode ?? 500;
      if (statusCode >= 500) {
        if (error.expose) console.warn(error.message);
        else console.error(error);
      }
      sendJson(response, statusCode, { error: statusCode >= 500 && !error.expose ? "Scope konnte die Anfrage nicht verarbeiten." : error.message });
    }
  });
  server.on("upgrade", async (request, socket, head) => {
    if (startupFailure || shuttingDown) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    try {
      const inventory = await getValidatedInventory();
      const passwordAuthEnabled = inventory.authenticate === true;
      if (passwordAuthEnabled) {
        const user = await authenticatedUser(request);
        if (!user || !effectivePermissions(inventory, user, remoteAccessRole).includes("remote.connect")) {
          socket.end(`HTTP/1.1 ${user ? "403 Forbidden" : "401 Unauthorized"}\r\nConnection: close\r\n\r\n`);
          return;
        }
      } else if (remoteAccessRole === "admin") {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      sessions.handleUpgrade(request, socket, head, await getRequestUser(request));
    } catch {
      socket.destroy();
    }
  });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startupFailure = "Scope wird vorbereitet.";
  const server = buildServer();
  server.listen(port, host, () => {
    console.log(`Scope läuft auf http://${host}:${port}`);
    console.log(`Inventory: ${inventoryConfigFile}`);
  });

  const maxBackoffMs = Math.max(historyIntervalMs, Number.parseInt(process.env.STATUS_HISTORY_MAX_BACKOFF_MS ?? "900000", 10) || 900000);
  let historyFailures = 0;
  let historyTimer;
  let lastPruneAt = 0;
  const scheduleHistory = (delay = 0) => {
    historyTimer = setTimeout(async () => {
      try {
        await recordStatusSnapshot();
        historyFailures = 0;
        if (Date.now() - lastPruneAt > 86_400_000) {
          await database.pruneHistory();
          lastPruneAt = Date.now();
        }
      } catch (error) {
        historyFailures += 1;
        console.error(`Statushistorie konnte nicht aktualisiert werden: ${error.message}`);
      }
      const backoff = Math.min(maxBackoffMs, historyIntervalMs * (2 ** Math.min(historyFailures, 6)));
      const jitter = Math.floor(Math.random() * (historyJitterMs + 1));
      scheduleHistory(backoff + jitter);
    }, delay);
    historyTimer.unref();
  };
  let startupTimer;
  let startupRetryMs = 1000;
  let startupRetried = false;
  const initialize = async () => {
    try {
      await database.initialize();
      await database.health();
      const inventory = await getValidatedInventory().catch((error) => {
        console.error(`Scope startet mit ungültiger Konfiguration: ${error.message}`);
      });
      if (inventory) {
        userAuthenticator.assertAvailable(inventory.authenticate === true);
        await getEnabledConnections();
      }
    } catch (error) {
      if (shuttingDown) return;
      metrics.setDatabaseUp(false);
      startupFailure = `Scope konnte nicht vorbereitet werden: ${error.message}`;
      if (!database.enabled) throw error;
      console.error(`${startupFailure}; nächster Versuch in ${startupRetryMs / 1000} s.`);
      startupRetried = true;
      startupTimer = setTimeout(() => { void initialize(); }, startupRetryMs);
      startupRetryMs = Math.min(startupRetryMs * 2, 30_000);
      return;
    }
    if (shuttingDown) return;
    metrics.setDatabaseUp(database.enabled);
    if (startupRetried) console.info("PostgreSQL ist wieder erreichbar; Scope ist betriebsbereit.");
    startupFailure = undefined;
    notificationDispatcher.start();
    scheduleHistory();
  };

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(startupTimer);
    clearTimeout(historyTimer);
    notificationDispatcher.close();
    sessions.closeAll();
    const forceExit = setTimeout(() => {
      console.error("Scope konnte nicht innerhalb des Shutdown-Zeitfensters beendet werden.");
      process.exit(1);
    }, 15000);
    forceExit.unref();
    await new Promise((resolveClose) => server.close(resolveClose));
    await database.close();
    clearTimeout(forceExit);
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  await initialize();
}
