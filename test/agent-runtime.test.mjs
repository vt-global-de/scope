import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentRuntime } from "../src/agent.mjs";

test("enrolls once, persists the credential securely and reuses it for heartbeats", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "scope-agent-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const identityFile = join(directory, "identity.json");
  const requests = [];
  const fetchJson = async (url, options) => {
    requests.push({ url: String(url), options });
    if (String(url).endsWith("/api/agent/enroll")) {
      return {
        agent: { id: "d1307e3a-e4a7-4fc0-9871-8bbc7a5c91c3", name: "Test zone" },
        credential: "d1307e3a-e4a7-4fc0-9871-8bbc7a5c91c3.scope_agent_secret",
        protocolVersion: 1
      };
    }
    return { protocolVersion: 1 };
  };
  const logger = { info() {}, warn() {} };

  const first = createAgentRuntime({
    serverUrl: "https://scope.example.com", enrollmentToken: "scope_enroll_once",
    agentKey: "test-zone", agentName: "Test Zone", identityFile, capabilityList: "http,dns", fetchJson, logger
  });
  const identity = await first.initialize();
  assert.equal(identity.credential, "d1307e3a-e4a7-4fc0-9871-8bbc7a5c91c3.scope_agent_secret");
  assert.equal(requests[0].url, "https://scope.example.com/api/agent/enroll");
  assert.deepEqual(requests[0].options.body.capabilities, ["http", "dns"]);
  assert.equal(requests[0].options.body.key, "test-zone");
  assert.equal((await stat(identityFile)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(identityFile, "utf8")), identity);

  const second = createAgentRuntime({
    serverUrl: "https://scope.example.com", agentKey: "test-zone", agentName: "Test Zone", identityFile, fetchJson, logger,
    executeChecks: async (tasks) => tasks.map((task) => ({
      ...task, status: "up", detail: "ok", checkedAt: new Date().toISOString()
    }))
  });
  await second.initialize();
  await second.heartbeat();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, "https://scope.example.com/api/agent/heartbeat");
  assert.equal(requests[1].options.credential, identity.credential);
  assert.equal(requests[1].options.body.name, "Test Zone");
  await second.rotateCredential();
  assert.equal(requests[2].url, "https://scope.example.com/api/agent/rotation/stage");
  assert.equal(requests[2].options.credential, identity.credential);
  assert.equal(requests[3].url, "https://scope.example.com/api/agent/rotation/confirm");
  assert.notEqual(second.identity.credential, identity.credential);
  assert.equal(second.identity.rotationPending, undefined);
  assert.deepEqual(JSON.parse(await readFile(identityFile, "utf8")), second.identity);
  await second.runChecks([{ id: "service:test:one", type: "http" }]);
  assert.equal(requests[4].url, "https://scope.example.com/api/agent/results");
});

test("rejects insecure remote server URLs and unsupported capabilities", () => {
  assert.throws(() => createAgentRuntime({ serverUrl: "http://scope.example.com" }), /must use HTTPS/);
  assert.throws(() => createAgentRuntime({
    serverUrl: "https://scope.example.com", agentKey: "test-zone", capabilityList: "http,shell"
  }), /unsupported capability/);
});

test("submits large result sets in bounded batches and constrains check concurrency", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "scope-agent-batch-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const identityFile = join(directory, "identity.json");
  const resultBatches = [];
  let usedConcurrency;
  const fetchJson = async (url, options) => {
    if (String(url).endsWith("/api/agent/enroll")) {
      return {
        agent: { id: "f8b82255-399f-4990-a4a0-eef525761284", name: "Batch agent" },
        credential: "f8b82255-399f-4990-a4a0-eef525761284.scope_agent_secret",
        protocolVersion: 1
      };
    }
    if (String(url).endsWith("/api/agent/results")) resultBatches.push(options.body.results);
    return { protocolVersion: 1 };
  };
  const runtime = createAgentRuntime({
    serverUrl: "https://scope.example.com", enrollmentToken: "scope_enroll_once",
    agentKey: "batch-agent", identityFile, capabilityList: "http", checkConcurrency: 99,
    fetchJson, logger: { info() {}, warn() {} },
    executeChecks: async (tasks, options) => {
      usedConcurrency = options.concurrency;
      return tasks.map((task) => ({ ...task, status: "up", detail: "ok", checkedAt: new Date().toISOString() }));
    }
  });
  await runtime.initialize();
  await runtime.runChecks(Array.from({ length: 501 }, (_, index) => ({ id: `service:${index}`, type: "http" })));
  assert.equal(usedConcurrency, 16);
  assert.deepEqual(resultBatches.map((batch) => batch.length), [500, 1]);
});
