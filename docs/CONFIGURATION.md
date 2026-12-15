# Inventory configuration

Scope uses one YAML inventory with `version: 1`. The canonical example is `config/inventory.yaml`; `config/inventory.schema.json` provides editor completion and structural validation.

For VS Code or a compatible YAML language server, keep this first line in the inventory:

```yaml
# yaml-language-server: $schema=./inventory.schema.json
```

Validate a file before deployment:

```sh
npm run config:check -- /path/to/inventory.yaml
```

Stable IDs are part of the configuration contract. Do not change group, category, service or server IDs merely to rename their visible labels, because IDs connect dependencies, status history and personal layouts.

The version 1 schema remains backward compatible throughout Scope 1.x. Removed or renamed fields require a new inventory version and an explicit migration guide.

## Optional OpenID Connect (OIDC) SSO

Scope supports one optional, provider-neutral OIDC connection alongside the built-in username and password form. Enable `authenticate: true`, configure PostgreSQL and create the initial local administrator before signing in through SSO. Scope does not redirect visitors automatically to the identity provider.

1. Register a confidential client. Enable Authorization Code with PKCE (S256), use an RSA signing key (RS256), and expose an array named `groups` in the ID token or UserInfo response. Keep the subject identifier stable across logins.
2. Set an **exact** redirect URI, for example `https://scope.dev.example.com/auth/oidc/callback`. Copy the issuer exactly from the provider's discovery document, including its trailing slash **only if present**. Scope needs HTTPS access to the provider and must trust its CA.
3. Pass the environment variables to the Scope application container. Keep the client secret in your deployment's secret store. Use separate OAuth clients for Dev, Test and production.

### Example: Authentik

Create an application and an OAuth2/OpenID provider with a per-application issuer. Keep the built-in `openid` and `profile` scopes; Authentik supplies groups via `profile`. See the [Authentik OAuth2 provider documentation](https://docs.goauthentik.io/add-secure-apps/providers/oauth2/).

```dotenv
SCOPE_PUBLIC_URL=https://scope.dev.example.com
SCOPE_OIDC_ENABLED=true
SCOPE_OIDC_ISSUER=https://auth.example.com/application/o/scope-dev/
SCOPE_OIDC_CLIENT_ID=scope-dev-client-id
SCOPE_OIDC_CLIENT_SECRET=replace-with-the-secret-from-authentik
SCOPE_OIDC_VIEWER_GROUP=scope-dev-viewers
SCOPE_OIDC_OPERATOR_GROUP=scope-dev-operators
# Optional, explicitly grants Admin to members of this group:
# SCOPE_OIDC_ADMIN_GROUP=scope-dev-admins
```

### Keycloak and Authelia

- **Keycloak:** Use the realm's issuer (for example `https://auth.example.com/realms/scope`) and a standard-flow client. Add a Group Membership mapper exposing the `groups` claim in the ID token or UserInfo. If the mapper sends full group paths, configure those exact paths in Scope. If the mapper is on an optional client scope, include that scope in `SCOPE_OIDC_SCOPES`. See the [Keycloak OIDC guide](https://www.keycloak.org/securing-apps/oidc-layers) and [protocol mappers](https://www.keycloak.org/admin-api/protocol-mappers).
- **Authelia:** Use the issuer of the OIDC provider (typically its HTTPS root URL). Allow and request `openid profile groups` using `SCOPE_OIDC_SCOPES`. If the client uses Authelia's default `client_secret_basic`, set `SCOPE_OIDC_TOKEN_AUTH_METHOD=client_secret_basic`. Scope uses UserInfo when the ID token does not carry groups. See [Authelia clients](https://www.authelia.com/configuration/identity-providers/openid-connect/clients/) and [Authelia claims](https://www.authelia.com/integration/openid-connect/openid-connect-1.0-claims/).

Scope defaults to `openid profile` and `client_secret_post`. The client authentication method must match the registration; Scope does not retry with a different method. The scopes are space-separated and must include `openid`.

### Role mapping and operational behavior

Configure at least one group. Scope compares exact group names, with distinct mappings for each role and precedence Admin, then Operator, then Viewer. Unmapped users are rejected even if the provider otherwise authorizes them. Scope creates a separate account identified by issuer and subject; matching names or emails never link to local accounts. Operator permissions still respect `REMOTE_ACCESS_ROLE`.

Leave `SCOPE_OIDC_ADMIN_GROUP` unset to keep Admin available only via the local login. When set, the exact group in the verified ID token or the account's validated UserInfo response grants Admin. Scope does not require an MFA claim. MFA for administrators is recommended and can be enforced at the identity provider. Keep at least one local Admin with working credentials for recovery; Scope will not let you deactivate the last active local Admin.

The button **Sign in with SSO** starts the browser-based OIDC flow. Use **Or sign in locally** to stay with a Scope password. An existing provider session can skip its sign-in prompt. Do not put an external forward-auth rule in front of this Scope hostname if local fallback and anonymous guest access must remain reachable; Scope handles its own login, and does not use proxy headers to identify signed-in users.

SSO sessions last up to one hour (or less if `AUTH_SESSION_TTL_MS` is lower). Scope checks group membership at sign-in, not on every request. When a new sign-in changes the account's role or detects lost group access, prior Scope login sessions are revoked. To revoke login sessions without waiting for another sign-in, deactivate the SSO user in Scope Administration as well as removing their provider access. This prevents new requests; it does not close an already attached SSH/RDP session. Signing out of Scope ends the Scope session only. In-progress SSO redirects stay on one Scope replica and expire after five minutes. Scope supports OIDC for external sign-in. Provider-initiated logout is not supported.

SSO settings and secrets are managed in the deployment. Guest visibility is managed separately in the inventory. Neither is editable in Scope Administration; administrators can deactivate accounts and review sign-ins there.

## Local two-factor authentication

Set `SCOPE_MFA_ENCRYPTION_KEY` to a persistent, deployment-specific 32-byte key encoded in hex. Generate it with `openssl rand -hex 32` and store it as a secret, separately from the database backup. Pass the same key to every app container serving this instance. Set `SCOPE_PUBLIC_URL` to the external HTTPS URL when TLS terminates at the reverse proxy. Do not expose the container's own HTTP listener directly to clients.

On HTTPS, sign in with a local account, open **Settings → Two-factor authentication**, and enter your current password. Scan the QR code in your authenticator app and confirm with a generated code. Scope generates the QR code locally; treat it like the setup key, and do not share screenshots of it. If you cannot scan it, expand the manual setup option and add the key as a time-based account (six digits, 30 seconds, SHA-1; [RFC 6238](https://www.rfc-editor.org/rfc/rfc6238.html)). Save the ten single-use recovery codes when shown. Enabling or disabling MFA signs out all active Scope sessions for that account. The same authenticator code used to finish setup cannot be used immediately to sign in; wait for the next one.

MFA is opt-in per local account and does not change SSO or guest access. Losing or replacing the encryption key prevents accounts with MFA enabled from signing in, even with a recovery code; restore the original key from your secrets backup. In an emergency, the existing administrator recovery command can reset a local administrator's MFA if invoked with `SCOPE_RECOVERY_RESET_MFA=true`. A normal recovery password reset does not remove MFA. Keep a working local recovery path.

## Active sessions

In **Settings → Active sessions**, local and SSO users can see their own active Scope sessions and sign out other sessions. Revoking a session blocks subsequent requests using it, but does not close an already attached SSH/RDP connection or sign out the identity provider.

Administrators can open **Administration → Audit log** to see all events or choose **Sign-ins** and filter by local login, SSO or failure. Sign-in entries show the account, outcome, time and recorded client address when available. Both views use the same audit log and retention. Time stamps follow the selected UI language and the browser's time zone.

## Operator permissions

With `authenticate: true`, optionally set `authorization.operator` in the inventory. It replaces the Operator defaults for both local and OIDC accounts. Omitting it keeps the existing behavior (remote access only); an empty list disables all delegated operations. Viewers remain read-only. Administrators retain account and guest management, security history and full merged inventory export.

```yaml
authenticate: true
authorization:
  operator:
    - remote.connect
    - discovery.review
    - agents.view
    - notifications.test
```

| Permission | What it allows |
| --- | --- |
| `remote.connect` | Open SSH/RDP sessions. `REMOTE_ACCESS_ROLE=admin` still takes precedence. |
| `discovery.review` | Review discovered services, refresh sources and export accepted suggestions, not the complete inventory. |
| `diagnostics.run` | Run on-demand service and server diagnostics against configured targets from the Scope server. |
| `agents.view` | View agent status and assigned checks without changing credentials. |
| `agents.manage` | Includes agent viewing; permits enrollment, rotation, revocation and removal. |
| `notifications.test` | Send a test notification on a configured channel. |
| `notifications.manage` | Pause or resume automatic delivery and view delivery history. Does not grant test sends. |
| `maintenance.manage` | View, create and delete maintenance windows. |

Operator permissions apply to all accounts with that role. Scope checks them on each request; reload the page after an inventory change to refresh the controls. Grant only the operations your operators need. Existing agent credentials remain separate from user sessions and can only report results for their assigned checks.

## Optional guest view

The guest dashboard is off by default. With `authenticate: true`, use the top-level `guest` block to enable **Guest view** on the login screen, or go directly to `/guest`. Mark services in the existing inventory instead of keeping a second list:

```yaml
authenticate: true
guest:
  enabled: true
  share-link: true

menu:
  services:
    groups:
      - id: public
        name: Public
        categories:
          - id: shared
            name: Shared services
            defaults:
              guest: true
            services:
              - id: website
                name: Website
                url: https://example.com
              - id: health
                name: Status
                url: https://status.example.com
                guest:
                  share-link: false
              - id: console
                name: Private console
                url: https://console.example.com
                guest: false
```

A service is private unless `guest: true` or `guest: { share-link: true|false }` is set directly or inherited. Service settings take precedence over panel, group and section defaults, in that order. Use `guest: false` to opt out. New services added to a panel with `defaults.guest: true` are shared on the next inventory reload, so reserve that setting for panels intentionally open to guests.

The top-level `share-link` defaults to `false`. A shared service can override it with `guest.share-link`. A link opens a service in a new tab; it does not bypass that service's own login. Only HTTP(S) links without embedded credentials are shared. Guests see the service name, description, a supported icon and the link if enabled. Review descriptions as well as links for sensitive information before sharing. Custom icon URLs and paths are not shared. The cards use the regular Services design without the info button, favorites, tags or status indicators. The guest API does not expose health results or start new checks.

If upgrading from a development build with a top-level `guest.services` list, move each freestanding entry's policy onto its service, then remove the old list. Move the old per-service link opt-in to a `guest.share-link` override if it differs from the new top-level setting.

Guests are anonymous and receive no account or role. The full inventory, detailed checks, servers, notifications, administration and remote sessions still require sign-in. Anyone who can reach the Scope instance can read the shared list; do not rely on the guest URL remaining unlisted or on search-engine indexing directives for privacy.

With the guest dashboard enabled, an administrator can open **Services → Customize layout → Guest view**. Use **My layout** to return to personal settings. In the shared view, use the same top area bar to select an area and optionally filter by service name and use the same drag handles, move buttons and width presets (XS, S, M, L and full width) as in the personal layout. Areas without shared services remain visible while editing so administrators can verify which areas are empty. **Guest preview** uses the same area navigation as the published view, hiding empty areas, editing controls and the search filter. **Publish guest layout** asks for confirmation before applying the changes to all visitors. The public view preserves the Inventory's area order and shows a tab only for areas with shared services. Those area names are public, but internal IDs, private services and areas without shared services are not sent to guests. Filters and layout controls do not change which services are shared. One layout is stored per Scope instance in PostgreSQL, separately from personal layouts. Without a saved layout or after resetting, the inventory order is used. Newly shared services appear at the end of a saved layout; revoking a service's inventory share removes it immediately regardless of the saved layout.

If Prometheus metrics are enabled on the same instance, configure `METRICS_BEARER_TOKEN` and use it in the scraper: with guest access enabled, Scope refuses unauthenticated metrics requests to keep private monitoring data out of the guest view.

## Optional Scope Agent

Scope 1.2 introduces an optional outbound agent for selected network zones. It does not replace centralized checks or direct Docker connections. Add a stable `agent` key to a service, health check, certificate check or DNS check only when that probe should run through the matching agent.

Agent identities and their stable keys are stored in PostgreSQL and visible under **Administration → Agents**. Signed one-time tokens allow agents to be provisioned entirely through environment files without an interactive activation step. See [AGENT.md](AGENT.md) for enrollment, assignment, container configuration, rotation and the current capability boundary.

## Service health checks

Every service URL is checked automatically. The optional `health` block makes that check explicit without coupling Scope to the application or proxy in front of it:

```yaml
services:
  - id: scope
    name: Scope
    url: https://scope.example.com
    health:
      path: /readyz
      method: GET
      expected-status: [200]
      follow-redirects: false
      timeout-ms: 3000
```

### Probe frequency and DNS traffic

Scope performs operational service, remote and Docker checks at most once per minute by default, regardless of how many users have the WebUI open. Successful hostname resolutions are shared between HTTP, TLS, Docker and remote probes for five minutes. Explicit DNS checks also use a five-minute result cache, while certificate metadata is refreshed hourly because certificate validity does not change on a minute-by-minute basis.

Discovery providers are not part of the recurring status snapshot. They are queried only when an administrator opens or explicitly refreshes the Service Inbox.

The defaults can be adjusted through environment variables when a deployment needs a different freshness/load balance:

| Variable | Default | Purpose |
| --- | ---: | --- |
| `STATUS_CACHE_TTL_MS` | `60000` | Service HTTP checks |
| `REMOTE_STATUS_CACHE_TTL_MS` | `60000` | SSH/RDP reachability checks |
| `MONITORING_CACHE_TTL_MS` | `60000` | Docker metrics |
| `DNS_LOOKUP_CACHE_TTL_MS` | `300000` | Shared hostname resolution for network probes |
| `DNS_CACHE_TTL_MS` | `300000` | Explicit inventory DNS checks |
| `CERTIFICATE_CACHE_TTL_MS` | `3600000` | TLS certificate metadata |
| `DISCOVERY_CACHE_TTL_MS` | `300000` | On-demand provider results |

Lower values make status changes visible sooner but increase network and DNS load. Setting a cache below `STATUS_HISTORY_INTERVAL_MS` can cause WebUI refreshes and the history worker to initiate separate probe rounds.

## Read-only discovery

Discovery is optional and never rewrites `inventory.yaml`. All providers emit the same normalized model, so drift comparison and diagnostics are independent of the software supplying the data.

Discovery providers may define `depends-on` with one or more configured server IDs. Newly discovered services inherit this relationship automatically. Docker providers default to their `server`. For reverse-proxy providers, Scope first uses an explicit `depends-on` value and otherwise derives it from a configured service whose hostname matches the provider URL. The dependency remains a relationship to real servers; Scope does not make services depend on Traefik, Caddy, or Nginx Proxy Manager as products.

Docker uses an already configured server connection:

```yaml
discovery:
  enabled: true
  providers:
    - id: local-docker
      name: Local Docker
      type: docker
      server: local-docker
```

Reverse proxies use the generic `reverse-proxy` provider plus an optional adapter. Scope 1.1 supports `traefik`, `caddy`, and `nginx-proxy-manager`; none is required:

```yaml
discovery:
  enabled: true
  providers:
    - id: public-routes
      name: Public routes
      type: reverse-proxy
      driver: caddy
      url: http://caddy:2019
      token-env: DISCOVERY_PUBLIC_ROUTES_TOKEN
      authoritative: false
```

Secrets are referenced by environment-variable name through `token-env`, not stored in the inventory. Set `authoritative: true` only when that provider is expected to contain every configured route in its coverage. Only authoritative providers may classify an absent configured route as `missing`; otherwise Scope reports it as `unknown` to avoid false alarms.

The named variable must also be passed into the Scope container. `compose.yaml` includes `DISCOVERY_EDGE_TOKEN` as an example; additional provider-specific variables can be added in the same way.

Discovery is presented as an administrator-only **Service Inbox** in the Services workspace. It is not a general inventory editor: Docker observations, servers, notifications, and already configured resources are not exposed as editable Discovery items. Guided read-only troubleshooting remains available on the relevant service and server views.

Unmanaged reverse-proxy routes enter a PostgreSQL-backed inbox grouped by provider. Pending entries stay compact until an administrator chooses **Add**. Scope then derives a concise service ID and readable name from the discovered hostname, suggests an icon, server dependencies and a destination, and allows the service to be placed into an existing panel, a new panel in an existing area, or a new area and panel. A proposal can instead be rejected with one action. Accepted proposals remain directly editable until deployment, rejected decisions remain reversible, and accepted draft destinations can be reused by later proposals.

Scope never writes the mounted `inventory.yaml`. The Service Inbox copies or downloads a complete merged file while preserving existing YAML comments. Commit that file to the inventory's source repository and redeploy Scope; only the deployed YAML becomes runtime state. Once an accepted service appears in the deployed inventory, it no longer appears as an unmanaged Discovery proposal.
