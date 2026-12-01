import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_PROTOCOL_VERSION, AgentError, createAgentCredential, createAgentService,
  createProvisionedEnrollmentToken, hashAgentToken
} from "../src/agents.mjs";

function fakeDatabase() {
  const enrollments = new Map();
  const agents = new Map();
  const checkResults = [];
  return {
    enabled: true,
    checkResults,
    async createAgentEnrollment(value) { enrollments.set(value.tokenHash, { ...value, used: false }); },
    async consumeAgentEnrollment(value) {
      if (value.provisionedEnrollment && !enrollments.has(value.tokenHash)) {
        enrollments.set(value.tokenHash, { ...value.provisionedEnrollment, used: false });
      }
      const enrollment = enrollments.get(value.tokenHash);
      if (!enrollment || enrollment.used || enrollment.expiresAt <= value.now) return null;
      enrollment.used = true;
      const agent = {
        id: value.agentId, name: enrollment.name, key: value.agentKey, active: true, protocolVersion: value.protocolVersion,
        capabilities: value.capabilities, metadata: value.metadata, enrolledAt: value.now.toISOString(),
        credentialRotatedAt: value.now.toISOString(), lastSeenAt: value.now.toISOString(), revokedAt: null,
        credentialHash: value.credentialHash, pendingCredentialHash: null,
        rotationRequestedAt: null, rotationStagedAt: null
      };
      agents.set(agent.id, agent);
      return { ...agent };
    },
    async findAgentByCredential(id, credentialHash) {
      const agent = agents.get(id);
      return agent?.active && agent.credentialHash === credentialHash ? { ...agent } : null;
    },
    async recordAgentHeartbeat({ agentId, agentKey, name, protocolVersion, capabilities, metadata, observedAt }) {
      const agent = agents.get(agentId);
      Object.assign(agent, { key: agent.key ?? agentKey, name, protocolVersion, capabilities, metadata, lastSeenAt: observedAt.toISOString() });
      return { ...agent };
    },
    async recordAgentCheckResults(agentId, results) { checkResults.push({ agentId, results }); },
    async listAgentCheckResults() {
      return checkResults.flatMap((batch) => batch.results.map((result) => ({
        taskId: result.id, taskType: result.type, result: result.payload,
        observedAt: result.observedAt.toISOString(), agentKey: agents.get(batch.agentId)?.key
      })));
    },
    async listAgents() { return [...agents.values()].map((agent) => ({ ...agent })); },
    async requestAgentCredentialRotation(id) {
      const agent = agents.get(id);
      if (!agent?.active) return null;
      agent.rotationRequestedAt = new Date().toISOString();
      agent.pendingCredentialHash = null;
      return { ...agent };
    },
    async stageAgentCredentialRotation(id, credentialHash) {
      const agent = agents.get(id);
      if (!agent?.active || !agent.rotationRequestedAt) return null;
      agent.pendingCredentialHash = credentialHash;
      agent.rotationStagedAt = new Date().toISOString();
      return { ...agent };
    },
    async confirmAgentCredentialRotation(id, credentialHash) {
      const agent = agents.get(id);
      if (!agent?.active) return null;
      if (agent.pendingCredentialHash === credentialHash) {
        agent.credentialHash = credentialHash;
        agent.pendingCredentialHash = null;
        agent.rotationRequestedAt = null;
        agent.rotationStagedAt = null;
        return { ...agent };
      }
      return agent.credentialHash === credentialHash ? { ...agent } : null;
    },
    async revokeAgent(id) {
      const agent = agents.get(id);
      if (!agent?.active) return false;
      agent.active = false;
      return true;
    },
    async deleteAgent(id) {
      const agent = agents.get(id);
      if (!agent || agent.active) return false;
      agents.delete(id);
      return true;
    }
  };
}

test("enrolls an agent once and authenticates outbound heartbeats", async () => {
  const now = new Date("2026-11-18T12:00:00.000Z");
  const service = createAgentService({ database: fakeDatabase(), now: () => now });
  const enrollment = await service.createEnrollment({ name: "Gate zone", createdBy: "admin" });
  const result = await service.enroll({
    token: enrollment.token, key: "gate-zone", protocolVersion: AGENT_PROTOCOL_VERSION,
    capabilities: ["http", "dns"], metadata: { hostname: "gate-agent-01", platform: "linux" }
  });
  assert.match(result.credential, new RegExp(`^${result.agent.id}\\.scope_agent_`));
  assert.deepEqual(result.agent.capabilities, ["http", "dns"]);
  const heartbeat = await service.heartbeat(`Bearer ${result.credential}`, {
    key: "gate-zone", name: "Gate Area", protocolVersion: 1,
    capabilities: ["http", "dns"], metadata: { hostname: "gate-agent-01" }
  });
  assert.equal(heartbeat.agent.id, result.agent.id);
  assert.equal(heartbeat.agent.name, "Gate Area");
  const [listed] = await service.list();
  assert.equal(listed.assignedTasks, 0);
  assert.deepEqual(listed.taskTypes, {});
  assert.deepEqual(listed.missingCapabilities, []);
  assert.deepEqual(listed.assignments, []);
  assert.equal(listed.lastResultAt, null);
  await assert.rejects(() => service.enroll({ token: enrollment.token, key: "gate-zone", protocolVersion: 1 }), /already used/);
});

test("rejects unsupported protocols and capabilities", async () => {
  const service = createAgentService({ database: fakeDatabase() });
  const enrollment = await service.createEnrollment({ name: "Agent" });
  await assert.rejects(
    () => service.enroll({ token: enrollment.token, key: "agent", protocolVersion: 2, capabilities: [] }),
    (error) => error instanceof AgentError && error.statusCode === 409
  );
  await assert.rejects(
    () => service.enroll({ token: enrollment.token, key: "agent", protocolVersion: 1, capabilities: ["shell"] }),
    /unsupported capability/
  );
});

test("accepts only assigned and normalized check results", async () => {
  const database = fakeDatabase();
  const service = createAgentService({
    database,
    getTasks: async () => [{ id: "service:dev:scope", type: "http", agentKey: "dev-zone" }]
  });
  const enrollment = await service.createEnrollment({ name: "Dev zone" });
  const enrolled = await service.enroll({
    token: enrollment.token, key: "dev-zone", protocolVersion: 1, capabilities: ["http"]
  });
  const result = await service.submitResults(`Bearer ${enrolled.credential}`, { results: [{
    id: "service:dev:scope", type: "http", status: "up", detail: "HTTP 200",
    checkedAt: new Date().toISOString()
  }] });
  assert.equal(result.accepted, 1);
  assert.equal(database.checkResults[0].results[0].payload.status, "up");
  await assert.rejects(() => service.submitResults(`Bearer ${enrolled.credential}`, { results: [{
    id: "service:dev:other", type: "http", status: "up"
  }] }), /unknown task/);
});

test("keeps only bounded Docker metric fields from an authenticated agent", async () => {
  const database = fakeDatabase();
  const service = createAgentService({
    database,
    getTasks: async () => [{
      id: "monitoring:docker-02", type: "docker", agentKey: "dev-area", targetId: "docker-02",
      intervalMs: 60_000, timeoutMs: 15_000,
      host: { name: "Docker 02", connection: { type: "tls", hostname: "docker-02.example.test", port: 443 } }
    }]
  });
  const enrollment = await service.createEnrollment({ name: "Dev Area" });
  const enrolled = await service.enroll({
    token: enrollment.token, key: "dev-area", protocolVersion: 1, capabilities: ["docker"]
  });
  await service.submitResults(`Bearer ${enrolled.credential}`, { results: [{
    id: "monitoring:docker-02", type: "docker", status: "up", detail: "ok",
    checkedAt: new Date().toISOString(),
    metrics: { cpuPercent: 2.5, containersTotal: 12, diskUsed: null, unexpected: "discarded" }
  }] });
  assert.deepEqual(database.checkResults[0].results[0].payload.metrics, {
    cpuPercent: 2.5, diskUsed: null, containersTotal: 12
  });
  const [listed] = await service.list();
  assert.equal(listed.assignedTasks, 1);
  assert.deepEqual(listed.taskTypes, { docker: 1 });
  assert.deepEqual(listed.missingCapabilities, []);
  assert.match(listed.lastResultAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(listed.assignments, [{
    id: "monitoring:docker-02", type: "docker", name: "Docker 02",
    target: "docker-02.example.test:443", intervalMs: 60_000, timeoutMs: 15_000,
    supported: true, status: "up", detail: "ok",
    observedAt: listed.lastResultAt
  }]);
});

test("reports assigned task types missing from an agent capability set", async () => {
  const service = createAgentService({
    database: fakeDatabase(),
    getTasks: async () => [{ id: "monitoring:docker-02", type: "docker", agentKey: "dev-area" }]
  });
  const enrollment = await service.createEnrollment({ name: "Dev Area" });
  await service.enroll({
    token: enrollment.token, key: "dev-area", protocolVersion: 1, capabilities: ["http"]
  });
  const [listed] = await service.list();
  assert.deepEqual(listed.missingCapabilities, ["docker"]);
  assert.equal(listed.assignments[0].status, "unsupported");
  assert.equal(listed.assignments[0].supported, false);
});

test("rotates credentials without interrupting the active credential", async () => {
  const database = fakeDatabase();
  const service = createAgentService({ database });
  const enrollment = await service.createEnrollment({ name: "Agent" });
  const enrolled = await service.enroll({ token: enrollment.token, key: "agent", protocolVersion: 1, capabilities: [] });
  await service.rotate(enrolled.agent.id);
  assert.ok(await service.authenticate(`Bearer ${enrolled.credential}`));
  const requested = await service.heartbeat(`Bearer ${enrolled.credential}`, {
    key: "agent", protocolVersion: 1, capabilities: [], metadata: {}
  });
  assert.equal(requested.rotationRequested, true);
  const replacement = createAgentCredential(enrolled.agent.id);
  await service.stageRotation(`Bearer ${enrolled.credential}`, { credential: replacement });
  assert.ok(await service.authenticate(`Bearer ${enrolled.credential}`));
  await service.confirmRotation(`Bearer ${replacement}`);
  await assert.rejects(() => service.authenticate(`Bearer ${enrolled.credential}`), /invalid or revoked/);
  assert.ok(await service.authenticate(`Bearer ${replacement}`));
  const completed = await service.heartbeat(`Bearer ${replacement}`, {
    key: "agent", protocolVersion: 1, capabilities: [], metadata: {}
  });
  assert.equal(completed.rotationRequested, false);
  await service.revoke(enrolled.agent.id);
  await assert.rejects(() => service.authenticate(`Bearer ${replacement}`), /invalid or revoked/);
  await service.delete(enrolled.agent.id);
  assert.equal((await service.list()).length, 0);
  assert.equal(hashAgentToken(replacement).length, 64);
});

test("accepts a signed provisioning token once without an interactive enrollment", async () => {
  const now = new Date("2026-11-18T12:00:00.000Z");
  const secret = "development-signing-secret-with-more-than-32-bytes";
  const token = createProvisionedEnrollmentToken({ secret, name: "Dev Area", now });
  const service = createAgentService({ database: fakeDatabase(), provisioningSecret: secret, now: () => now });
  const enrolled = await service.enroll({ token, key: "dev-area", protocolVersion: 1, capabilities: ["http", "tls"] });
  assert.equal(enrolled.agent.name, "Dev Area");
  await assert.rejects(() => service.enroll({ token, key: "dev-area", protocolVersion: 1 }), /already used/);
});

test("rejects tampered, expired and unconfigured provisioning tokens", async () => {
  const now = new Date("2026-11-18T12:00:00.000Z");
  const secret = "development-signing-secret-with-more-than-32-bytes";
  const valid = createProvisionedEnrollmentToken({ secret, name: "Agent", expiresInMinutes: 1, now });
  const configured = createAgentService({ database: fakeDatabase(), provisioningSecret: secret, now: () => now });
  await assert.rejects(
    () => configured.enroll({ token: `${valid.slice(0, -1)}x`, key: "agent", protocolVersion: 1 }),
    /invalid/
  );
  const expired = createAgentService({
    database: fakeDatabase(), provisioningSecret: secret,
    now: () => new Date(now.getTime() + 61_000)
  });
  await assert.rejects(() => expired.enroll({ token: valid, key: "agent", protocolVersion: 1 }), /expired/);
  const unconfigured = createAgentService({ database: fakeDatabase(), now: () => now });
  await assert.rejects(() => unconfigured.enroll({ token: valid, key: "agent", protocolVersion: 1 }), /not configured/);
});
