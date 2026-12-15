import { createHash } from "node:crypto";
import * as oidc from "openid-client";

const flowCookie = "__Host-scope_oidc";
const flowTtlMs = 5 * 60_000;
export const oidcSessionTtlMs = 60 * 60_000;
export const oidcStartPath = "/auth/oidc/start";
export const oidcCallbackPath = "/auth/oidc/callback";

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function requiredHttpsUrl(value, name) {
  let url;
  try { url = new URL(value); } catch { /* Checked below. */ }
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTPS URL without credentials, query or fragment.`);
  }
  return url;
}

export function readOidcSettings(env = process.env) {
  if (!env.SCOPE_OIDC_ENABLED || env.SCOPE_OIDC_ENABLED === "false") return null;
  if (env.SCOPE_OIDC_ENABLED !== "true") throw new Error("SCOPE_OIDC_ENABLED must be true or false.");
  // Use URL for discovery, but keep the literal identifier for OIDC comparisons.
  // In particular, URL adds "/" to a root issuer even if the provider did not.
  const issuerIdentifier = env.SCOPE_OIDC_ISSUER?.trim();
  const issuer = requiredHttpsUrl(issuerIdentifier, "SCOPE_OIDC_ISSUER");
  const origin = requiredHttpsUrl(env.SCOPE_PUBLIC_URL, "SCOPE_PUBLIC_URL");
  if (origin.pathname !== "/") throw new Error("SCOPE_PUBLIC_URL must not contain a path for OIDC.");
  const clientId = env.SCOPE_OIDC_CLIENT_ID?.trim();
  const clientSecret = env.SCOPE_OIDC_CLIENT_SECRET;
  if (!clientId || !clientSecret?.trim()) throw new Error("SCOPE_OIDC_CLIENT_ID and SCOPE_OIDC_CLIENT_SECRET are required.");
  const tokenAuthMethod = env.SCOPE_OIDC_TOKEN_AUTH_METHOD?.trim() || "client_secret_post";
  if (!["client_secret_basic", "client_secret_post"].includes(tokenAuthMethod)) {
    throw new Error("SCOPE_OIDC_TOKEN_AUTH_METHOD must be client_secret_basic or client_secret_post.");
  }
  const scopes = [...new Set((env.SCOPE_OIDC_SCOPES?.trim() || "openid profile").split(/\s+/))];
  if (!scopes.includes("openid") || scopes.some((scope) => !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope))) {
    throw new Error("SCOPE_OIDC_SCOPES must be a space-separated list of valid scopes including openid.");
  }
  const viewerGroup = env.SCOPE_OIDC_VIEWER_GROUP?.trim() || "";
  const operatorGroup = env.SCOPE_OIDC_OPERATOR_GROUP?.trim() || "";
  const adminGroup = env.SCOPE_OIDC_ADMIN_GROUP?.trim() || "";
  const accessGroups = [viewerGroup, operatorGroup, adminGroup].filter(Boolean);
  if (!accessGroups.length || new Set(accessGroups).size !== accessGroups.length) {
    throw new Error("Configure at least one OIDC access group; viewer, operator and admin groups must be different.");
  }
  const sessionPolicy = [issuerIdentifier, origin.origin, clientId, viewerGroup, operatorGroup, [...scopes].sort()];
  if (adminGroup) sessionPolicy.push({ adminGroup });
  return {
    issuer, issuerIdentifier, clientId, clientSecret, tokenAuthMethod, scopes: scopes.join(" "), viewerGroup, operatorGroup, adminGroup,
    callback: new URL(oidcCallbackPath, origin),
    policy: hash(JSON.stringify(sessionPolicy))
  };
}

export function oidcIdentity(settings, claims, profile = claims) {
  if (claims.iss !== settings.issuerIdentifier || typeof claims.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(claims.sub)) {
    throw new OidcFlowError("invalid_identity");
  }
  const groups = Array.isArray(profile.groups) ? profile.groups.filter((group) => typeof group === "string") : [];
  const admin = Boolean(settings.adminGroup && groups.includes(settings.adminGroup));
  const role = admin ? "admin"
    : settings.operatorGroup && groups.includes(settings.operatorGroup) ? "operator"
      : settings.viewerGroup && groups.includes(settings.viewerGroup) ? "viewer" : null;
  return {
    issuer: claims.iss,
    subject: claims.sub,
    username: `sso-${hash(JSON.stringify([claims.iss, claims.sub])).slice(0, 56)}`,
    displayName: [profile.name, claims.name, profile.preferred_username, claims.preferred_username]
      .find((value) => typeof value === "string" && value.trim())?.trim().slice(0, 100) || "SSO user",
    role
  };
}

export class OidcFlowError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function flowCookieValue(state, maxAge) {
  return `${flowCookie}=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

export const expiredOidcCookie = flowCookieValue("", 0);

function cookieState(header) {
  const values = String(header ?? "").split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(`${flowCookie}=`));
  if (values.length !== 1) return "";
  return values[0].slice(flowCookie.length + 1);
}

export function createOidcFlow(settings, { now = Date.now, fetchImpl, maximumFlows = 512 } = {}) {
  const flows = new Map();
  let discovery;
  let discoveryValidUntil = 0;
  function configuration() {
    if (discovery && now() < discoveryValidUntil) return discovery;
    discoveryValidUntil = now() + 10_000;
    const clientAuth = settings.tokenAuthMethod === "client_secret_basic"
      ? oidc.ClientSecretBasic(settings.clientSecret)
      : oidc.ClientSecretPost(settings.clientSecret);
    discovery = oidc.discovery(settings.issuer, settings.clientId, { id_token_signed_response_alg: "RS256" },
      clientAuth, {
        timeout: 8,
        execute: [oidc.enableNonRepudiationChecks],
        ...(fetchImpl ? { [oidc.customFetch]: fetchImpl } : {})
      }).then((config) => {
        const metadata = config.serverMetadata();
        if (metadata.issuer !== settings.issuerIdentifier) throw new OidcFlowError("issuer_mismatch");
        if (metadata.token_endpoint_auth_methods_supported
          && !metadata.token_endpoint_auth_methods_supported.includes(settings.tokenAuthMethod)) {
          throw new OidcFlowError("unsupported_token_auth_method");
        }
        discoveryValidUntil = now() + 10 * 60_000;
        return config;
      });
    return discovery;
  }

  return {
    async start(previousCookie) {
      const config = await configuration();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const verifier = oidc.randomPKCECodeVerifier();
      const challenge = await oidc.calculatePKCECodeChallenge(verifier);
      const timestamp = now();
      for (const [key, flow] of flows) if (flow.expiresAt <= timestamp) flows.delete(key);
      flows.delete(cookieState(previousCookie));
      if (flows.size >= maximumFlows) throw new OidcFlowError("flow_capacity");
      const url = oidc.buildAuthorizationUrl(config, {
        redirect_uri: settings.callback.href, response_type: "code", scope: settings.scopes,
        code_challenge_method: "S256", code_challenge: challenge, state, nonce
      });
      flows.set(state, { config, nonce, verifier, expiresAt: timestamp + flowTtlMs });
      return { location: url.href, cookie: flowCookieValue(state, flowTtlMs / 1000) };
    },

    async complete(params, header) {
      const state = cookieState(header);
      const flow = flows.get(state);
      if (!flow || params.getAll("state").length !== 1 || params.get("state") !== state) {
        throw new OidcFlowError("invalid_state");
      }
      flows.delete(state);
      if (flow.expiresAt <= now()) throw new OidcFlowError("expired_flow");
      const callback = new URL(settings.callback);
      callback.search = params.toString();
      const tokens = await oidc.authorizationCodeGrant(flow.config, callback, {
        expectedState: state, expectedNonce: flow.nonce, pkceCodeVerifier: flow.verifier
      });
      const claims = tokens.claims();
      if (!claims) throw new OidcFlowError("invalid_identity");
      const profile = claims.groups === undefined
        ? await oidc.fetchUserInfo(flow.config, tokens.access_token, claims.sub)
        : claims;
      return oidcIdentity(settings, claims, profile);
    }
  };
}
