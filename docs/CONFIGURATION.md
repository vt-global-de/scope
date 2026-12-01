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
