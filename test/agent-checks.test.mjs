import assert from "node:assert/strict";
import test from "node:test";
import { executeAgentChecks } from "../src/agent-checks.mjs";
import { buildAgentTasks } from "../src/agent-tasks.mjs";

test("builds explicitly assigned HTTP, DNS, TLS and TCP agent tasks", () => {
  const inventory = {
    version: 1,
    title: "Agent checks",
    menu: {
      services: { groups: [{ id: "dev", name: "Development", categories: [{ name: "Apps", services: [
        { id: "scope", name: "Scope", url: "https://scope.example.test", agent: "dev-zone", certificates: true, dns: true },
        { id: "database", name: "Database", health: { type: "tcp", hostname: "database", port: 5432, agent: "backend-zone" } }
      ] }] }] },
      server: { groups: [{ id: "dev", name: "Development", categories: [{ name: "Docker", servers: [{
        id: "docker-02", name: "Docker 02", agent: "dev-zone",
        monitoring: { connection: { type: "tls", hostname: "docker-02.example.test", port: 443 } }
      }] }] }] }
    }
  };
  const tasks = buildAgentTasks(inventory);
  assert.deepEqual(tasks.map(({ id, type, agentKey }) => ({ id, type, agentKey })), [
    { id: "service:dev:scope", type: "http", agentKey: "dev-zone" },
    { id: "service:dev:database", type: "tcp", agentKey: "backend-zone" },
    { id: "certificate:dev-service-0-0-tls", type: "tls", agentKey: "dev-zone" },
    { id: "dns:dev-service-0-0-dns", type: "dns", agentKey: "dev-zone" },
    { id: "monitoring:docker-02", type: "docker", agentKey: "dev-zone" }
  ]);
  assert.equal(tasks.at(-1).host.connection.hostname, "docker-02.example.test");
});

test("returns a normalized result for an invalid HTTP task", async () => {
  const [result] = await executeAgentChecks([{
    id: "service:local:api", type: "http", url: "not-a-url",
    method: "GET", expectedStatuses: [204], timeoutMs: 1000
  }]);
  assert.equal(result.status, "down");
  assert.equal(result.detail, "Invalid URL");
  assert.equal(result.id, "service:local:api");
  assert.equal(typeof result.responseTimeMs, "number");
  assert.match(result.checkedAt, /^\d{4}-/);
});
