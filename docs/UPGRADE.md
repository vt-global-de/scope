# Upgrade and recovery

## Before upgrading

1. Pin the currently running image tag.
2. Back up PostgreSQL with `scripts/backup.sh` or an equivalent `pg_dump --format=custom` command.
3. Save the YAML inventory and deployment secrets separately.
4. Validate the inventory with `npm run config:check -- /path/to/inventory.yaml`.

The scripts require PostgreSQL client tools. With the supplied Compose stack, a dump can instead be streamed from its PostgreSQL container:

```sh
docker compose exec -T postgres pg_dump -U scope -d scope --format=custom --no-owner > scope.dump
```

## Upgrade

Scope applies forward-only, transactional database migrations before accepting traffic. Pull the new image, recreate the application container and watch its logs. `/livez` indicates a running process; `/readyz` succeeds only after inventory validation and a PostgreSQL health check.

### From 1.0.x to 1.1.0

Scope 1.1.0 keeps inventory schema version 1 and does not require Discovery to be configured. Database migrations 3–5 add Discovery snapshots and proposal decisions; they are applied automatically and transactionally. Back up PostgreSQL before the first 1.1.0 start. Existing services, users, history, notification delivery state and personal layouts remain unchanged. Add `discovery.providers` only when the Service Inbox should be enabled.

### From 1.1.0 to 1.1.1

Scope 1.1.1 is a compatible stability release. It keeps inventory schema version 1, adds no database migration and introduces no mandatory configuration. Existing cache environment variables remain optional; the updated defaults reduce background DNS and provider traffic.

### From 1.1.1 to 1.2.0

Scope 1.2.0 adds database migrations 6 through 8 for optional agent identities, one-time enrollments, coordinated credential rotation and bounded check results. The migrations are applied automatically during startup and do not change inventory schema version 1. Deployments that do not run an agent require no additional configuration.

Agents first deployed from a 1.2 pre-release build need a stable `SCOPE_AGENT_KEY` before agent-assisted checks are assigned. Their stored identity remains valid: the next authenticated heartbeat binds the key without re-enrollment. Inventory targets without `agent` continue to use their existing direct checks.

Never roll an older Scope image back against a database that has already been migrated unless the release notes explicitly permit it. Restore the pre-upgrade database dump for a full rollback.

### From 1.2.0 to 1.2.1

No database migration, inventory change or agent re-enrollment is required. Pull the 1.2.1 images and retain the existing PostgreSQL and agent identity volumes. The app now recovers automatically if PostgreSQL starts later; the app and agent images both include the BusyBox security fix.

## Restore

Stop Scope, restore the dump with `scripts/restore.sh backup.dump`, then start the intended Scope version. Test login, status history, remote access and a notification before deleting the previous volume or backup.

For the supplied Compose stack:

```sh
docker compose stop scope
docker compose exec -T postgres pg_restore -U scope -d scope --clean --if-exists --no-owner --exit-on-error < scope.dump
docker compose start scope
```

## Administrator recovery

Run the recovery command inside a one-off Scope container with `DATABASE_URL`, `SCOPE_RECOVERY_USERNAME`, `SCOPE_RECOVERY_DISPLAY_NAME` and `SCOPE_RECOVERY_PASSWORD` set:

```sh
npm run admin:recover
```

The account is activated, promoted to administrator, assigned the supplied password and all of its existing sessions are revoked. Remove `SCOPE_RECOVERY_PASSWORD` immediately after the command.
