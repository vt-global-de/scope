import assert from "node:assert/strict";
import test from "node:test";
import { effectivePermissions, validateAccessPolicy } from "../src/access-policy.mjs";
import { validateInventoryConfig } from "../src/inventory-config.mjs";

test("keeps the previous role defaults and honors the remote admin restriction", () => {
  const inventory = { authenticate: true };
  assert.deepEqual(effectivePermissions(inventory, { role: "operator" }), ["remote.connect"]);
  assert.deepEqual(effectivePermissions(inventory, { role: "operator" }, "admin"), []);
  assert.deepEqual(effectivePermissions(inventory, { role: "viewer" }), []);
  assert.deepEqual(effectivePermissions(inventory, null), []);
  assert.ok(effectivePermissions(inventory, { role: "admin" }, "admin").includes("remote.connect"));
});

test("lets the inventory delegate operations without granting admin or viewer privileges", () => {
  const inventory = { authenticate: true, authorization: { operator: ["agents.manage", "notifications.test"] } };
  assert.deepEqual(effectivePermissions(inventory, { role: "operator" }), ["agents.manage", "notifications.test", "agents.view"]);
  assert.deepEqual(effectivePermissions(inventory, { role: "viewer" }), []);
  assert.deepEqual(effectivePermissions({ ...inventory, authenticate: false }, { role: "admin" }), []);
  assert.deepEqual(effectivePermissions({ ...inventory, authorization: { operator: [] } }, { role: "operator" }), []);
});

test("rejects ambiguous or escalatory permissions when loading the inventory", () => {
  const base = { version: 1, title: "Test", authenticate: true, menu: {} };
  assert.doesNotThrow(() => validateInventoryConfig({ ...base, authorization: { operator: ["discovery.review"] } }));
  for (const policy of [
    { viewer: ["remote.connect"] }, { admin: [] }, { operator: ["admin.manage"] }, { operator: ["discovery.export"] },
    { operator: ["not.real"] }, { operator: ["agents.view", "agents.view"] }, { operator: "agents.view" }
  ]) assert.throws(() => validateAccessPolicy(policy, true), /authorization/);
  assert.throws(() => validateInventoryConfig({ ...base, authenticate: false, authorization: { operator: [] } }), /authenticate/);
});
