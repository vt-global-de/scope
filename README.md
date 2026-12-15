<p align="center">
  <img src="public/favicon.svg" width="112" height="112" alt="Scope logo">
</p>

<h1 align="center">Scope</h1>

<p align="center">
  <strong>Your infrastructure, in context.</strong><br>
  A configuration-driven operations view for services, servers and remote access.
</p>

<p align="center">
  <img alt="Release 1.3.0" src="https://img.shields.io/badge/release-1.3.0-40c4cf?style=flat-square">
  <img alt="AGPL-3.0-or-later" src="https://img.shields.io/badge/license-AGPL--3.0--or--later-7658b5?style=flat-square">
  <img alt="YAML inventory" src="https://img.shields.io/badge/inventory-YAML-cb8f2e?style=flat-square">
  <img alt="Docker amd64 and arm64" src="https://img.shields.io/badge/Docker-amd64%20%7C%20arm64-2496ed?style=flat-square">
  <a href="https://github.com/vt-global-de/scope/actions/workflows/ci.yml"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/vt-global-de/scope/ci.yml?branch=main&style=flat-square&label=CI"></a>
</p>

<p align="center">
  <a href="https://scope.vt-global.de">Website</a> ·
  <a href="https://docs-scope.vt-global.de">Documentation</a> ·
  <a href="ROADMAP.md">Roadmap</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

Scope brings service availability, Docker host metrics, SSH/RDP sessions, DNS and certificate checks, notifications and status history into one self-hosted interface. A single reviewable YAML inventory describes what exists; Scope turns it into a responsive operational view without hiding infrastructure intent in a database.

It is designed to connect context rather than replace specialist tools: see what is affected, understand its dependencies and jump directly to the system that needs attention.

## One inventory, one operational view

```mermaid
flowchart LR
    inventory["inventory.yaml<br/>source of intent"] --> scope["Scope"]
    scope --> services["Services<br/>HTTP · DNS · TLS"]
    scope --> servers["Servers<br/>Docker metrics"]
    scope --> remote["Remote access<br/>SSH · RDP"]
    scope --> history["History<br/>PostgreSQL"]
    scope --> alerts["Notifications<br/>SMTP · Discord"]

    classDef core fill:#0d1417,stroke:#40c4cf,color:#e7eff1,stroke-width:2px;
    classDef capability fill:#171a1d,stroke:#454c52,color:#e7eff1;
    class inventory,scope core;
    class services,servers,remote,history,alerts capability;
```

## What ships with Scope 1.1

| | Capability | What it provides |
| --- | --- | --- |
| ◉ | **Scope board** | A focused health summary across configured services and servers. |
| ↗ | **Services** | Dynamic links, groups, tags, favorites, dependencies, DNS and TLS status. |
| ◇ | **Service discovery** | Provider-neutral route discovery, controlled review and merged YAML export. |
| ◫ | **Server operations** | Docker CPU, memory, storage, container, volume, network and image metrics. |
| `>_` | **Remote sessions** | Browser-based SSH and RDP with roles, diagnostics and audit events. |
| ◷ | **Status history** | PostgreSQL-backed transitions, availability and recent outages. |
| ◌ | **Notifications** | Durable SMTP and Discord delivery, maintenance windows and suppression. |
| ⠿ | **Personal layouts** | Responsive panels and cards, density, favorites, theme and language per user. |
| ◎ | **Operations API** | Readiness, liveness and optional Prometheus metrics. |

Scope is self-hosted and read-first. It does not use an external remote gateway, and remote credentials are never persisted in PostgreSQL.

## Scope in operation

These are real Scope views captured from a neutral local demo and an operational deployment. Select an image to open it at full size.

| Services | Docker host |
| :---: | :---: |
| [![Scope Services view with grouped applications and live health](docs/assets/screenshots/services-overview.png)](docs/assets/screenshots/services-overview.png) | [![Scope server view with a healthy Docker host and resource metrics](docs/assets/screenshots/docker-host.png)](docs/assets/screenshots/docker-host.png) |
| **Searchable service inventory** | **Host and Docker context** |

| SSH session | Service Inbox |
| :---: | :---: |
| [![Browser-based SSH session inside Scope](docs/assets/screenshots/ssh-session.png)](docs/assets/screenshots/ssh-session.png) | [![Scope Service Inbox showing Docker and reverse-proxy providers](docs/assets/screenshots/service-inbox.png)](docs/assets/screenshots/service-inbox.png) |
| **Remote access in context** | **Reviewed, provider-neutral discovery** |

## Quick start

Requirements: Docker Engine with Compose and a local checkout of this repository.

```sh
export SCOPE_DB_PASSWORD='replace-with-a-long-random-secret'
docker compose up -d
```

Open [http://localhost:3000](http://localhost:3000). The included example inventory starts without authentication and monitors the local Docker socket. Enable `authenticate: true` before exposing Scope beyond a trusted local environment; the first administrator is then created in the WebUI.

```sh
docker compose ps
docker compose logs -f scope
```

The example stack uses the immutable `ghcr.io/vt-global-de/scope:1.3.0` image. Build the image locally only when developing Scope itself:

```sh
docker build -t scope:local .
SCOPE_IMAGE=scope:local docker compose up -d
```

> [!IMPORTANT]
> Scope can access the Docker socket and open remote sessions. Use TLS, enable authentication and follow least-privilege network design for production deployments.

## Configuration as code

`config/inventory.yaml` is the only functional configuration source. Stable IDs connect targets to dependencies, history and personal layouts; defaults keep larger inventories concise.

```yaml
version: 1
title: Scope
subtitle: Infrastructure Control Plane
authenticate: true

menu:
  services:
    navigation-label: Areas
    groups:
      - id: production
        name: Production
        categories:
          - id: core-services
            name: Core services
            services:
              - id: gitlab
                name: GitLab
                url: https://gitlab.example.com
                icon: gitlab
                certificates: true
                dns: true
                depends-on: [docker-01]

  server:
    navigation-label: Device groups
    groups:
      - id: production
        name: Production
        categories:
          - id: docker-hosts
            name: Docker hosts
            servers:
              - id: docker-01
                name: Docker 01
                monitoring:
                  connection:
                    type: socket
                remote:
                  protocol: ssh
                  parameters:
                    hostname: docker-01.example.internal
                    username: ${REMOTE_SSH_USERNAME}
                    password: ${REMOTE_SSH_PASSWORD}
```

Validate an inventory before deployment:

```sh
npm run config:check -- /path/to/inventory.yaml
```

See the [canonical example](config/inventory.yaml), [configuration reference](docs/CONFIGURATION.md) and JSON schema at [`config/inventory.schema.json`](config/inventory.schema.json).

## Architecture

```mermaid
flowchart LR
    browser["Browser"] <-->|"HTTPS · WebSocket"| app["Scope container"]
    app <--> db[("PostgreSQL")]
    app -->|"HTTP · DNS · TLS"| service["Services"]
    app -->|"Docker API<br/>socket · TCP · TLS"| docker["Docker hosts"]
    app -->|"OpenSSH · FreeRDP"| hosts["Remote targets"]
```

The application container owns the WebUI, API, checks and remote-session lifecycle. PostgreSQL stores accounts, preferences, status history, audit events and the notification outbox. OpenSSH, FreeRDP, xterm.js and noVNC are protocol and rendering components—not separate management products.

## Roadmap

Scope has two deliberate product generations: **1.x helps operators see and reach their infrastructure; 2.x will help them understand failures and respond with context.** YAML remains authoritative across both.

```mermaid
flowchart TB
    subgraph v1[Scope 1.x · See and reach]
      direction LR
      v10["1.0<br/>Foundation<br/>SHIPPED"] --> v11["1.1<br/>Discovery<br/>SHIPPED"]
      v11 --> v111["1.1.1<br/>Stability<br/>SHIPPED"] --> v12["1.2<br/>Secure reach<br/>SHIPPED"]
      v12 --> v13["1.3.0<br/>Identity & access<br/>SHIPPED"] --> v14["1.4<br/>Alerting & operations<br/>PLANNED"]
    end
    subgraph v2[Scope 2.x · Understand and respond]
      direction LR
      v20["2.0<br/>Intelligence<br/>DIRECTION"] --> v21["2.1<br/>Guided response<br/>DIRECTION"]
      v21 --> v22["2.2<br/>Infrastructure sources<br/>DIRECTION"] --> v23["2.3<br/>Controlled remediation<br/>EXPLORATION"]
    end
    v14 --> v20

    classDef shipped fill:#123c33,stroke:#10a474,color:#e7eff1,stroke-width:2px;
    classDef next fill:#10343a,stroke:#40c4cf,color:#e7eff1,stroke-width:2px;
    classDef planned fill:#25222f,stroke:#7658b5,color:#e7eff1;
    class v10,v11,v111 shipped;
    class v12,v13 shipped;
    class v14,v20,v21,v22,v23 planned;
```

| Release | Direction | Selected outcomes |
| --- | --- | --- |
| **1.0 · Shipped** | Operational foundation | Inventory v1, monitoring, remote sessions, history, notifications and metrics. |
| **1.1 · Shipped** | Discovery | Provider-neutral discovery, a config-driven Service Inbox and guided connection troubleshooting. |
| **1.1.1 · Shipped** | Stability and efficiency | Responsive smartphone/tablet operation, informative Discord pushes, shared DNS caching, coalesced probes and demand-driven refreshes. |
| **1.2 · Shipped** | Secure reach | Optional outbound-only Scope Agent, multi-zone checks and least-privilege enrollment while agentless operation remains fully supported. |
| **1.3.0 · Shipped** | Identity and access | OIDC, local MFA, granular operator permissions, session controls and external group mapping. |
| **1.4 · Planned** | Alerting and operations | Alert routing, webhooks, cooldowns, escalation, digests, Grafana assets and operational diagnostics. |
| **2.0 · Direction** | Infrastructure intelligence | Typed topology, explainable incident correlation, blast radius, symptom suppression, runbooks and evidence-backed troubleshooting paths. |
| **2.1 · Direction** | Guided response | Incident ownership, versionable runbooks, structured diagnostics, context links and resolution history. |
| **2.2 · Direction** | Infrastructure sources | Swarm, Kubernetes and provider-neutral monitoring, storage and network integrations with visible provenance. |
| **2.3 · Exploration** | Controlled remediation | Explicitly permitted, approved and audited actions without arbitrary remote execution. |

The roadmap communicates direction, not release dates. Its published items describe the AGPL-licensed Community edition unless explicitly labeled otherwise before implementation. Read the [full roadmap and product guardrails](ROADMAP.md).

## Documentation

- [Configuration](docs/CONFIGURATION.md) — inventory contract and validation
- [Scope Agent](docs/AGENT.md) — optional outbound enrollment, identity lifecycle and explicitly assigned multi-zone checks
- [Upgrade, backup and recovery](docs/UPGRADE.md) — migrations and rollback procedure
- [Security policy](SECURITY.md) — supported versions and private reporting
- [Contributing](CONTRIBUTING.md) — development and contribution workflow
- [Changelog](CHANGELOG.md) — released capabilities and changes

For development:

```sh
npm ci
npm run config:check
npm test
npm run test:e2e
npm start
```

## License

Scope is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE). Private and commercial use is permitted under its terms; modified versions offered over a network must make their corresponding source available as required by the license.
