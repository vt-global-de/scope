import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGuestServices, toServicesConfig, validateInventoryConfig } from "../src/inventory-config.mjs";
import { applyGuestLayout } from "../src/guest-layout.mjs";

function inventory(guest) {
  return {
    version: 1, title: "Test", authenticate: true, ...(guest === undefined ? {} : { guest }),
    menu: { services: { groups: [{
      id: "public", name: "Public", categories: [
        { name: "Shared", defaults: { guest: true }, services: [
          { id: "website", name: "Website", icon: "https://internal.example.test/icon.png", url: "https://hidden.example.test", description: "Shared description", guest: { "share-link": false } },
          { id: "status", name: "Status page", icon: "uptime-kuma", url: "https://status.example.test/" },
          { id: "private", name: "Private service", url: "https://private.example.test", guest: false }
        ] },
        { name: "Internal", services: [{ id: "unmarked", name: "Unmarked", url: "https://unmarked.example.test" }] }
      ]
    }, { id: "private-area", name: "Private area", defaults: { guest: false }, categories: [{ name: "Private panel", services: [
      { id: "never-shared", name: "Never shared", url: "https://never-shared.example.test/" }
    ] }] }] } }
  };
}

const guest = { enabled: true, "share-link": true };
const categories = (config) => config.menu.services.groups[0].categories;
const project = (config) => applyGuestLayout(createGuestServices(validateInventoryConfig(config)), []);
const website = { name: "Website", description: "Shared description" };
const statusPage = { name: "Status page", icon: "uptime-kuma", url: "https://status.example.test/" };

test("inherits service defaults, respects per-service exclusions, and projects only safe fields", () => {
  const config = validateInventoryConfig(inventory(guest));
  const view = createGuestServices(config);
  assert.deepEqual(applyGuestLayout(view, []), [website, statusPage]);
  assert.deepEqual(project(inventory()), []);
  assert.equal(toServicesConfig(config).groups[0].panels[0].items[0].guest, undefined);
});

test("keeps global sharing off by default and lets a marked service opt in to a link", () => {
  const config = inventory({ enabled: true });
  const [shared, internal] = categories(config);
  shared.services[1].guest = { "share-link": true };
  internal.services[0].guest = true;
  assert.deepEqual(project(config), [website, statusPage, { name: "Unmarked" }]);
  shared.services[1].url = "https://user:password@status.example.test/";
  internal.services[0].url = "javascript:alert(1)";
  assert.deepEqual(project(config), [website, { name: "Status page", icon: "uptime-kuma" }, { name: "Unmarked" }]);
});

test("handles linkless services and higher-level defaults", () => {
  const config = inventory(guest);
  config.menu.services.defaults = { guest: true };
  config.menu.services.groups[0].defaults = { guest: false };
  const [shared, internal] = categories(config);
  internal.services[0].guest = true;
  delete internal.services[0].url;
  assert.deepEqual(project(config), [website, statusPage, { name: "Unmarked" }]);
  delete shared.defaults;
  assert.deepEqual(project(config), [website, { name: "Unmarked" }]);
});

test("rejects the legacy list, remote access settings and invalid guest switches", () => {
  assert.throws(() => validateInventoryConfig({ ...inventory(guest), authenticate: false }), /authenticate/);
  assert.throws(() => validateInventoryConfig(inventory({ ...guest, services: [] })), /guest\.services wurde ersetzt/);
  assert.throws(() => validateInventoryConfig(inventory({ ...guest, "share-link": "true" })), /true oder false/);
  assert.throws(() => validateInventoryConfig(inventory({ ...guest, "use-remote": true })), /unbekannt/);
  const config = inventory(guest);
  categories(config)[0].services[1].guest = { "use-remote": true };
  assert.throws(() => validateInventoryConfig(config), /share-link/);
});

test("anonymous HTTP access is read-only and never unlocks the private app", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "scope-guest-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "inventory.yaml");
  let timestamp = 1_800_000_000;
  async function load(config) {
    await writeFile(file, JSON.stringify(config));
    await utimes(file, ++timestamp, timestamp);
  }
  await load(inventory(guest));
  process.env.INVENTORY_CONFIG_FILE = file;
  process.env.PROMETHEUS_METRICS_ENABLED = "true";
  delete process.env.DATABASE_URL;
  delete process.env.METRICS_BEARER_TOKEN;
  const { buildServer } = await import("../src/server.mjs");
  const server = buildServer().listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { redirect: "manual", ...options });

  const page = await request("/guest");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.match(await page.text(), /Shared services/);
  const result = await request("/api/guest/services");
  assert.equal(result.headers.get("set-cookie"), null);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(await result.json(), { areas: [{ name: "Public", services: [website, statusPage] }] });
  assert.equal((await request("/api/guest/services", { method: "POST" })).status, 405);
  for (const path of ["/api/config", "/api/meta", "/api/inventory", "/api/status", "/api/monitoring", "/api/notifications", "/api/remote/connections", "/api/admin/users", "/api/admin/guest-layout"]) {
    assert.equal((await request(path)).status, 401, path);
  }
  assert.equal((await request("/")).headers.get("location"), "/login");
  assert.equal((await request("/metrics")).status, 401);
  process.env.METRICS_BEARER_TOKEN = "private-metrics-test";
  assert.equal((await request("/metrics", { headers: { Authorization: "Bearer private-metrics-test" } })).status, 200);
  delete process.env.METRICS_BEARER_TOKEN;
  assert.deepEqual(await (await request("/api/config/validation")).json(), { valid: true });

  const empty = { ...inventory(guest), menu: {} };
  await load(empty);
  assert.deepEqual(await (await request("/api/guest/services")).json(), { areas: [] });
  await load(inventory());
  for (const path of ["/guest", "/guest/", "/guest.html", "/api/guest/services"]) {
    assert.equal((await request(path)).status, 404, path);
  }
  assert.equal((await request("/metrics")).status, 200);
  await load(inventory({ ...guest, nonexistent: true }));
  const invalid = await (await request("/api/config/validation")).json();
  assert.equal(invalid.valid, false);
  assert.doesNotMatch(JSON.stringify(invalid), /nonexistent|inventory\.yaml/);
  assert.equal((await request("/metrics")).status, 401);
});
