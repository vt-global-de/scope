# Scope Agent

Scope Agent is an optional outbound component introduced with Scope 1.2. Agentless service checks, direct Docker connections, notifications and remote sessions remain fully supported.

Agents can execute explicitly assigned HTTP, TCP, DNS, TLS and Docker checks from their network point of view. Results feed the same service, DNS, certificate and Docker-host views as direct checks. Scope still does not expose arbitrary commands or silently route unrelated targets through an agent.

Agent management requires PostgreSQL and Scope's built-in authentication (`authenticate: true`). This keeps enrollment, rotation and revocation behind an authenticated administrator account.

## Security model

- The agent initiates every connection to Scope. It does not listen on a management port.
- Enrollment uses a signed, short-lived, one-time token that can be generated before Scope is started.
- Scope returns the long-lived credential exactly once and stores only its SHA-256 hash.
- Credentials can be rotated or revoked by an administrator.
- Agents advertise a fixed allowlist of capabilities. `shell` and arbitrary command execution are not protocol capabilities.
- A stable `SCOPE_AGENT_KEY` connects the deployment to inventory assignments without exposing credentials or database IDs in YAML.
- HTTPS is required unless the target is localhost or `SCOPE_AGENT_ALLOW_INSECURE=true` is explicitly set for isolated development.
- The identity file is written atomically with mode `0600` and should live on a persistent volume.

## Provision an agent without UI steps

1. Generate a persistent signing secret once and configure it as `SCOPE_AGENT_ENROLLMENT_SECRET` on the Scope server.
2. Generate a signed token for the agent before deploying the stack.
3. Store that token as `SCOPE_AGENT_ENROLLMENT_TOKEN` in the agent's secret environment file.
4. Start the stack normally. The agent enrolls itself and persists the returned identity.

Generate the signing secret:

```sh
openssl rand -base64 48
```

Generate an agent token from the Scope source tree:

```sh
SCOPE_AGENT_ENROLLMENT_SECRET='replace-with-the-server-secret' \
  npm run agent:token -- --name "DMZ zone" --expires-in 10080
```

The same command can run from the Scope image without a source checkout:

```sh
docker run --rm \
  -e SCOPE_AGENT_ENROLLMENT_SECRET='replace-with-the-server-secret' \
  ghcr.io/vt-global-de/scope:latest \
  node src/agent-token.mjs --name "DMZ zone" --expires-in 10080
```

The token contains the agent name and expiry, but not the signing secret. It is accepted only once. A default token is valid for 24 hours; `--expires-in` accepts up to 43,200 minutes.

The administration UI remains available as an optional alternative for interactive enrollment and for viewing, rotating or revoking identities.

Example agent environment:

```sh
SCOPE_SERVER_URL=https://scope.example.com
SCOPE_AGENT_KEY=dmz-zone
SCOPE_AGENT_NAME=DMZ Zone
SCOPE_AGENT_ENROLLMENT_TOKEN=scope_enroll_v1.replace-me
SCOPE_AGENT_CAPABILITIES=http,tcp,dns,tls
```

After the identity is stored in the `scope_agent_identity` volume, restarts automatically reuse it. The consumed enrollment token may remain in the secret environment file; it cannot enroll another identity.

## Agent environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `SCOPE_AGENT_ENROLLMENT_SECRET` | unset | Scope-server-only signing secret used to validate provisioned tokens |
| `SCOPE_SERVER_URL` | required | Public HTTPS URL of the Scope server |
| `SCOPE_AGENT_KEY` | required | Stable config key used by inventory assignments, for example `dmz-zone` |
| `SCOPE_AGENT_NAME` | enrollment name | Optional display name; an authenticated heartbeat updates an existing identity safely |
| `SCOPE_AGENT_ENROLLMENT_TOKEN` | empty | One-time token used only for first enrollment |
| `SCOPE_AGENT_IDENTITY_FILE` | `/var/lib/scope-agent/identity.json` | Persistent credential file |
| `SCOPE_AGENT_CAPABILITIES` | `http,tcp,dns,tls` | Capabilities advertised to Scope |
| `SCOPE_AGENT_HEARTBEAT_INTERVAL_MS` | `30000` | Successful heartbeat interval; failures back off automatically |
| `SCOPE_AGENT_CHECK_CONCURRENCY` | `4` | Concurrent checks, constrained to a safe range of 1–16 |
| `SCOPE_AGENT_ALLOW_INSECURE` | `false` | Permit plain HTTP for isolated development only |

## Assign checks in inventory

Add `agent` only where the check must run from another network point of view. Without it, Scope keeps performing the existing direct check. The value must match `SCOPE_AGENT_KEY` on the deployed agent.

```yaml
services:
  - id: internal-api
    name: Internal API
    url: https://api.internal.example
    agent: dmz-zone
    health:
      path: /readyz
      method: GET
    certificates: true
    dns: true
```

The target-level assignment applies to its service, DNS and TLS checks. A specific DNS or certificate object can override it with its own `agent`. Defaults at service, group or category level are supported as well.

TCP health checks use the same direct-or-agent model:

```yaml
services:
  - id: internal-postgres
    name: Internal PostgreSQL
    health:
      type: tcp
      hostname: postgres.internal.example
      port: 5432
      agent: backend-zone
```

An assigned target never silently falls back to a central check. If the agent is offline or its result is stale, Scope identifies the agent as unavailable in the result detail instead of falsely claiming that the monitored endpoint itself rejected the connection.

The heartbeat does not define probe frequency. Service and TCP checks follow `STATUS_CACHE_TTL_MS`, DNS follows `DNS_CACHE_TTL_MS`, and TLS follows `CERTIFICATE_CACHE_TTL_MS`. The defaults are 60 seconds, 5 minutes and 1 hour respectively, so adding an agent does not turn low-frequency checks into continuous network traffic.

Results are submitted in bounded batches of 500. During a short Scope connection failure, the agent retains at most the newest 500 results in memory and retries them before starting another check cycle. This intentionally bounds memory use instead of turning the agent into an unbounded queue.

## Docker monitoring through a zone agent

A zone agent can collect the existing Docker card metrics from multiple Docker hosts when their Docker Engine API or a restricted Docker socket proxy is reachable from that zone. Assign the server to the agent while keeping its normal TCP or TLS connection:

```yaml
servers:
  - id: docker-02
    name: Docker 02
    agent: mgnt-area
    monitoring:
      connection:
        type: tls
        hostname: docker-proxy-02.example.internal
        port: 443
```

This does not require one agent per Docker host. The agent performs the same read-only Docker API requests Scope would otherwise perform centrally. A Unix socket remains supported only when it is deliberately mounted into that agent container; Scope never mounts or exposes a Docker socket automatically. TLS CA and client-certificate file paths are resolved inside the agent container and must be mounted there explicitly when configured.

## Operational visibility

The administrator view keeps each agent as a compact identity and connectivity card. **View details** opens a dedicated traffic view with summary facts, search, problem, pending and healthy filters, and check-type groups. Each assignment shows its safe target summary, execution interval, latest result, result time and response duration. Inventory assignments for which the deployed agent has not enabled the required capability are highlighted as problems.

Service and server cards remain the primary operational view of their targets, but show only one aggregate state. Their information button opens the common target-details view, where every HTTP, TCP, Docker, DNS, TLS or remote check names its execution source. The control remains neutral for healthy, pending and ignored targets, and turns red only when the aggregate target state is a real failure. Administrators can follow an agent source from there directly into the responsible agent. An unavailable agent produces a neutral pending target state instead of a false red endpoint incident, while an actual failed target check remains red.

The agent container logs its first successful connection, assignment-count changes, connection failures and recovery. Individual periodic results are intentionally not written to the container log or audit log: larger inventories would otherwise create continuous noise. The audit log remains focused on enrollment, rotation, revocation and deletion, while current check evidence stays in the agent traffic view and the corresponding service, DNS, TLS or Docker card.

## Rotation and revocation

Rotation is coordinated without an interruption: Scope records a rotation request, the authenticated agent stages a replacement credential, persists it atomically and confirms the switch. The old credential remains valid until confirmation, so delayed or temporarily disconnected agents do not lose access.

Revocation immediately disables an identity. A revoked entry remains visible for audit and can be permanently removed from the agent list afterward; its historical audit events remain available. Enroll a new identity to reconnect a revoked agent.

The agent key is intentionally stable after it has been bound. To rename it or reuse the same key for a replacement identity, revoke and remove the old identity first, then enroll the replacement. Removing the identity does not remove its audit events.

Enrollment, rotation request, completed rotation, revocation and deletion are included in Scope's audit log. Heartbeats are intentionally not written as individual audit events.
