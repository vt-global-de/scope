import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export const AGENT_PROTOCOL_VERSION = 1;
export const AGENT_CAPABILITIES = Object.freeze(["http", "tcp", "dns", "tls", "docker"]);

function normalizeAgentKey(value) {
  const key = String(value ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(key)) throw new AgentError(400, "Agent key is invalid.");
  return key;
}

function publicAgentTask(task) {
  const { agentKey, targetId, owner, ...result } = task;
  return result;
}

function safeAssignmentTarget(task) {
  if (task.type === "http") {
    try {
      const target = new URL(task.url);
      target.username = "";
      target.password = "";
      target.search = "";
      target.hash = "";
      return target.toString();
    } catch { return "HTTP target"; }
  }
  if (["tcp", "tls"].includes(task.type)) return `${task.hostname}:${task.port}`;
  if (task.type === "dns") return `${task.hostname} · ${task.recordType ?? "A"}`;
  if (task.type === "docker") {
    const connection = task.host?.connection ?? {};
    if (!connection.type) return "Docker Engine API";
    if (connection.type === "socket") return "Docker socket";
    return `${connection.hostname}:${connection.port ?? (connection.type === "tls" ? 2376 : 2375)}`;
  }
  return task.targetId ?? task.id;
}

function publicAgentAssignment(task, storedResult, supported) {
  const result = storedResult?.result ?? {};
  return {
    id: task.id,
    type: task.type,
    name: task.name ?? task.host?.name ?? task.targetId ?? task.id,
    target: safeAssignmentTarget(task),
    intervalMs: task.intervalMs,
    timeoutMs: task.timeoutMs,
    supported,
    status: supported ? result.status ?? "pending" : "unsupported",
    detail: supported ? String(result.detail ?? "").slice(0, 500) : "",
    observedAt: storedResult?.observedAt ?? null,
    ...(Number.isFinite(result.responseTimeMs) ? { responseTimeMs: result.responseTimeMs } : {})
  };
}

export class AgentError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function hashAgentToken(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function token(prefix, bytes = 32) {
  return `${prefix}_${randomBytes(bytes).toString("base64url")}`;
}

function parseCredential(value) {
  const match = /^([0-9a-f-]{36})\.(scope_agent_[A-Za-z0-9_-]+)$/i.exec(String(value ?? ""));
  return match ? { agentId: match[1], secret: match[2] } : null;
}

export function createAgentCredential(agentId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(agentId))) throw new AgentError(400, "Agent ID is invalid.");
  return `${agentId}.${token("scope_agent")}`;
}

function enrollmentSecret(value, { required = false } = {}) {
  const secret = String(value ?? "");
  if (!secret && !required) return "";
  if (Buffer.byteLength(secret) < 32) throw new Error("SCOPE_AGENT_ENROLLMENT_SECRET must contain at least 32 bytes.");
  return secret;
}

function enrollmentSignature(secret, payload) {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function createProvisionedEnrollmentToken({ secret, name, expiresInMinutes = 1440, now = new Date() }) {
  const signingSecret = enrollmentSecret(secret, { required: true });
  const safeMinutes = Math.min(43_200, Math.max(1, Number.parseInt(expiresInMinutes, 10) || 1440));
  const payload = Buffer.from(JSON.stringify({
    version: 1,
    id: randomUUID(),
    name: agentName(name),
    expiresAt: new Date(now.getTime() + safeMinutes * 60_000).toISOString()
  })).toString("base64url");
  return `scope_enroll_v1.${payload}.${enrollmentSignature(signingSecret, payload)}`;
}

function verifyProvisionedEnrollmentToken(value, secret, now) {
  if (!String(value).startsWith("scope_enroll_v1.")) return null;
  if (!secret) throw new AgentError(409, "Provisioned agent enrollment is not configured on this Scope instance.");
  const signingSecret = secret;
  const parts = String(value).split(".");
  if (parts.length !== 3) throw new AgentError(401, "Enrollment token is invalid.");
  const expected = Buffer.from(enrollmentSignature(signingSecret, parts[1]));
  const received = Buffer.from(parts[2]);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
    throw new AgentError(401, "Enrollment token is invalid.");
  }
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); }
  catch { throw new AgentError(401, "Enrollment token is invalid."); }
  const expiresAt = new Date(payload.expiresAt);
  if (payload.version !== 1 || !payload.id || Number.isNaN(expiresAt.getTime()) || expiresAt <= now) {
    throw new AgentError(401, "Enrollment token is invalid or expired.");
  }
  return { name: agentName(payload.name), expiresAt };
}

function agentName(value) {
  const name = String(value ?? "").trim();
  if (!name || name.length > 120 || /[\r\n\t]/.test(name)) throw new AgentError(400, "Agent name must contain 1–120 printable characters.");
  return name;
}

function protocolVersion(value) {
  const version = Number(value);
  if (!Number.isInteger(version) || version !== AGENT_PROTOCOL_VERSION) {
    throw new AgentError(409, `Unsupported agent protocol. Scope requires version ${AGENT_PROTOCOL_VERSION}.`);
  }
  return version;
}

function capabilities(values) {
  if (!Array.isArray(values)) throw new AgentError(400, "Agent capabilities must be an array.");
  const normalized = [...new Set(values.map((value) => String(value).trim()).filter(Boolean))];
  if (normalized.some((value) => !AGENT_CAPABILITIES.includes(value))) throw new AgentError(400, "Agent advertised an unsupported capability.");
  return normalized;
}

function metadata(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new AgentError(400, "Agent metadata must be an object.");
  const result = {};
  for (const key of ["hostname", "platform", "architecture", "version"]) {
    if (value[key] !== undefined) result[key] = String(value[key]).trim().slice(0, 160);
  }
  return result;
}

function publicAgent(agent) {
  if (!agent) return null;
  return Object.fromEntries([
    "id", "name", "key", "active", "protocolVersion", "capabilities", "metadata",
    "enrolledAt", "credentialRotatedAt", "rotationRequestedAt", "rotationStagedAt",
    "lastSeenAt", "revokedAt", "status", "assignedTasks", "taskTypes", "missingCapabilities", "lastResultAt", "assignments"
  ].filter((key) => agent[key] !== undefined).map((key) => [key, agent[key]]));
}

export function createAgentService({
  database,
  now = () => new Date(),
  offlineAfterMs = 90_000,
  getTasks = async () => [],
  provisioningSecret = process.env.SCOPE_AGENT_ENROLLMENT_SECRET
}) {
  if (!database) throw new TypeError("database is required");
  const signedEnrollmentSecret = enrollmentSecret(provisioningSecret);

  return {
    async createEnrollment({ name, expiresInMinutes = 15, createdBy = "system" }) {
      if (!database.enabled) throw new AgentError(409, "Scope Agent enrollment requires PostgreSQL.");
      const safeMinutes = Math.min(1440, Math.max(1, Number.parseInt(expiresInMinutes, 10) || 15));
      const enrollmentToken = token("scope_enroll");
      const expiresAt = new Date(now().getTime() + safeMinutes * 60_000);
      await database.createAgentEnrollment({
        tokenHash: hashAgentToken(enrollmentToken), name: agentName(name), expiresAt, createdBy
      });
      return { token: enrollmentToken, expiresAt: expiresAt.toISOString() };
    },

    async enroll({ token: enrollmentToken, key, protocolVersion: requestedVersion, capabilities: requestedCapabilities = [], metadata: agentMetadata = {} }) {
      if (!database.enabled) throw new AgentError(409, "Scope Agent enrollment requires PostgreSQL.");
      if (typeof enrollmentToken !== "string" || !enrollmentToken.startsWith("scope_enroll_")) {
        throw new AgentError(401, "Enrollment token is invalid.");
      }
      const version = protocolVersion(requestedVersion);
      const advertisedCapabilities = capabilities(requestedCapabilities);
      const normalizedMetadata = metadata(agentMetadata);
      const normalizedKey = normalizeAgentKey(key);
      const enrollmentTime = now();
      const provisionedEnrollment = verifyProvisionedEnrollmentToken(
        enrollmentToken, signedEnrollmentSecret, enrollmentTime
      );
      const id = randomUUID();
      const secret = token("scope_agent");
      let agent;
      try {
        agent = await database.consumeAgentEnrollment({
          tokenHash: hashAgentToken(enrollmentToken), agentId: id, agentKey: normalizedKey, credentialHash: hashAgentToken(secret),
          protocolVersion: version, capabilities: advertisedCapabilities, metadata: normalizedMetadata,
          now: enrollmentTime, provisionedEnrollment
        });
      } catch (error) {
        if (error?.code === "23505") throw new AgentError(409, "Agent key is already assigned to another agent.");
        throw error;
      }
      if (!agent) throw new AgentError(401, "Enrollment token is invalid, expired, or already used.");
      return { agent: publicAgent(agent), credential: `${id}.${secret}`, protocolVersion: AGENT_PROTOCOL_VERSION };
    },

    async authenticate(authorization) {
      const parsed = parseCredential(String(authorization ?? "").replace(/^Bearer\s+/i, ""));
      if (!parsed) throw new AgentError(401, "Agent credential is missing or invalid.");
      const agent = await database.findAgentByCredential(parsed.agentId, hashAgentToken(parsed.secret));
      if (!agent) throw new AgentError(401, "Agent credential is invalid or revoked.");
      return agent;
    },

    async heartbeat(authorization, payload = {}) {
      const agent = await this.authenticate(authorization);
      const normalizedKey = normalizeAgentKey(payload.key ?? agent.key);
      const normalizedName = payload.name === undefined ? agent.name : agentName(payload.name);
      const version = protocolVersion(payload.protocolVersion);
      const advertisedCapabilities = capabilities(payload.capabilities ?? []);
      const updated = await database.recordAgentHeartbeat({
        agentId: agent.id, agentKey: normalizedKey, name: normalizedName,
        protocolVersion: version, capabilities: advertisedCapabilities,
        metadata: metadata(payload.metadata), observedAt: now()
      });
      if (!updated) throw new AgentError(409, "Agent key is already assigned to another agent.");
      const tasks = (await getTasks(normalizedKey)).filter((task) => advertisedCapabilities.includes(task.type));
      return {
        agent: publicAgent(updated), protocolVersion: AGENT_PROTOCOL_VERSION,
        serverTime: now().toISOString(), rotationRequested: Boolean(updated.rotationRequestedAt),
        tasks: tasks.map(publicAgentTask)
      };
    },

    async submitResults(authorization, payload = {}) {
      const agent = await this.authenticate(authorization);
      if (!agent.key) throw new AgentError(409, "Agent has no stable key.");
      if (!Array.isArray(payload.results) || payload.results.length > 500) {
        throw new AgentError(400, "Agent results must be an array with at most 500 entries.");
      }
      const tasks = await getTasks(agent.key);
      const known = new Map(tasks.map((task) => [task.id, task]));
      const receivedAt = now();
      const results = payload.results.map((result) => {
        const task = known.get(String(result?.id ?? ""));
        if (!task || task.type !== result?.type) throw new AgentError(400, "Agent submitted a result for an unknown task.");
        if (!["up", "down"].includes(result.status)) throw new AgentError(400, "Agent result status must be up or down.");
        const observedAt = new Date(result.checkedAt ?? receivedAt);
        if (Number.isNaN(observedAt.getTime()) || Math.abs(receivedAt.getTime() - observedAt.getTime()) > 86_400_000) {
          throw new AgentError(400, "Agent result timestamp is invalid.");
        }
        const payloadResult = {
          status: result.status,
          detail: String(result.detail ?? "").replace(/[\r\n\t]+/g, " ").slice(0, 500)
        };
        if (Number.isFinite(result.responseTimeMs)) payloadResult.responseTimeMs = Math.max(0, Math.round(result.responseTimeMs));
        if (Number.isInteger(result.httpStatus) && result.httpStatus >= 100 && result.httpStatus <= 599) {
          payloadResult.httpStatus = result.httpStatus;
        }
        if (Array.isArray(result.answers)) {
          payloadResult.answers = result.answers.slice(0, 100).map((value) => String(value).slice(0, 500));
        }
        if (typeof result.validTo === "string" && !Number.isNaN(new Date(result.validTo).getTime())) {
          payloadResult.validTo = new Date(result.validTo).toISOString();
        }
        if (Number.isFinite(result.daysRemaining)) payloadResult.daysRemaining = Math.round(result.daysRemaining);
        if (result.issuer !== undefined) payloadResult.issuer = String(result.issuer).slice(0, 240);
        if (result.subject !== undefined) payloadResult.subject = String(result.subject).slice(0, 240);
        if (typeof result.expiring === "boolean") payloadResult.expiring = result.expiring;
        if (task.type === "docker" && result.metrics && typeof result.metrics === "object" && !Array.isArray(result.metrics)) {
          const metricNames = [
            "cpuPercent", "cpuCores", "memoryTotal", "memoryUsed", "diskUsed",
            "containersTotal", "containersRunning", "containersStopped", "volumes", "networks", "images"
          ];
          payloadResult.metrics = Object.fromEntries(metricNames.flatMap((name) => {
            const value = result.metrics[name];
            if (name === "diskUsed" && value === null) return [[name, null]];
            return Number.isFinite(value) && value >= 0 ? [[name, value]] : [];
          }));
        }
        return { id: task.id, type: task.type, observedAt, payload: payloadResult };
      });
      await database.recordAgentCheckResults(agent.id, results);
      return { accepted: results.length, serverTime: receivedAt.toISOString() };
    },

    async rotate(agentId) {
      const updated = await database.requestAgentCredentialRotation(agentId);
      if (!updated) throw new AgentError(404, "Agent not found.");
      return { agent: publicAgent(updated) };
    },

    async stageRotation(authorization, payload = {}) {
      const agent = await this.authenticate(authorization);
      const parsed = parseCredential(payload.credential);
      if (!parsed || parsed.agentId !== agent.id) throw new AgentError(400, "Replacement credential is invalid.");
      const updated = await database.stageAgentCredentialRotation(agent.id, hashAgentToken(parsed.secret));
      if (!updated) throw new AgentError(409, "Credential rotation is not pending.");
      return { staged: true };
    },

    async confirmRotation(authorization) {
      const parsed = parseCredential(String(authorization ?? "").replace(/^Bearer\s+/i, ""));
      if (!parsed) throw new AgentError(401, "Agent credential is missing or invalid.");
      const updated = await database.confirmAgentCredentialRotation(parsed.agentId, hashAgentToken(parsed.secret));
      if (!updated) throw new AgentError(401, "Pending agent credential is invalid or revoked.");
      return { agent: publicAgent(updated), confirmed: true };
    },

    async revoke(agentId) {
      if (!await database.revokeAgent(agentId)) throw new AgentError(404, "Agent not found.");
    },

    async delete(agentId) {
      if (!await database.deleteAgent(agentId)) throw new AgentError(409, "Only revoked agents can be deleted.");
    },

    async list() {
      const identities = await database.listAgents();
      const results = await database.listAgentCheckResults();
      return Promise.all(identities.map(async (agent) => {
        const tasks = agent.key ? await getTasks(agent.key) : [];
        const taskTypes = tasks.reduce((summary, task) => {
          summary[task.type] = (summary[task.type] ?? 0) + 1;
          return summary;
        }, {});
        const missingCapabilities = Object.keys(taskTypes)
          .filter((type) => !(agent.capabilities ?? []).includes(type));
        const agentResults = results.filter((result) => result.agentKey === agent.key);
        const resultsByTask = new Map(agentResults.map((result) => [result.taskId, result]));
        const assignments = tasks
          .map((task) => publicAgentAssignment(
            task,
            resultsByTask.get(task.id),
            (agent.capabilities ?? []).includes(task.type)
          ))
          .sort((left, right) => left.type.localeCompare(right.type) || left.name.localeCompare(right.name));
        const lastResultAt = agentResults
          .filter((result) => result.observedAt)
          .map((result) => result.observedAt)
          .sort((left, right) => new Date(right) - new Date(left))[0] ?? null;
        return publicAgent({
          ...agent,
          assignedTasks: tasks.length,
          taskTypes,
          missingCapabilities,
          assignments,
          lastResultAt,
          status: !agent.active ? "revoked"
            : agent.lastSeenAt && now().getTime() - new Date(agent.lastSeenAt).getTime() <= offlineAfterMs ? "online" : "offline"
        });
      }));
    }
  };
}
