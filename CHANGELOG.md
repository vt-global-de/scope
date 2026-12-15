# Changelog

All notable changes to Scope are documented here. Versions follow semantic versioning.

## Unreleased

## 1.3.0 - 2026-12-15

- Add opt-in, provider-neutral OIDC sign-in alongside local login. Map explicitly configured groups to Viewer or Operator without linking or elevating local accounts.
- Optionally map a separate OIDC group to Admin without requiring an MFA claim in Scope. Preserve the last active local administrator for recovery.
- Add an opt-in, read-only guest dashboard using regular service cards without status or details, with inventory-based visibility and optional direct links.
- Let administrators switch between personal and shared guest layouts directly in Services and use familiar card controls, filters and a preview before publishing.
- Add opt-in authenticator-based MFA for local accounts, with a locally generated setup QR code, single-use recovery codes and session revocation when MFA changes.
- Show active Scope sessions for the signed-in account and let users revoke other sessions from Settings.
- Add explicit Inventory-based Operator permissions for remote sessions, Discovery, diagnostics, agents, notifications and maintenance. Keep security history and full Inventory export exclusive to administrators.
- Add filters for local sign-ins, OpenID Connect and failed attempts to the Audit log, with timestamps formatted in the selected UI language.

## 1.2.1 - 2026-12-04

### Improved

- Added status details to the overview cards for services, servers and notifications, showing which targets make up each total without leaving the overview.
- Show how many targets are still awaiting results without treating them as outages.

### Fixed

- Scope now recovers automatically if PostgreSQL starts later, for example after a Docker host reboot. It retries database initialization and stays unready until startup completes, without requiring a container restart.
- Refresh the overview immediately when automatic delivery is paused or resumed on a notification channel.

### Security

- Require Alpine BusyBox 1.37.0-r32 or newer in both runtime images to address CVE-2026-140044.

<!-- scope:reddit
Title: Scope 1.2.1 — clearer health summaries and recovery after host reboots

Scope 1.2.1 is a stability update. If PostgreSQL starts after Scope during a host reboot, Scope now reconnects automatically instead of needing a manual restart.

The overview cards also have a status button: if you see 85/87, you can now see which services are down and which are simply waiting for a check result. The application and agent images include a BusyBox security update.

No new configuration or database migration is needed when upgrading from 1.2.0.
-->

## 1.2.0 - 2026-12-01

- Require Alpine OpenSSL runtime libraries with the fix for CVE-2026-124709 in both container images.

- Added the optional, outbound-only Scope Agent for explicitly assigned HTTP, TCP, DNS, TLS and Docker checks across network zones while preserving all agentless connection modes.
- Added a separate least-privilege agent image with stable config-driven keys, capability negotiation and no inbound management port or arbitrary command execution.
- Added signed, offline-generated one-time enrollment tokens, hashed long-lived credentials, seamless credential rotation, revocation, cleanup and lifecycle audit events.
- Reused the existing service, DNS, certificate and Docker-host views for agent results without silently falling back to a central probe.
- Distinguished unavailable agents and stale results from unavailable monitored targets so agent outages do not become false endpoint incidents.
- Kept probe intervals independent from heartbeats, bounded disconnected result buffering and submissions, and made check concurrency configurable for larger inventories.
- Added agent administration with explicit connectivity states, assigned task/type counts, last-result timestamps and warnings for missing capabilities.
- Added a searchable, status-filtered per-agent traffic view grouped by check type, with dedicated problem, pending and healthy filters, safe target summaries, intervals, current result state and concise connection/assignment container logs.
- Added a shared service/server details view for check evidence, agent sources, dependencies and availability history while keeping dashboard cards focused on one aggregate status and their primary action.
- Made service and server information controls highlight actionable target failures while healthy, pending and ignored targets remain visually quiet.
- Standardized SSH and RDP actions as dedicated server-card footers across XS through full card layouts so remote controls no longer drift with panel width or monitoring content; compact cards use the full width while wider cards keep one consistent right-aligned action.
- Made agent sources in target details open the responsible agent directly for administrators without adding another permanent badge to every card.
- Added agent-assisted Docker monitoring over explicitly configured TCP, TLS or deliberately mounted socket connections so one zone agent can serve multiple reachable hosts.
- Added container CI coverage that builds the independent agent image, performs signed enrollment and verifies the persisted active identity against a live Scope instance.

## 1.1.1 - 2026-11-18

- Fixed smartphone and tablet layouts with compact tablet navigation, a touch-friendly mobile bottom bar, collision-free header controls, responsive editing controls and viewport-fitted dialogs and remote sessions.
- Kept host and Docker statistics stacked on XS, S and M server cards even when a wide panel gives those cards enough physical space to trigger the L/Full composition.
- Added informative Discord notification text so mobile push alerts identify the affected Scope target instead of only reporting an image attachment.
- Reduced DNS and probe traffic with shared hostname caching, single-flight checks, workload-specific cache intervals, visibility-aware browser refreshes and on-demand Discovery scans.

## 1.1.0 - 2026-11-10

- Added an administrator-only Service Inbox directly to the Services workspace for reviewing discovered routes.
- Added compact provider health, last-check time, resource counts and readable errors to the Service Inbox.
- Added reversible accepted and rejected discovery decisions plus review and fully merged YAML exports while keeping Git-managed inventory authoritative.
- Added an optional, provider-neutral reverse-proxy adapter contract with Traefik, Caddy and Nginx Proxy Manager drivers; Scope does not require any reverse proxy.
- Added guided, read-only DNS, TCP, TLS, HTTP, Docker, SSH and RDP troubleshooting with clear failed steps and suggested next actions.
- Added configurable service health paths, methods, expected HTTP statuses, redirect handling, timeouts and measured response times.
- Tightened the editor schema for existing notification rules, channel definitions and maintenance windows.
- Preserved existing YAML comments when exporting a merged discovery inventory.
- Kept discovered Docker observations out of the user-facing onboarding workflow; the Service Inbox is intentionally limited to addable services.
- Added explicit targets for existing panels, new panels, and entirely new areas to the Service Inbox.
- Reused accepted, not-yet-deployed areas and panels as draft destinations for later proposals.
- Added compact, provider-grouped proposals that reveal metadata and destination controls only when a service is being added.
- Added one-click copy and download actions for the fully merged inventory while keeping the mounted YAML read-only.
- Added direct editing for accepted Discovery services without requiring rejection and re-acceptance.
- Added provider-neutral dependency inheritance so discovered services can automatically receive server-based `depends-on` relationships.
- Kept the Service Inbox to one internal scroll region and promoted the Git-managed inventory notice to a visible callout.
- Removed the nested scrollbar from the personal settings dialog.
- Consolidated personal settings and sign-out actions in a compact profile menu while keeping Administration separate in the sidebar.
- Fixed misleading SSH, RDP, Docker, TLS and DNS indicators by isolating nested status states and hardening fragmented remote handshakes.

## 1.0.0 - 2026-10-17

- Stable YAML inventory v1 with editor schema, defaults, groups, categories and validation.
- Service overview, Docker host monitoring, SSH/RDP sessions, TLS/DNS checks and Scope overview.
- Viewer, operator and administrator accounts, responsive personal panel/card layouts, favorites, themes, languages and administrator management.
- PostgreSQL status history, versioned database migrations, audit events and admin recovery.
- Durable SMTP/Discord notification outbox with retry, delivery history, maintenance windows and dependency-aware suppression.
- Prometheus metrics, split liveness/readiness probes, hardened browser security and multi-architecture container builds.
- Scope Community is released under `AGPL-3.0-or-later`.
