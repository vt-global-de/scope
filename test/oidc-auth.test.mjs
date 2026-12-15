import assert from "node:assert/strict";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createOidcFlow, oidcIdentity, readOidcSettings } from "../src/oidc-auth.mjs";

const config = {
  SCOPE_OIDC_ENABLED: "true",
  SCOPE_OIDC_ISSUER: "https://id.example.test/application/o/scope/",
  SCOPE_PUBLIC_URL: "https://scope.example.test/",
  SCOPE_OIDC_CLIENT_ID: "scope-client",
  SCOPE_OIDC_CLIENT_SECRET: "test-secret",
  SCOPE_OIDC_VIEWER_GROUP: "scope-viewers",
  SCOPE_OIDC_OPERATOR_GROUP: "scope-operators"
};
const settings = readOidcSettings(config);

test("OIDC is opt-in and requires a fixed HTTPS origin, credentials and explicit access groups", () => {
  assert.equal(readOidcSettings({}), null);
  assert.equal(settings.callback.href, "https://scope.example.test/auth/oidc/callback");
  assert.throws(() => readOidcSettings({ ...config, SCOPE_PUBLIC_URL: "http://scope.example.test" }), /HTTPS/);
  assert.throws(() => readOidcSettings({ ...config, SCOPE_PUBLIC_URL: "https://scope.example.test/app/" }), /path/);
  assert.throws(() => readOidcSettings({ ...config, SCOPE_OIDC_CLIENT_SECRET: "" }), /SECRET/);
  assert.throws(() => readOidcSettings({ ...config, SCOPE_OIDC_TOKEN_AUTH_METHOD: "none" }), /TOKEN_AUTH_METHOD/);
  assert.throws(() => readOidcSettings({ ...config, SCOPE_OIDC_SCOPES: "profile groups" }), /including openid/);
  assert.throws(() => readOidcSettings({ ...config, SCOPE_OIDC_VIEWER_GROUP: "", SCOPE_OIDC_OPERATOR_GROUP: "" }), /access group/);
  assert.throws(() => readOidcSettings({ ...config, SCOPE_OIDC_VIEWER_GROUP: "scope-operators" }), /different/);
  assert.throws(() => readOidcSettings({ ...config, SCOPE_OIDC_ADMIN_GROUP: "scope-viewers" }), /different/);
  assert.notEqual(readOidcSettings({ ...config, SCOPE_OIDC_OPERATOR_GROUP: "" }).policy, settings.policy);
});

test("map exact IdP groups without auto-linking local users or permitting admin by default", () => {
  const claims = { iss: settings.issuerIdentifier, sub: "stable-user-id", email: "admin@example.test", preferred_username: "admin" };
  const viewer = oidcIdentity(settings, { ...claims, groups: ["scope-viewers", "admin"] });
  assert.equal(viewer.role, "viewer");
  assert.notEqual(viewer.username, "admin");
  assert.equal(oidcIdentity(settings, { ...claims, preferred_username: "renamed", groups: ["scope-viewers", "scope-operators"] }).username, viewer.username);
  assert.equal(oidcIdentity(settings, { ...claims, groups: ["scope-operators"] }).role, "operator");
  assert.equal(oidcIdentity(settings, { ...claims, groups: ["Scope-viewers", "admin"] }).role, null);
  assert.equal(oidcIdentity(settings, { ...claims, groups: "scope-viewers" }).role, null);
  assert.throws(() => oidcIdentity(settings, { ...claims, iss: "https://other.example.test" }), /invalid_identity/);
});

test("OIDC admin requires an explicit group but does not require an MFA claim", () => {
  const withAdmin = readOidcSettings({ ...config, SCOPE_OIDC_ADMIN_GROUP: "scope-admins" });
  assert.notEqual(withAdmin.policy, settings.policy);
  const claims = { iss: settings.issuerIdentifier, sub: "stable-user-id", groups: ["scope-admins", "scope-operators"] };
  assert.equal(oidcIdentity(settings, { ...claims, amr: ["pwd", "mfa"] }).role, "operator");
  assert.equal(oidcIdentity(withAdmin, claims).role, "admin");
  assert.equal(oidcIdentity(withAdmin, { ...claims, amr: ["pwd"] }).role, "admin");
  assert.equal(oidcIdentity(withAdmin, { ...claims, amr: ["pwd", "mfa"] }).role, "admin");
  assert.equal(oidcIdentity(withAdmin, { ...claims, groups: undefined }, { groups: claims.groups }).role, "admin");
  assert.equal(oidcIdentity(withAdmin, { ...claims, amr: ["mfa"], groups: ["Scope-admins"] }).role, null);
});
test("checks the issuer exactly even when two issuer strings resolve to the same URL", async () => {
  const issuer = "https://id.example.test";
  const root = readOidcSettings({ ...config, SCOPE_OIDC_ISSUER: issuer });
  assert.equal(oidcIdentity(root, { iss: issuer, sub: "stable-user" }).issuer, issuer);
  assert.throws(() => oidcIdentity(root, { iss: `${issuer}/`, sub: "stable-user" }), /invalid_identity/);
  const flow = createOidcFlow(root, { fetchImpl: async () => Response.json({
    issuer: `${issuer}/`, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`
  }) });
  await assert.rejects(() => flow.start(), /issuer_mismatch/);
});

for (const [label, overrides, discoveryPath] of [
  ["Authentik-style", {}, "/application/o/scope/.well-known/openid-configuration"],
  ["Keycloak-style", { SCOPE_OIDC_ISSUER: "https://id.example.test/realms/scope" }, "/realms/scope/.well-known/openid-configuration"],
  ["Authelia-style", {
    SCOPE_OIDC_ISSUER: "https://id.example.test",
    SCOPE_OIDC_TOKEN_AUTH_METHOD: "client_secret_basic",
    SCOPE_OIDC_SCOPES: "openid profile groups"
  }, "/.well-known/openid-configuration"]
]) test(`${label}: OIDC PKCE, signature, nonce, browser binding and UserInfo subject`, async () => {
  const settings = readOidcSettings({ ...config, ...overrides });
  const key = await generateKeyPair("RS256");
  const otherKey = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(key.publicKey), kid: "authentik-test", use: "sig", alg: "RS256" };
  let authorization;
  let scenario;
  let tokenRequests = 0;
  let now = Date.now();
  const provider = new URL(settings.issuer.origin);
  const flow = createOidcFlow(settings, { now: () => now, fetchImpl: async (target, options) => {
    const url = new URL(target);
    if (url.pathname === discoveryPath) return Response.json({
      issuer: settings.issuerIdentifier, authorization_endpoint: new URL("/authorize", provider).href,
      token_endpoint: new URL("/token", provider).href, userinfo_endpoint: new URL("/userinfo", provider).href,
      jwks_uri: new URL("/jwks", provider).href, response_types_supported: ["code"],
      id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: [settings.tokenAuthMethod]
    });
    if (url.pathname === "/jwks") return Response.json({ keys: [jwk] });
    if (url.pathname === "/userinfo") {
      return Response.json({ sub: scenario === "wrong_userinfo_subject" ? "other-user" : "stable-user",
        groups: ["scope-viewers"], name: "Test User" });
    }
    assert.equal(url.pathname, "/token");
    tokenRequests++;
    const body = new URLSearchParams(options.body);
    const hash = Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from(body.get("code_verifier")))).toString("base64url");
    assert.equal(hash, authorization.searchParams.get("code_challenge"));
    if (settings.tokenAuthMethod === "client_secret_basic") {
      const header = new Headers(options.headers).get("authorization");
      assert.match(header, /^Basic /);
      const credentials = Buffer.from(header.slice(6), "base64").toString().split(":").map(decodeURIComponent);
      assert.deepEqual(credentials, [settings.clientId, settings.clientSecret]);
      assert.equal(body.has("client_secret"), false);
    } else {
      assert.equal(body.get("client_secret"), config.SCOPE_OIDC_CLIENT_SECRET);
    }
    assert.equal(body.get("redirect_uri"), settings.callback.href);
    const jwt = await new SignJWT({
      nonce: scenario === "wrong_nonce" ? "invalid" : authorization.searchParams.get("nonce"),
      ...(scenario === "userinfo" || scenario === "wrong_userinfo_subject" ? {} : { groups: ["scope-operators", "admin"] })
    }).setProtectedHeader({ alg: "RS256", kid: jwk.kid })
      .setIssuer(settings.issuerIdentifier).setSubject("stable-user").setAudience(settings.clientId)
      .setIssuedAt().setExpirationTime("5m").sign(scenario === "wrong_signature" ? otherKey.privateKey : key.privateKey);
    return Response.json({ access_token: "mock-access-token", token_type: "Bearer", id_token: jwt });
  } });
  const begin = async () => {
    const { cookie, location } = await flow.start();
    assert.match(cookie, /^__Host-scope_oidc=.*; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=300$/);
    authorization = new URL(location);
    assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorization.searchParams.get("scope"), settings.scopes);
    return [new URLSearchParams({ state: authorization.searchParams.get("state"), code: "provider-code" }), cookie.split(";")[0]];
  };
  const input = await begin();
  await assert.rejects(() => flow.complete(input[0], ""), /invalid_state/);
  assert.equal(tokenRequests, 0);
  assert.equal((await flow.complete(...input)).role, "operator");
  await assert.rejects(() => flow.complete(...input), /invalid_state/);
  for (const attempt of ["wrong_signature", "wrong_nonce", "wrong_userinfo_subject"]) {
    scenario = attempt;
    const invalid = await begin();
    await assert.rejects(() => flow.complete(...invalid));
  }
  scenario = "userinfo";
  assert.equal((await flow.complete(...await begin())).role, "viewer");
  const expired = await begin();
  now += 5 * 60_000;
  const before = tokenRequests;
  await assert.rejects(() => flow.complete(...expired), /expired_flow/);
  assert.equal(tokenRequests, before);
});
