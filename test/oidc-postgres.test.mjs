import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createDatabase } from "../src/database.mjs";
import { hashPassword } from "../src/user-auth.mjs";
import { totpCode } from "../src/local-mfa.mjs";

const databaseUrl = process.env.SCOPE_TEST_DATABASE_URL;
test("OIDC, local MFA, sessions and guest access work against PostgreSQL", { skip: !databaseUrl }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "scope-oidc-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "inventory.yaml");
  await writeFile(file, JSON.stringify({
    version: 1, title: "Scope CI", authenticate: true, guest: { enabled: true, "share-link": true },
    authorization: { operator: ["agents.view", "notifications.test", "discovery.review"] },
    menu: { services: { groups: [{ id: "ci", name: "CI", categories: [{ name: "Services", services: [
      { id: "public", name: "Guest bookmark", url: "https://guest-target.invalid/", guest: true },
      { id: "private", name: "Private bookmark", url: "https://private-target.invalid/" }
    ] }] }, { id: "aux", name: "Auxiliary", categories: [{ name: "Other", services: [
      { id: "aux-first", name: "Auxiliary bookmark", url: "https://auxiliary.invalid/", guest: true },
      { id: "status-only", name: "Status only", url: "https://not-shared.invalid/", guest: { "share-link": false } }
    ] }] }, { id: "private-area", name: "Private area", categories: [{ name: "Private", services: [
      { id: "internal-only", name: "Internal only", url: "https://internal-only.invalid/" }
    ] }] }] } }
  }));
  const tlsDir = process.env.SCOPE_TEST_TLS_DIR;
  const tls = tlsDir && {
    key: await readFile(join(tlsDir, "key.pem")), cert: await readFile(join(tlsDir, "cert.pem"))
  };
  const browserServer = tls && createHttpsServer(tls).listen(0, "127.0.0.1");
  const providerServer = tls && createHttpsServer(tls).listen(0, "127.0.0.1");
  await Promise.all([browserServer, providerServer].filter(Boolean).map(async (listener) => {
    t.after(() => new Promise((resolve) => { listener.close(resolve); listener.closeAllConnections(); }));
    await once(listener, "listening");
  }));
  const issuerOrigin = providerServer ? `https://localhost:${providerServer.address().port}` : "https://id.scope-test.invalid";
  const issuer = `${issuerOrigin}/application/o/scope/`;
  const origin = browserServer ? `https://127.0.0.1:${browserServer.address().port}` : "https://app.scope-test.invalid";
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl, INVENTORY_CONFIG_FILE: file, SCOPE_PUBLIC_URL: origin,
    SCOPE_OIDC_ENABLED: "true", SCOPE_OIDC_ISSUER: issuer,
    SCOPE_OIDC_CLIENT_ID: "scope-ci", SCOPE_OIDC_CLIENT_SECRET: "test-secret",
    SCOPE_OIDC_VIEWER_GROUP: "scope-viewers", SCOPE_OIDC_OPERATOR_GROUP: "scope-operators",
    SCOPE_OIDC_ADMIN_GROUP: "scope-admins", SCOPE_MFA_ENCRYPTION_KEY: "01".repeat(32)
  });
  const database = createDatabase();
  t.after(() => database.close());
  await database.initialize();
  // SCOPE_TEST_DATABASE_URL must point to a dedicated empty test database.
  assert.equal(await database.countUsers(), 0);
  const admin = await database.createInitialUser({ username: "test-admin", displayName: "Local Admin", passwordHash: await hashPassword("Test-Password!") });
  const keys = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(keys.publicKey), alg: "RS256", use: "sig", kid: "test-idp" };
  let groups = ["scope-viewers"];
  let tokenEndpointUp = true;
  let authorization;
  providerServer?.on("request", (request, response) => {
    authorization = new URL(request.url, issuerOrigin);
    if (authorization.pathname !== "/authorize") { response.writeHead(404).end(); return; }
    const callback = new URL("/auth/oidc/callback", origin);
    callback.search = new URLSearchParams({ code: "browser-code", state: authorization.searchParams.get("state") }).toString();
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(`<!doctype html><a href="${callback.href.replaceAll("&", "&amp;")}">Continue with test provider</a>`);
  });
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    if (url.origin !== issuerOrigin) return nativeFetch(input, options);
    if (url.pathname.endsWith("/.well-known/openid-configuration")) return Response.json({
      issuer, authorization_endpoint: `${url.origin}/authorize`, token_endpoint: `${url.origin}/token`,
      jwks_uri: `${url.origin}/jwks`, response_types_supported: ["code"],
      id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["client_secret_post"]
    });
    if (url.pathname === "/jwks") return Response.json({ keys: [jwk] });
    assert.equal(url.pathname, "/token");
    if (!tokenEndpointUp) return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
    const idToken = await new SignJWT({
      nonce: authorization.searchParams.get("nonce"), groups, preferred_username: "test-admin", name: "SSO Name"
    }).setProtectedHeader({ alg: "RS256", kid: jwk.kid })
      .setIssuer(issuer).setSubject("external-user-id").setAudience("scope-ci")
      .setIssuedAt().setExpirationTime("5m").sign(keys.privateKey);
    return Response.json({ access_token: "mock", token_type: "Bearer", id_token: idToken });
  });

  const { buildServer } = await import("../src/server.mjs");
  const server = buildServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  if (browserServer) browserServer.on("request", server.listeners("request")[0]);
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { redirect: "manual", ...options });
  const authStatus = await (await request("/api/auth/config")).json();
  assert.equal(authStatus.oidcEnabled, true);
  assert.equal((await request("/auth/oidc/start")).status, 405);
  assert.equal((await request("/auth/oidc/start", { method: "POST", headers: { Origin: "https://other.invalid" } })).status, 403);
  assert.equal((await request("/api/account", { headers: { "X-Authentik-Username": "test-admin" } })).status, 401);

  async function loginWithOidc() {
    const start = await request("/auth/oidc/start", { method: "POST", headers: { Origin: origin } });
    assert.equal(start.status, 303);
    authorization = new URL(start.headers.get("location"));
    const flowCookie = start.headers.get("set-cookie").split(";")[0];
    return request(`/auth/oidc/callback?code=mock-code&state=${authorization.searchParams.get("state")}`, { headers: { Cookie: flowCookie } });
  }
  const firstLogin = await loginWithOidc();
  assert.equal(firstLogin.status, 200);
  const sessionCookie = firstLogin.headers.getSetCookie().find((cookie) => cookie.startsWith("scope_session="));
  assert.match(sessionCookie, /HttpOnly; SameSite=Strict; Max-Age=3600; Secure/);
  const session = sessionCookie.split(";")[0];
  const account = await (await request("/api/account", { headers: { Cookie: session } })).json();
  assert.equal(account.user.authMethod, "oidc");
  assert.equal(account.user.role, "viewer");
  assert.deepEqual(account.user.permissions, []);
  assert.notEqual(account.user.username, admin.username);
  assert.equal((await request("/api/admin/users", { headers: { Cookie: session } })).status, 403);
  assert.equal((await request("/api/admin/guest-layout", { headers: { Cookie: session } })).status, 403);
  assert.equal((await request("/api/account/password", { method: "PUT", headers: { Cookie: session } })).status, 403);
  assert.equal((await request("/api/admin/audit?view=signins", { headers: { Cookie: session } })).status, 403);

  groups = ["scope-operators"];
  const operatorLogin = await loginWithOidc();
  assert.equal(operatorLogin.status, 200);
  const operatorSession = operatorLogin.headers.getSetCookie().find((cookie) => cookie.startsWith("scope_session=")).split(";")[0];
  const operatorAccount = (await (await request("/api/account", { headers: { Cookie: operatorSession } })).json()).user;
  assert.equal(operatorAccount.role, "operator");
  assert.deepEqual(operatorAccount.permissions, ["agents.view", "notifications.test", "discovery.review"]);
  const operatorRequest = (path, method) => request(path, { method, headers: { Cookie: operatorSession } });
  assert.equal((await operatorRequest("/api/admin/agents", "GET")).status, 200);
  assert.equal((await operatorRequest("/api/admin/agents/enrollments", "POST")).status, 403);
  assert.equal((await operatorRequest("/api/notifications/missing/test", "POST")).status, 404);
  assert.equal((await operatorRequest("/api/notifications/missing/enabled", "PUT")).status, 403);
  assert.equal((await operatorRequest("/api/admin/discovery-export?format=review", "GET")).status, 404);
  assert.equal((await operatorRequest("/api/admin/discovery-export?format=full", "GET")).status, 403);
  assert.equal((await operatorRequest("/api/remote/connections/missing/launch", "POST")).status, 403);
  assert.equal((await operatorRequest("/api/admin/users", "GET")).status, 403);
  assert.equal((await request("/api/admin/guest-layout", {
    method: "PUT", headers: { Cookie: operatorSession, "Content-Type": "application/json" }, body: '{"cards":[]}'
  })).status, 403);
  assert.equal((await request("/api/account", { headers: { Cookie: session } })).status, 401);
  groups = ["scope-admins", "scope-operators"];
  const ssoAdmin = await loginWithOidc();
  assert.equal(ssoAdmin.status, 200);
  assert.equal((await request("/api/account", { headers: { Cookie: operatorSession } })).status, 401);
  const ssoAdminCookie = ssoAdmin.headers.getSetCookie().find((cookie) => cookie.startsWith("scope_session=")).split(";")[0];
  assert.equal((await (await request("/api/account", { headers: { Cookie: ssoAdminCookie } })).json()).user.role, "admin");
  assert.equal((await request("/api/admin/guest-layout", { headers: { Cookie: ssoAdminCookie } })).status, 200);
  const deactivateLastLocalAdmin = await request(`/api/admin/users/${admin.id}/active`, {
    method: "PUT", headers: { Cookie: ssoAdminCookie, "Content-Type": "application/json" }, body: '{"active":false}'
  });
  assert.equal(deactivateLastLocalAdmin.status, 409);
  groups = [];
  assert.equal((await loginWithOidc()).headers.get("location"), "/login?oidc=denied");
  assert.equal((await request("/api/account", { headers: { Cookie: ssoAdminCookie } })).status, 401);

  tokenEndpointUp = false;
  assert.equal((await loginWithOidc()).headers.get("location"), "/login?oidc=failed");
  const local = await request("/api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "test-admin", password: "Test-Password!" })
  });
  assert.equal(local.status, 200);
  assert.equal((await local.json()).user.role, "admin");
  const adminCookie = local.headers.get("set-cookie").split(";")[0];
  const loginEvents = async (filter) => (await (await request(`/api/admin/audit?view=signins&filter=${filter}`, {
    headers: { Cookie: adminCookie }
  })).json()).events;
  assert.ok((await loginEvents("all")).some((event) => event.action === "auth.login"));
  const oidcEvents = await loginEvents("oidc");
  assert.ok(oidcEvents.some((event) => event.action === "auth.oidc_login" && event.displayName === "SSO Name"));
  assert.ok(oidcEvents.every((event) => ["auth.oidc_login", "auth.oidc_failed"].includes(event.action) && !Object.hasOwn(event, "detail")));
  const deniedEvents = await loginEvents("failed");
  assert.ok(deniedEvents.some((event) => event.action === "auth.oidc_failed"));
  assert.ok(deniedEvents.every((event) => event.action.endsWith("_failed")));
  const guestLayoutPath = "/api/admin/guest-layout";
  const layoutResponse = await request(guestLayoutPath, { headers: { Cookie: adminCookie } });
  assert.equal(layoutResponse.status, 200);
  const { cards } = await layoutResponse.json();
  assert.deepEqual(cards.map(({ name }) => name), ["Guest bookmark", "Auxiliary bookmark", "Status only"]);
  assert.deepEqual(cards.map(({ areaName }) => areaName), ["CI", "Auxiliary", "Auxiliary"]);
  const publishLayout = (cards, extra = {}) => request(guestLayoutPath, {
    method: "PUT", headers: { Cookie: adminCookie, "Content-Type": "application/json", ...extra }, body: JSON.stringify({ cards })
  });
  assert.equal((await publishLayout([{ id: "unpublished", size: "large" }])).status, 400);
  assert.equal((await publishLayout([], { Origin: "https://other.invalid" })).status, 403);
  assert.equal((await publishLayout([{ id: cards[2].id, size: "large" }])).status, 200);
  assert.deepEqual(await database.getGuestLayout(), [{ id: cards[2].id, size: "large" }]);
  assert.deepEqual((await (await request("/api/guest/services")).json()).areas, [
    { name: "CI", services: [{ name: "Guest bookmark", url: "https://guest-target.invalid/" }] },
    { name: "Auxiliary", services: [
      { name: "Status only", size: "large" },
      { name: "Auxiliary bookmark", url: "https://auxiliary.invalid/" }
    ] }
  ]);
  assert.equal((await publishLayout([])).status, 200);
  assert.equal(await database.countUsers(), 2);
  const users = await database.listUsers();
  const external = users.find((user) => user.authMethod === "oidc");
  await database.setUserActive(external.id, false);
  tokenEndpointUp = true;
  groups = ["scope-viewers"];
  assert.equal((await loginWithOidc()).headers.get("location"), "/login?oidc=denied");

  if (browserServer) {
    await database.setUserActive(external.id, true);
    const { chromium, expect } = await import("@playwright/test");
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(8000);
    await page.goto(`${origin}/login`);
    await expect(page.getByRole("button", { name: "Sign in with SSO" })).toBeVisible();
    await expect(page.getByLabel("Username")).toBeVisible();
    await page.getByRole("link", { name: "Guest view" }).click();
    await expect(page.locator("#guest-area-panel.environment-panel")).toBeVisible();
    await expect(page.getByRole("button", { name: "Private area", exact: true })).toHaveCount(0);
    await expect(page.getByText("Private bookmark")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "CI", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("Status only")).toHaveCount(0);
    await page.getByRole("button", { name: "Auxiliary", exact: true }).click();
    await expect(page.getByText("Status only")).toBeVisible();
    await expect(page.getByText("Guest bookmark")).toHaveCount(0);
    await expect(page.getByRole("link", { name: /Status only/ })).toHaveCount(0);
    await page.getByRole("button", { name: "CI", exact: true }).click();
    const bookmark = page.getByRole("link", { name: /Guest bookmark/ });
    await expect(bookmark).toHaveAttribute("href", "https://guest-target.invalid/");
    await expect(bookmark.locator(".icon")).toBeVisible();
    await expect(page.locator("#guest-services .card")).toHaveCount(1);
    await expect(page.locator("#guest-services :is(.status-indicator, .card-state, .service-card-utilities)")).toHaveCount(0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.context().route("https://guest-target.invalid/", (route) =>
      route.fulfill({ contentType: "text/html", body: "<title>Service destination</title>" }));
    await bookmark.focus();
    const newTab = page.waitForEvent("popup");
    await page.keyboard.press("Enter");
    const destination = await newTab;
    await expect(destination).toHaveTitle("Service destination");
    await destination.close();
    await page.getByRole("link", { name: "Sign in to Scope" }).click();
    const startNavigation = page.waitForResponse(`${origin}/auth/oidc/start`);
    await page.getByRole("button", { name: "Sign in with SSO" }).click();
    const startResponse = await startNavigation;
    assert.equal(startResponse.status(), 303, "The browser must be allowed to POST the SSO form");
    await expect(page).toHaveURL(new RegExp(`^https://localhost:${providerServer.address().port}/authorize\\?`));
    await page.getByRole("link", { name: "Continue with test provider" }).click();
    await expect(page).toHaveURL(`${origin}/`);
    const browserAccount = await page.request.get(`${origin}/api/account`);
    assert.equal((await browserAccount.json()).user.authMethod, "oidc");
    await page.goto(`${origin}/#services`);
    await page.getByRole("button", { name: "Customize layout" }).click();
    await expect(page.locator("#guest-layout-button")).toBeHidden();

    const adminPage = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
    await adminPage.goto(`${origin}/login`);
    await adminPage.locator("#login-username").fill("test-admin");
    await adminPage.locator("#login-password").fill("Test-Password!");
    await adminPage.locator("#login-submit").click();
    await expect(adminPage).toHaveURL(`${origin}/`);
    await adminPage.getByRole("link", { name: "Services", exact: true }).click();
    await adminPage.getByRole("button", { name: "Customize layout" }).click();
    const personalCard = adminPage.locator("#service-personal-layout .service-card-shell").first();
    await expect(personalCard.locator(".card .icon")).toBeVisible();
    await expect(personalCard.locator(".card-size-button")).toHaveCount(5);
    await adminPage.getByRole("button", { name: "Guest view", exact: true }).click();
    const editor = adminPage.getByRole("region", { name: "Shared guest view" });
    await expect(adminPage.locator("#service-personal-layout")).toBeHidden();
    const areaNav = adminPage.locator(".environment-panel #guest-layout-areas");
    await expect(areaNav).toBeVisible();
    await expect(areaNav.getByRole("button", { name: "CI", exact: true })).toHaveAttribute("aria-pressed", "true");
    await areaNav.getByRole("button", { name: "Private area", exact: true }).click();
    await expect(editor.getByText("No services in this area are shared with guests.")).toBeVisible();
    await areaNav.getByRole("button", { name: "Auxiliary", exact: true }).click();
    await expect(editor.getByText("Guest bookmark")).toHaveCount(0);
    await expect(editor.getByText("Status only")).toBeVisible();
    await editor.getByLabel("Find services").fill("no matching card");
    await expect(editor.getByText("No shared services match these filters.")).toBeVisible();
    await editor.getByRole("button", { name: "Guest preview" }).click();
    await expect(editor.getByText("Status only")).toBeVisible();
    await expect(areaNav.getByRole("button", { name: "Private area", exact: true })).toHaveCount(0);
    await areaNav.getByRole("button", { name: "CI", exact: true }).click();
    await expect(editor.getByText("Guest bookmark")).toBeVisible();
    await expect(editor.locator(".card-layout-controls")).toHaveCount(0);
    await editor.getByRole("button", { name: "Back to editing" }).click();
    await areaNav.getByRole("button", { name: "Auxiliary", exact: true }).click();
    await editor.getByLabel("Find services").fill("");
    await editor.getByRole("button", { name: "Move card left: Status only" }).click();
    const firstCard = adminPage.locator("#guest-layout-canvas li").first();
    await expect(firstCard.locator(".card-size-button")).toHaveCount(5);
    await expect(firstCard.locator("[data-card-action=visibility]")).toHaveCount(0);
    await firstCard.locator("[data-width=large]").click();
    await expect(firstCard).toHaveAttribute("data-card-width", "large");
    await expect(adminPage.locator("#guest-layout-canvas li").first()).toContainText("Status only");
    assert.deepEqual(await database.getGuestLayout(), []);
    await editor.getByRole("button", { name: "Publish guest layout" }).click();
    const confirmation = editor.getByRole("dialog", { name: "Publish for all guests?" });
    await expect(confirmation).toBeVisible();
    await expect(confirmation.getByRole("button", { name: "Cancel" })).toBeFocused();
    assert.deepEqual(await database.getGuestLayout(), []);
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    await expect(confirmation).toBeHidden();
    assert.deepEqual(await database.getGuestLayout(), []);
    await expect(firstCard).toHaveAttribute("data-card-width", "large");
    await editor.getByRole("button", { name: "Publish guest layout" }).click();
    await confirmation.getByRole("button", { name: "Confirm publication" }).click();
    await expect(editor.getByRole("status")).toHaveText("Guest layout saved.");
    const publishedPage = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
    await publishedPage.goto(`${origin}/guest`);
    await publishedPage.getByRole("button", { name: "Auxiliary", exact: true }).click();
    await expect(publishedPage.locator("#guest-services li").first()).toContainText("Status only");
    await expect(publishedPage.locator("#guest-services li").first()).toHaveAttribute("data-card-width", "large");
    assert.equal(await publishedPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await publishedPage.setViewportSize({ width: 1280, height: 900 });
    const publishedCards = publishedPage.locator("#guest-services > li");
    const largeCard = await publishedCards.nth(0).boundingBox();
    const smallCard = await publishedCards.nth(1).boundingBox();
    assert.ok(largeCard.width > smallCard.width, "published widths are applied on desktop");
    await editor.getByRole("button", { name: "Reset to inventory order" }).click();
    await editor.getByRole("button", { name: "Publish guest layout" }).click();
    await confirmation.getByRole("button", { name: "Confirm publication" }).click();
    await expect(editor.getByRole("status")).toHaveText("Guest layout saved.");
    assert.deepEqual(await database.getGuestLayout(), []);
    await adminPage.getByRole("button", { name: "My layout" }).click();
    await expect(adminPage.locator("#service-personal-layout")).toBeVisible();
    await expect(adminPage.locator("#group-nav")).toBeVisible();
    await expect(areaNav).toBeHidden();
    await adminPage.locator("#admin-nav-link").click();
    await adminPage.getByRole("button", { name: "Audit log", exact: true }).click();
    const auditPane = adminPage.locator("#admin-audit-pane");
    await expect(auditPane.getByText("Updated guest layout", { exact: true }).first()).toBeVisible();
    await expect(auditPane.getByRole("combobox")).toBeHidden();
    await auditPane.getByRole("button", { name: "Sign-ins" }).click();
    await expect(auditPane.getByText("Signed in with SSO", { exact: true }).first()).toBeVisible();
    await expect(auditPane.getByText("Updated guest layout", { exact: true })).toHaveCount(0);
    await auditPane.getByRole("combobox").selectOption("failed");
    await expect(auditPane.getByText("SSO sign-in failed").first()).toBeVisible();
    await expect(auditPane.getByText("Signed in with SSO")).toHaveCount(0);
    const timestamp = auditPane.locator("time").first();
    const expectedDate = await timestamp.evaluate((time) => new Intl.DateTimeFormat("de-DE", {
      dateStyle: "short", timeStyle: "medium"
    }).format(new Date(time.dateTime)));
    await expect(timestamp).not.toHaveText(expectedDate);
    await expect(editor).toBeHidden();
    await adminPage.locator("#settings-button").click();
    await adminPage.locator("#profile-settings-button").click();
    await expect(adminPage.getByText("This session", { exact: true })).toBeVisible();
    await adminPage.locator("#settings-language").selectOption("de");
    await expect(timestamp).toHaveText(expectedDate);
    await expect(auditPane.locator("#audit-signin-filter")).toHaveValue("failed");
    await expect(auditPane.getByText("SSO-Anmeldung fehlgeschlagen").first()).toBeAttached();
    await adminPage.locator("#settings-language").selectOption("en");
    await adminPage.locator("#mfa-password").fill("Test-Password!");
    await adminPage.getByRole("button", { name: "Set up authenticator" }).click();
    const qr = adminPage.getByRole("img", { name: "Authenticator setup QR code" });
    await expect(qr).toBeVisible();
    await expect.poll(() => qr.evaluate((image) => image.naturalWidth)).toBeGreaterThan(100);
    await adminPage.getByText("Enter setup key manually", { exact: true }).click();
    await expect(adminPage.locator("#mfa-secret")).toHaveValue(/^[A-Z2-7]{32}$/);
    await browser.close();
  }

  const send = (path, method, body, cookie) => request(path, {
    method, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body)
  });
  const password = "Test-Password!";
  const mfaPath = "/api/account/mfa";
  const setup = await send(`${mfaPath}/setup`, "POST", { password }, adminCookie);
  assert.equal(setup.status, 200);
  assert.equal(setup.headers.get("cache-control"), "no-store");
  const { secret, token } = await setup.json();
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret].map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0")).join("");
  const bytes = Buffer.from(bits.match(/.{8}/g).map((value) => parseInt(value, 2)));
  const step = Math.floor(Date.now() / 30_000);
  const code = totpCode(bytes, step);
  const enable = await send(mfaPath, "PUT", { password, token, code }, adminCookie);
  assert.equal(enable.status, 200);
  const { recoveryCodes } = await enable.json();
  assert.equal(recoveryCodes.length, 10);
  assert.equal((await request("/api/account", { headers: { Cookie: adminCookie } })).status, 401);
  const signin = (code) => send("/api/auth/login", "POST", { username: "test-admin", password, code });
  const challenge = await signin();
  assert.equal(challenge.status, 401);
  assert.equal(challenge.headers.get("set-cookie"), null);
  assert.deepEqual(await challenge.json(), { mfaRequired: true, invalidCode: false });
  const authenticatorCode = totpCode(bytes, step + 1);
  assert.equal((await signin(authenticatorCode)).status, 200);
  assert.equal((await signin(authenticatorCode)).status, 401);
  const recoveryLogin = await signin(recoveryCodes[0]);
  assert.equal(recoveryLogin.status, 200);
  assert.equal((await signin(recoveryCodes[0])).status, 401);
  const mfaCookie = recoveryLogin.headers.get("set-cookie").split(";")[0];
  assert.equal((await send(mfaPath, "DELETE", { password, code: recoveryCodes[1] }, mfaCookie)).status, 200);
  assert.equal((await request("/api/account", { headers: { Cookie: mfaCookie } })).status, 401);
  const firstLocalLogin = await signin();
  const secondLocalLogin = await signin();
  assert.equal(firstLocalLogin.status, 200);
  assert.equal(secondLocalLogin.status, 200);
  const firstCookie = firstLocalLogin.headers.get("set-cookie").split(";")[0];
  const secondCookie = secondLocalLogin.headers.get("set-cookie").split(";")[0];
  const listSessions = async (Cookie) => (await (await request("/api/account/sessions", { headers: { Cookie } })).json()).sessions;
  const sessions = await listSessions(firstCookie);
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].current, true);
  assert.deepEqual(Object.keys(sessions[0]).sort(), ["createdAt", "current", "expiresAt", "id", "lastSeenAt"]);
  const target = `/api/account/sessions/${sessions[1].id}`;
  assert.equal((await request(target, { method: "DELETE", headers: { Cookie: secondCookie } })).status, 404);
  await database.createUser({ username: "test-viewer", displayName: "Viewer", passwordHash: await hashPassword(password) });
  const viewerLogin = await send("/api/auth/login", "POST", { username: "test-viewer", password });
  const viewerCookie = viewerLogin.headers.get("set-cookie").split(";")[0];
  assert.equal((await listSessions(viewerCookie)).length, 1);
  assert.equal((await request(target, { method: "DELETE", headers: { Cookie: viewerCookie } })).status, 404);
  assert.equal((await request("/api/account", { headers: { Cookie: secondCookie } })).status, 200);
  assert.equal((await request(target, { method: "DELETE", headers: { Cookie: firstCookie, Origin: "https://other.invalid" } })).status, 403);
  assert.equal((await request(target, { method: "DELETE", headers: { Cookie: firstCookie } })).status, 200);
  assert.equal((await request("/api/account", { headers: { Cookie: secondCookie } })).status, 401);
  assert.equal((await listSessions(firstCookie)).length, 1);
});
