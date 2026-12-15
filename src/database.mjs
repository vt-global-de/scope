import postgres from "postgres";
import { createHash } from "node:crypto";
import { runMigrations } from "./migrations.mjs";

function mapAgent(row) {
  return {
    id: String(row.id),
    name: row.name,
    key: row.agent_key ?? null,
    active: row.active,
    protocolVersion: row.protocol_version,
    capabilities: Array.isArray(row.capabilities) ? row.capabilities : [],
    metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
    enrolledAt: row.enrolled_at.toISOString(),
    credentialRotatedAt: row.credential_rotated_at.toISOString(),
    rotationRequestedAt: row.rotation_requested_at?.toISOString() ?? null,
    rotationStagedAt: row.rotation_staged_at?.toISOString() ?? null,
    lastSeenAt: row.last_seen_at?.toISOString() ?? null,
    revokedAt: row.revoked_at?.toISOString() ?? null
  };
}

function disabledDatabase() {
  return {
    enabled: false,
    async initialize() {},
    async health() { return { status: "disabled" }; },
    async syncConnections() {},
    async recordLaunch() {},
    async recordStatuses() { return []; },
    async statusHistory() { return { summary: { total: 0, up: 0, down: 0 }, events: [], targets: [], timeline: [] }; },
    async recordDiscoverySnapshot() {},
    async discoveryHistory() { return []; },
    async syncDiscoveryProposals() {},
    async listDiscoveryProposals() { return []; },
    async updateDiscoveryProposal() { return null; },
    async pruneHistory() {},
    async countUsers() { return 0; },
    async createInitialUser() { throw new Error("Benutzerkonten benötigen PostgreSQL."); },
    async createUser() { throw new Error("Benutzerkonten benötigen PostgreSQL."); },
    async findUserByUsername() { return null; },
    async upsertOidcUser() { throw new Error("SSO accounts require PostgreSQL."); },
    async revokeOidcSessions() {},
    async userExists() { return false; },
    async listUsers() { return []; },
    async updateUserPassword() {},
    async setUserActive() {},
    async createUserSession() { throw new Error("Benutzersitzungen benötigen PostgreSQL."); },
    async findUserBySession() { return null; },
    async deleteUserSession() {},
    async deleteExpiredUserSessions() {},
    async getUserPreferences() { return {}; },
    async setUserPreferences() { throw new Error("Benutzereinstellungen benötigen PostgreSQL."); },
    async getGuestLayout() { return []; },
    async setGuestLayout() { throw new Error("Das Gastlayout benötigt PostgreSQL."); },
    async getNotificationChannelStates() { return {}; },
    async setNotificationChannelEnabled() { throw new Error("Benachrichtigungseinstellungen benötigen PostgreSQL."); },
    async getLoginAttempt() { return null; },
    async recordLoginFailure() { return { blocked: false, retryAfterSeconds: 0 }; },
    async clearLoginAttempt() {},
    async recordAudit() {},
    async auditHistory() { return []; },
    async loginHistory() { return []; },
    async createAgentEnrollment() { throw new Error("Scope Agents require PostgreSQL."); },
    async consumeAgentEnrollment() { return null; },
    async findAgentByCredential() { return null; },
    async recordAgentHeartbeat() { return null; },
    async recordAgentCheckResults() {},
    async listAgentCheckResults() { return []; },
    async listAgents() { return []; },
    async requestAgentCredentialRotation() { return null; },
    async stageAgentCredentialRotation() { return null; },
    async confirmAgentCredentialRotation() { return null; },
    async revokeAgent() { return false; },
    async deleteAgent() { return false; },
    async currentTargetStatuses() { return {}; },
    async enqueueNotification() { return false; },
    async pendingNotifications() { return []; },
    async cancelPendingNotifications() {},
    async markNotificationDelivered() {},
    async markNotificationCancelled() {},
    async markNotificationFailed() {},
    async notificationHistory() { return []; },
    async activeMaintenance() { return false; },
    async listMaintenanceWindows() { return []; },
    async createMaintenanceWindow() { throw new Error("Wartungsfenster benötigen PostgreSQL."); },
    async deleteMaintenanceWindow() {},
    async resetAdminAccount() { throw new Error("Admin-Recovery benötigt PostgreSQL."); },
    async close() {}
  };
}

export function createDatabase(databaseUrl = process.env.DATABASE_URL) {
  if (!databaseUrl) return disabledDatabase();

  let lastSyncSignature;
  let statusWriteQueue = Promise.resolve();
  const sql = postgres(databaseUrl, {
    max: Number.parseInt(process.env.DATABASE_POOL_SIZE ?? "10", 10),
    connect_timeout: 10,
    idle_timeout: 30,
    max_lifetime: 60 * 30
  });

  return {
    enabled: true,
    async initialize() {
      await runMigrations(sql);
      await this.pruneHistory();
      await this.deleteExpiredUserSessions();
    },
    async health() {
      await sql`SELECT 1`;
      return { status: "ok" };
    },
    async syncConnections(connections) {
      const syncSignature = JSON.stringify(connections.map((connection) => ({
        id: connection.id,
        name: connection.name,
        protocol: connection.protocol,
        environment: connection.environment ?? "Allgemein"
      })));
      if (syncSignature === lastSyncSignature) return;

      await sql.begin(async (transaction) => {
        await transaction`UPDATE remote_connection SET active = FALSE`;
        for (const connection of connections) {
          await transaction`
            INSERT INTO remote_connection (id, name, protocol, environment, active, synced_at)
            VALUES (${connection.id}, ${connection.name}, ${connection.protocol}, ${connection.environment ?? "Allgemein"}, TRUE, NOW())
            ON CONFLICT (id) DO UPDATE SET
              name = EXCLUDED.name,
              protocol = EXCLUDED.protocol,
              environment = EXCLUDED.environment,
              active = TRUE,
              synced_at = NOW()
          `;
        }
      });
      lastSyncSignature = syncSignature;
    },
    async recordLaunch({ connectionId, username, protocol }) {
      await sql`
        INSERT INTO remote_session_audit (connection_id, username, protocol)
        VALUES (${connectionId}, ${username}, ${protocol})
      `;
    },
    async recordStatuses(entries) {
      const normalized = entries.filter((entry) => entry && ["up", "down"].includes(entry.status)).map((entry) => ({
        targetType: String(entry.targetType).slice(0, 40),
        targetId: String(entry.targetId).slice(0, 240),
        name: String(entry.name || entry.targetId).slice(0, 240),
        status: entry.status,
        detail: String(entry.detail || "").replace(/[\r\n\t]+/g, " ").slice(0, 500),
        observedAt: new Date()
      }));
      if (!normalized.length) return [];
      const write = async () => sql.begin(async (transaction) => {
        const transitions = [];
        for (const entry of normalized) {
          const [previous] = await transaction`
            SELECT status FROM status_target_state
            WHERE target_type = ${entry.targetType} AND target_id = ${entry.targetId}
            FOR UPDATE
          `;
          await transaction`
            INSERT INTO status_target_state (
              target_type, target_id, name, status, detail, first_observed_at,
              status_changed_at, last_checked_at, check_count
            ) VALUES (
              ${entry.targetType}, ${entry.targetId}, ${entry.name}, ${entry.status}, ${entry.detail},
              NOW(), NOW(), NOW(), 1
            )
            ON CONFLICT (target_type, target_id) DO UPDATE SET
              name = EXCLUDED.name,
              status = EXCLUDED.status,
              detail = EXCLUDED.detail,
              status_changed_at = CASE
                WHEN status_target_state.status IS DISTINCT FROM EXCLUDED.status THEN NOW()
                ELSE status_target_state.status_changed_at
              END,
              last_checked_at = NOW(),
              check_count = status_target_state.check_count + 1
          `;
          await transaction`
            INSERT INTO status_sample (target_type, target_id, status)
            VALUES (${entry.targetType}, ${entry.targetId}, ${entry.status})
          `;
          if (!previous || previous.status !== entry.status) {
            await transaction`
              INSERT INTO status_event (target_type, target_id, name, status, previous_status, detail, observed_at)
              VALUES (${entry.targetType}, ${entry.targetId}, ${entry.name}, ${entry.status}, ${previous?.status ?? null}, ${entry.detail}, ${entry.observedAt})
            `;
            if (previous) transitions.push({ ...entry, observedAt: entry.observedAt.toISOString(), previousStatus: previous.status });
          }
        }
        return transitions;
      });
      statusWriteQueue = statusWriteQueue.then(write, write);
      return statusWriteQueue;
    },
    async statusHistory({ limit = 20 } = {}) {
      const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
      const [counts, events, targets, timeline] = await Promise.all([
        sql`
          SELECT status, COUNT(*)::INTEGER AS count
          FROM status_target_state
          WHERE last_checked_at >= NOW() - INTERVAL '10 minutes'
          GROUP BY status
        `,
        sql`
          SELECT target_type, target_id, name, status, previous_status, detail, observed_at
          FROM status_event
          ORDER BY observed_at DESC
          LIMIT ${safeLimit}
        `,
        sql`
          WITH availability AS (
            SELECT target_type, target_id,
                   ROUND(100 * AVG((status = 'up')::INTEGER) FILTER (WHERE observed_at >= NOW() - INTERVAL '24 hours'), 1) AS availability_24h,
                   ROUND(100 * AVG((status = 'up')::INTEGER), 1) AS availability_7d
            FROM status_sample
            WHERE observed_at >= NOW() - INTERVAL '7 days'
            GROUP BY target_type, target_id
          ), outages AS (
            SELECT target_type, target_id, MAX(observed_at) AS last_outage_at
            FROM status_event WHERE status = 'down'
            GROUP BY target_type, target_id
          )
          SELECT state.target_type, state.target_id, state.name, state.status, state.detail,
                 state.status_changed_at, state.last_checked_at,
                 availability.availability_24h, availability.availability_7d, outages.last_outage_at
          FROM status_target_state state
          LEFT JOIN availability USING (target_type, target_id)
          LEFT JOIN outages USING (target_type, target_id)
          ORDER BY state.name
        `,
        sql`
          SELECT target_type, target_id, date_trunc('hour', observed_at) AS bucket,
                 COUNT(*)::INTEGER AS total,
                 COUNT(*) FILTER (WHERE status = 'up')::INTEGER AS up
          FROM status_sample
          WHERE observed_at >= NOW() - INTERVAL '24 hours'
          GROUP BY target_type, target_id, bucket
          ORDER BY bucket
        `
      ]);
      const summary = { total: 0, up: 0, down: 0 };
      for (const row of counts) {
        summary[row.status] = row.count;
        summary.total += row.count;
      }
      return {
        summary,
        events: events.map((event) => ({
          targetType: event.target_type,
          targetId: event.target_id,
          name: event.name,
          status: event.status,
          previousStatus: event.previous_status,
          detail: event.detail,
          observedAt: event.observed_at.toISOString()
        })),
        targets: targets.map((target) => ({
          targetType: target.target_type,
          targetId: target.target_id,
          name: target.name,
          status: target.status,
          detail: target.detail,
          statusChangedAt: target.status_changed_at.toISOString(),
          lastCheckedAt: target.last_checked_at.toISOString(),
          availability24h: target.availability_24h === null ? null : Number(target.availability_24h),
          availability7d: target.availability_7d === null ? null : Number(target.availability_7d),
          lastOutageAt: target.last_outage_at?.toISOString() ?? null
        })),
        timeline: timeline.map((point) => ({
          targetType: point.target_type,
          targetId: point.target_id,
          bucket: point.bucket.toISOString(),
          total: point.total,
          up: point.up
        }))
      };
    },
    async recordDiscoverySnapshot(snapshot) {
      const payload = {
        providers: snapshot.snapshots.map((item) => ({
          id: item.provider.id, status: item.status, targets: item.targets.length, routes: item.routes.length, error: item.error ?? null
        })),
        drift: snapshot.drift
      };
      const fingerprint = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      const [latest] = await sql`SELECT fingerprint, observed_at FROM discovery_snapshot ORDER BY observed_at DESC LIMIT 1`;
      if (latest?.fingerprint === fingerprint && Date.now() - latest.observed_at.getTime() < 15 * 60 * 1000) return;
      await sql`INSERT INTO discovery_snapshot (fingerprint, payload) VALUES (${fingerprint}, ${sql.json(payload)})`;
    },
    async discoveryHistory({ limit = 20 } = {}) {
      const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
      const rows = await sql`SELECT payload, observed_at FROM discovery_snapshot ORDER BY observed_at DESC LIMIT ${safeLimit}`;
      return rows.map((row) => ({ ...row.payload, observedAt: row.observed_at.toISOString() }));
    },
    async syncDiscoveryProposals(suggestions) {
      await sql.begin(async (transaction) => {
        await transaction`UPDATE discovery_proposal SET active = FALSE`;
        for (const suggestion of suggestions) {
          const proposalKey = `${suggestion.providerId ?? "discovery"}:${suggestion.url}`.slice(0, 500);
          await transaction`
            INSERT INTO discovery_proposal (proposal_key, suggestion, active)
            VALUES (${proposalKey}, ${sql.json(suggestion)}, TRUE)
            ON CONFLICT (proposal_key) DO UPDATE SET
              suggestion = CASE
                WHEN discovery_proposal.state IN ('accepted', 'rejected') THEN discovery_proposal.suggestion
                ELSE EXCLUDED.suggestion
              END,
              active = TRUE, last_seen_at = NOW()
          `;
        }
      });
    },
    async listDiscoveryProposals() {
      const rows = await sql`
        SELECT id, proposal_key, suggestion, state, target_group, target_category,
               first_seen_at, last_seen_at, reviewed_at, reviewed_by
        FROM discovery_proposal
        WHERE active = TRUE
        ORDER BY CASE state WHEN 'pending' THEN 0 WHEN 'accepted' THEN 1 WHEN 'rejected' THEN 2 ELSE 3 END,
                 last_seen_at DESC
      `;
      return rows.map((row) => ({
        id: String(row.id), key: row.proposal_key, suggestion: row.suggestion, state: row.state,
        targetGroup: row.target_group, targetCategory: row.target_category,
        firstSeenAt: row.first_seen_at.toISOString(), lastSeenAt: row.last_seen_at.toISOString(),
        reviewedAt: row.reviewed_at?.toISOString() ?? null, reviewedBy: row.reviewed_by
      }));
    },
    async updateDiscoveryProposal(id, { state, targetGroup = "", targetCategory = "", suggestion, reviewedBy = "" }) {
      const [row] = suggestion ? await sql`
        UPDATE discovery_proposal SET state = ${state}, target_group = ${targetGroup},
          target_category = ${targetCategory}, suggestion = ${sql.json(suggestion)},
          reviewed_at = NOW(), reviewed_by = ${reviewedBy}
        WHERE id = ${id} RETURNING id
      ` : await sql`
        UPDATE discovery_proposal SET state = ${state}, target_group = ${targetGroup},
          target_category = ${targetCategory}, reviewed_at = NOW(), reviewed_by = ${reviewedBy}
        WHERE id = ${id} RETURNING id
      `;
      return row ? String(row.id) : null;
    },
    async pruneHistory() {
      const configured = Number.parseInt(process.env.STATUS_HISTORY_RETENTION_DAYS ?? "90", 10);
      const days = Number.isInteger(configured) && configured > 0 ? configured : 90;
      await Promise.all([
        sql`DELETE FROM status_event WHERE observed_at < NOW() - (${days} * INTERVAL '1 day')`,
        sql`DELETE FROM status_sample WHERE observed_at < NOW() - (${days} * INTERVAL '1 day')`,
        sql`DELETE FROM audit_event WHERE occurred_at < NOW() - (365 * INTERVAL '1 day')`,
        sql`DELETE FROM notification_outbox WHERE created_at < NOW() - (${days} * INTERVAL '1 day')`,
        sql`DELETE FROM login_attempt WHERE updated_at < NOW() - INTERVAL '1 day'`,
        sql`DELETE FROM maintenance_window WHERE ends_at < NOW() - INTERVAL '30 days'`,
        sql`DELETE FROM discovery_snapshot WHERE observed_at < NOW() - (${days} * INTERVAL '1 day')`
      ]);
    },
    async countUsers() {
      const [row] = await sql`SELECT COUNT(*)::INTEGER AS count FROM app_user`;
      return row.count;
    },
    async createInitialUser({ username, displayName, passwordHash }) {
      return sql.begin(async (transaction) => {
        await transaction`SELECT pg_advisory_xact_lock(193674)`;
        const [existing] = await transaction`SELECT COUNT(*)::INTEGER AS count FROM app_user`;
        if (existing.count > 0) return null;
        const [row] = await transaction`
          INSERT INTO app_user (username, display_name, password_hash, role)
          VALUES (${username}, ${displayName}, ${passwordHash}, 'admin')
          RETURNING id, username, display_name, role
        `;
        return { id: row.id, username: row.username, displayName: row.display_name, role: row.role };
      });
    },
    async createUser({ username, displayName, passwordHash, role = "viewer" }) {
      const [row] = await sql`
        INSERT INTO app_user (username, display_name, password_hash, role)
        VALUES (${username}, ${displayName}, ${passwordHash}, ${role})
        RETURNING id, username, display_name, role
      `;
      return { id: row.id, username: row.username, displayName: row.display_name, role: row.role };
    },
    async findUserByUsername(username) {
      const [row] = await sql`
        SELECT id, username, display_name, password_hash, role, mfa_secret
        FROM app_user WHERE LOWER(username) = LOWER(${username}) AND active = TRUE AND oidc_issuer IS NULL
      `;
      return row ? { id: row.id, username: row.username, displayName: row.display_name, passwordHash: row.password_hash, role: row.role, mfaSecret: row.mfa_secret } : null;
    },
    async upsertOidcUser({ issuer, subject, username, displayName, role }) {
      const row = await sql.begin(async (transaction) => {
        const [created] = await transaction`
          INSERT INTO app_user (oidc_issuer, oidc_subject, username, display_name, password_hash, role)
          VALUES (${issuer}, ${subject}, ${username}, ${displayName}, 'oidc', ${role})
          ON CONFLICT (oidc_issuer, oidc_subject) DO NOTHING
          RETURNING id, username, display_name, role
        `;
        if (created) return created;
        const [current] = await transaction`
          SELECT id, role, active FROM app_user WHERE oidc_issuer = ${issuer} AND oidc_subject = ${subject} FOR UPDATE
        `;
        if (!current?.active) return null;
        if (current.role !== role) await transaction`DELETE FROM user_session WHERE user_id = ${current.id}`;
        const [updated] = await transaction`
          UPDATE app_user SET display_name = ${displayName}, role = ${role}, updated_at = NOW()
          WHERE id = ${current.id}
          RETURNING id, username, display_name, role
        `;
        return updated;
      });
      return row ? { id: row.id, username: row.username, displayName: row.display_name, role: row.role } : null;
    },
    async revokeOidcSessions({ issuer, subject }) {
      await sql`DELETE FROM user_session session USING app_user account WHERE session.user_id = account.id
        AND account.oidc_issuer = ${issuer} AND account.oidc_subject = ${subject}`;
    },
    async userExists(username) {
      const [row] = await sql`SELECT EXISTS(SELECT 1 FROM app_user WHERE LOWER(username) = LOWER(${username})) AS exists`;
      return row.exists;
    },
    async listUsers() {
      const rows = await sql`SELECT id, username, display_name, role, active, created_at, oidc_issuer FROM app_user ORDER BY username`;
      return rows.map((row) => ({
        id: row.id, username: row.username, displayName: row.display_name,
        role: row.role, active: row.active, createdAt: row.created_at.toISOString(), authMethod: row.oidc_issuer ? "oidc" : "local"
      }));
    },
    async updateUserPassword(userId, passwordHash) {
      await sql.begin(async (transaction) => {
        await transaction`UPDATE app_user SET password_hash = ${passwordHash}, updated_at = NOW() WHERE id = ${userId} AND oidc_issuer IS NULL`;
        await transaction`DELETE FROM user_session WHERE user_id = ${userId}`;
      });
    },
    async setUserActive(userId, active) {
      return sql.begin(async (transaction) => {
        await transaction`SELECT pg_advisory_xact_lock(193675)`;
        const [target] = await transaction`SELECT active, role, oidc_issuer FROM app_user WHERE id = ${userId}`;
        if (!target) return "not_found";
        if (!active && target.active && target.role === "admin" && target.oidc_issuer === null) {
          const [other] = await transaction`SELECT 1 FROM app_user WHERE id <> ${userId}
            AND active = TRUE AND role = 'admin' AND oidc_issuer IS NULL LIMIT 1`;
          if (!other) return "last_local_admin";
        }
        await transaction`UPDATE app_user SET active = ${active}, updated_at = NOW() WHERE id = ${userId}`;
        if (!active) await transaction`DELETE FROM user_session WHERE user_id = ${userId}`;
        return "updated";
      });
    },
    async createUserSession({ tokenHash, userId, expiresAt, oidcPolicy = null }) {
      await sql`
        INSERT INTO user_session (token_hash, user_id, expires_at, oidc_policy)
        VALUES (${tokenHash}, ${userId}, ${expiresAt}, ${oidcPolicy})
      `;
    },
    async createLocalUserSession(user, proof, { tokenHash, expiresAt }) {
      return sql.begin(async (transaction) => {
        const [account] = await transaction`
          SELECT password_hash, mfa_secret, mfa_last_step, mfa_recovery_hashes FROM app_user
          WHERE id = ${user.id} AND active AND oidc_issuer IS NULL FOR UPDATE
        `;
        if (!account || account.password_hash !== user.passwordHash || account.mfa_secret !== user.mfaSecret) return false;
        if (account.mfa_secret) {
          if (proof?.recoveryHash && account.mfa_recovery_hashes.includes(proof.recoveryHash)) {
            await transaction`UPDATE app_user SET mfa_recovery_hashes = mfa_recovery_hashes - ${proof.recoveryHash}::text WHERE id = ${user.id}`;
          } else if (Number.isSafeInteger(proof?.step) && proof.step > Number(account.mfa_last_step ?? -1)) {
            await transaction`UPDATE app_user SET mfa_last_step = ${proof.step} WHERE id = ${user.id}`;
          } else return false;
        }
        await transaction`INSERT INTO user_session (token_hash, user_id, expires_at) VALUES (${tokenHash}, ${user.id}, ${expiresAt})`;
        return true;
      });
    },
    async changeUserMfa(user, session, enrollment, proof = null) {
      return sql.begin(async (transaction) => {
        const [account] = await transaction`
          SELECT password_hash, mfa_secret, mfa_last_step, mfa_recovery_hashes FROM app_user
          WHERE id = ${user.id} AND active AND oidc_issuer IS NULL AND EXISTS (
            SELECT 1 FROM user_session WHERE token_hash = ${session} AND user_id = app_user.id AND expires_at > NOW()
          ) FOR UPDATE
        `;
        if (!account || account.password_hash !== user.passwordHash || account.mfa_secret !== user.mfaSecret) return false;
        const validRecovery = proof?.recoveryHash && account.mfa_recovery_hashes.includes(proof.recoveryHash);
        const validStep = Number.isSafeInteger(proof?.step) && proof.step > Number(account.mfa_last_step ?? -1);
        if (enrollment ? account.mfa_secret !== null : !account.mfa_secret || !(validRecovery || validStep)) return false;
        await transaction`UPDATE app_user SET mfa_secret = ${enrollment?.sealed ?? null},
          mfa_last_step = ${enrollment?.step ?? null}, mfa_recovery_hashes = ${transaction.json(enrollment?.hashes ?? [])}
          WHERE id = ${user.id}`;
        await transaction`DELETE FROM user_session WHERE user_id = ${user.id}`;
        return true;
      });
    },
    async findUserBySession(tokenHash) {
      const [row] = await sql`
        UPDATE user_session session
        SET last_seen_at = NOW()
        FROM app_user account
        WHERE session.token_hash = ${tokenHash}
          AND session.user_id = account.id
          AND session.expires_at > NOW()
          AND account.active = TRUE
        RETURNING account.id, account.username, account.display_name, account.role, account.oidc_issuer, session.expires_at, session.oidc_policy
      `;
      if (!row) await sql`DELETE FROM user_session WHERE token_hash = ${tokenHash}`;
      return row ? {
        id: row.id, username: row.username, displayName: row.display_name,
        role: row.role, expiresAt: row.expires_at.toISOString(), oidcIssuer: row.oidc_issuer, oidcPolicy: row.oidc_policy
      } : null;
    },
    async deleteUserSession(tokenHash) {
      await sql`DELETE FROM user_session WHERE token_hash = ${tokenHash}`;
    },
    async listOwnSessions(userId, currentTokenHash) {
      const rows = await sql`SELECT public_id, created_at, last_seen_at, expires_at, token_hash = ${currentTokenHash} AS current
        FROM user_session WHERE user_id = ${userId} AND expires_at > NOW()
        ORDER BY current DESC, last_seen_at DESC LIMIT 100`;
      return rows.map((row) => ({ id: row.public_id, current: row.current, createdAt: row.created_at.toISOString(),
        lastSeenAt: row.last_seen_at.toISOString(), expiresAt: row.expires_at.toISOString() }));
    },
    async revokeOwnOtherSession(userId, publicId, currentTokenHash) {
      const rows = await sql`DELETE FROM user_session WHERE user_id = ${userId} AND public_id = ${publicId}
        AND token_hash <> ${currentTokenHash} AND expires_at > NOW() RETURNING public_id`;
      return rows.length > 0;
    },
    async deleteExpiredUserSessions() {
      await sql`DELETE FROM user_session WHERE expires_at <= NOW()`;
    },
    async getUserPreferences(userId) {
      const [row] = await sql`SELECT preferences FROM user_preference WHERE user_id = ${userId}`;
      return row?.preferences ?? {};
    },
    async setUserPreferences(userId, preferences) {
      const [row] = await sql`
        INSERT INTO user_preference (user_id, preferences)
        VALUES (${userId}, ${sql.json(preferences)})
        ON CONFLICT (user_id) DO UPDATE SET preferences = EXCLUDED.preferences, updated_at = NOW()
        RETURNING preferences
      `;
      return row.preferences;
    },
    async getGuestLayout() {
      const [row] = await sql`SELECT cards FROM guest_dashboard_layout WHERE singleton = 1`;
      return row?.cards ?? [];
    },
    async setGuestLayout(cards) {
      await sql`
        INSERT INTO guest_dashboard_layout (singleton, cards) VALUES (1, ${sql.json(cards)})
        ON CONFLICT (singleton) DO UPDATE SET cards = EXCLUDED.cards, updated_at = NOW()
      `;
    },
    async getNotificationChannelStates(channelIds = []) {
      const requested = new Set(channelIds);
      const rows = await sql`SELECT channel_id, enabled FROM notification_channel_state`;
      return Object.fromEntries(rows
        .filter((row) => requested.size === 0 || requested.has(row.channel_id))
        .map((row) => [row.channel_id, row.enabled]));
    },
    async setNotificationChannelEnabled(channelId, enabled) {
      const [row] = await sql`
        INSERT INTO notification_channel_state (channel_id, enabled)
        VALUES (${channelId}, ${enabled})
        ON CONFLICT (channel_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = NOW()
        RETURNING channel_id, enabled
      `;
      return { channelId: row.channel_id, enabled: row.enabled };
    },
    async getLoginAttempt(attemptKey) {
      const [row] = await sql`
        SELECT failure_count, window_started_at, blocked_until
        FROM login_attempt WHERE attempt_key = ${attemptKey}
      `;
      if (!row) return null;
      return {
        failureCount: row.failure_count,
        windowStartedAt: row.window_started_at,
        blockedUntil: row.blocked_until
      };
    },
    async recordLoginFailure(attemptKey, { maximumAttempts = 5, windowMs = 900000 } = {}) {
      const now = new Date();
      const windowStart = new Date(now.getTime() - windowMs);
      const blockedUntil = new Date(now.getTime() + windowMs);
      const [row] = await sql`
        INSERT INTO login_attempt (attempt_key, failure_count, window_started_at, blocked_until, updated_at)
        VALUES (${attemptKey}, 1, ${now}, NULL, ${now})
        ON CONFLICT (attempt_key) DO UPDATE SET
          failure_count = CASE
            WHEN login_attempt.window_started_at < ${windowStart} THEN 1
            ELSE login_attempt.failure_count + 1
          END,
          window_started_at = CASE
            WHEN login_attempt.window_started_at < ${windowStart} THEN ${now}
            ELSE login_attempt.window_started_at
          END,
          blocked_until = CASE
            WHEN (CASE WHEN login_attempt.window_started_at < ${windowStart} THEN 1 ELSE login_attempt.failure_count + 1 END) >= ${maximumAttempts}
              THEN ${blockedUntil}
            ELSE NULL
          END,
          updated_at = ${now}
        RETURNING failure_count, blocked_until
      `;
      return {
        blocked: Boolean(row.blocked_until && row.blocked_until.getTime() > now.getTime()),
        retryAfterSeconds: row.blocked_until
          ? Math.max(1, Math.ceil((row.blocked_until.getTime() - now.getTime()) / 1000)) : 0
      };
    },
    async clearLoginAttempt(attemptKey) {
      await sql`DELETE FROM login_attempt WHERE attempt_key = ${attemptKey}`;
    },
    async recordAudit({ actor = "system", action, targetType = "", targetId = "", detail = {}, remoteAddress = "" }) {
      await sql`
        INSERT INTO audit_event (actor, action, target_type, target_id, detail, remote_address)
        VALUES (${String(actor).slice(0, 200)}, ${String(action).slice(0, 120)},
          ${String(targetType).slice(0, 80)}, ${String(targetId).slice(0, 240)},
          ${sql.json(detail)}, ${String(remoteAddress).slice(0, 120)})
      `;
    },
    async auditHistory({ limit = 100 } = {}) {
      const safeLimit = Math.min(500, Math.max(1, Number.parseInt(limit, 10) || 100));
      const rows = await sql`
        SELECT id, actor, action, target_type, target_id, detail, remote_address, occurred_at
        FROM audit_event ORDER BY occurred_at DESC LIMIT ${safeLimit}
      `;
      return rows.map((row) => ({
        id: row.id, actor: row.actor, action: row.action, targetType: row.target_type,
        targetId: row.target_id, detail: row.detail, remoteAddress: row.remote_address,
        occurredAt: row.occurred_at.toISOString()
      }));
    },
    async loginHistory({ filter = "all", limit = 50 } = {}) {
      const filters = {
        all: ["auth.login", "auth.login_failed", "auth.mfa_failed", "auth.oidc_login", "auth.oidc_failed"],
        local: ["auth.login", "auth.login_failed", "auth.mfa_failed"],
        oidc: ["auth.oidc_login", "auth.oidc_failed"],
        failed: ["auth.login_failed", "auth.mfa_failed", "auth.oidc_failed"]
      };
      const actions = Object.hasOwn(filters, filter) ? filters[filter] : filters.all;
      const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 50));
      const rows = await sql`
        SELECT event.actor, event.action, event.remote_address, event.occurred_at,
          COALESCE(event.detail->>'displayName', account.display_name, event.actor) AS display_name
        FROM audit_event event LEFT JOIN app_user account ON event.action = 'auth.oidc_login' AND account.username = event.actor
        WHERE event.action IN ${sql(actions)}
        ORDER BY event.occurred_at DESC, event.id DESC LIMIT ${safeLimit}
      `;
      return rows.map((row) => ({ actor: row.actor, displayName: row.display_name, action: row.action, remoteAddress: row.remote_address,
        occurredAt: row.occurred_at.toISOString() }));
    },
    async createAgentEnrollment({ tokenHash, name, expiresAt, createdBy }) {
      await sql`DELETE FROM agent_enrollment WHERE expires_at < NOW()`;
      await sql`
        INSERT INTO agent_enrollment (token_hash, name, expires_at, created_by)
        VALUES (${tokenHash}, ${name}, ${expiresAt}, ${createdBy})
      `;
    },
    async consumeAgentEnrollment({
      tokenHash, agentId, agentKey, credentialHash, protocolVersion, capabilities, metadata, now, provisionedEnrollment
    }) {
      return sql.begin(async (transaction) => {
        if (provisionedEnrollment) {
          await transaction`
            INSERT INTO agent_enrollment (token_hash, name, expires_at, created_by)
            VALUES (${tokenHash}, ${provisionedEnrollment.name}, ${provisionedEnrollment.expiresAt}, 'provisioning-token')
            ON CONFLICT (token_hash) DO NOTHING
          `;
        }
        const [enrollment] = await transaction`
          SELECT name FROM agent_enrollment
          WHERE token_hash = ${tokenHash} AND used_at IS NULL AND expires_at > ${now}
          FOR UPDATE
        `;
        if (!enrollment) return null;
        await transaction`UPDATE agent_enrollment SET used_at = ${now} WHERE token_hash = ${tokenHash}`;
        const [row] = await transaction`
          INSERT INTO agent_identity (id, name, agent_key, credential_hash, protocol_version, capabilities, metadata, last_seen_at)
          VALUES (${agentId}, ${enrollment.name}, ${agentKey}, ${credentialHash}, ${protocolVersion}, ${sql.json(capabilities)}, ${sql.json(metadata)}, ${now})
          RETURNING *
        `;
        return mapAgent(row);
      });
    },
    async findAgentByCredential(agentId, credentialHash) {
      const [row] = await sql`
        SELECT * FROM agent_identity
        WHERE id = ${agentId} AND credential_hash = ${credentialHash} AND active = TRUE
      `;
      return row ? mapAgent(row) : null;
    },
    async recordAgentHeartbeat({ agentId, agentKey, name, protocolVersion, capabilities, metadata, observedAt }) {
      const [row] = await sql`
        UPDATE agent_identity SET name = ${name}, protocol_version = ${protocolVersion}, capabilities = ${sql.json(capabilities)},
          metadata = ${sql.json(metadata)}, last_seen_at = ${observedAt},
          agent_key = COALESCE(agent_key, ${agentKey})
        WHERE id = ${agentId} AND active = TRUE
          AND (agent_key IS NULL OR agent_key = ${agentKey})
        RETURNING *
      `;
      return row ? mapAgent(row) : null;
    },
    async recordAgentCheckResults(agentId, results) {
      if (!results.length) return;
      await sql.begin(async (transaction) => {
        for (const result of results) {
          await transaction`
            INSERT INTO agent_check_result (agent_id, task_id, task_type, result, observed_at, received_at)
            VALUES (${agentId}, ${result.id}, ${result.type}, ${sql.json(result.payload)}, ${result.observedAt}, NOW())
            ON CONFLICT (agent_id, task_id) DO UPDATE SET
              task_type = EXCLUDED.task_type, result = EXCLUDED.result,
              observed_at = EXCLUDED.observed_at, received_at = NOW()
          `;
        }
      });
    },
    async listAgentCheckResults() {
      const rows = await sql`
        SELECT r.task_id, r.task_type, r.result, r.observed_at, r.received_at,
          a.agent_key, a.active, a.last_seen_at
        FROM agent_identity a
        LEFT JOIN agent_check_result r ON r.agent_id = a.id
        WHERE a.agent_key IS NOT NULL
      `;
      return rows.map((row) => ({
        taskId: row.task_id, taskType: row.task_type, result: row.result,
        observedAt: row.observed_at?.toISOString() ?? null, receivedAt: row.received_at?.toISOString() ?? null,
        agentKey: row.agent_key, active: row.active,
        lastSeenAt: row.last_seen_at?.toISOString() ?? null
      }));
    },
    async listAgents() {
      const rows = await sql`SELECT * FROM agent_identity ORDER BY name, enrolled_at`;
      return rows.map(mapAgent);
    },
    async requestAgentCredentialRotation(agentId) {
      const [row] = await sql`
        UPDATE agent_identity SET rotation_requested_at = NOW(), pending_credential_hash = NULL,
          rotation_staged_at = NULL
        WHERE id = ${agentId} AND active = TRUE RETURNING *
      `;
      return row ? mapAgent(row) : null;
    },
    async stageAgentCredentialRotation(agentId, credentialHash) {
      const [row] = await sql`
        UPDATE agent_identity SET pending_credential_hash = ${credentialHash}, rotation_staged_at = NOW()
        WHERE id = ${agentId} AND active = TRUE AND rotation_requested_at IS NOT NULL RETURNING *
      `;
      return row ? mapAgent(row) : null;
    },
    async confirmAgentCredentialRotation(agentId, credentialHash) {
      const [promoted] = await sql`
        UPDATE agent_identity SET credential_hash = pending_credential_hash, pending_credential_hash = NULL,
          credential_rotated_at = NOW(), rotation_requested_at = NULL, rotation_staged_at = NULL
        WHERE id = ${agentId} AND active = TRUE AND pending_credential_hash = ${credentialHash}
        RETURNING *
      `;
      if (promoted) return mapAgent(promoted);
      const [current] = await sql`
        SELECT * FROM agent_identity
        WHERE id = ${agentId} AND active = TRUE AND credential_hash = ${credentialHash}
          AND pending_credential_hash IS NULL
      `;
      return current ? mapAgent(current) : null;
    },
    async revokeAgent(agentId) {
      const rows = await sql`
        UPDATE agent_identity SET active = FALSE, revoked_at = NOW()
        WHERE id = ${agentId} AND active = TRUE RETURNING id
      `;
      return rows.length > 0;
    },
    async deleteAgent(agentId) {
      const rows = await sql`DELETE FROM agent_identity WHERE id = ${agentId} AND active = FALSE RETURNING id`;
      return rows.length > 0;
    },
    async currentTargetStatuses(targetType, targetIds = []) {
      if (!targetIds.length) return {};
      const rows = await sql`
        SELECT target_id, status FROM status_target_state
        WHERE target_type = ${targetType} AND target_id IN ${sql(targetIds)}
      `;
      return Object.fromEntries(rows.map((row) => [row.target_id, row.status]));
    },
    async enqueueNotification({ dedupeKey, channelId, payload }) {
      const rows = await sql`
        INSERT INTO notification_outbox (dedupe_key, channel_id, payload)
        VALUES (${dedupeKey}, ${channelId}, ${sql.json(payload)})
        ON CONFLICT (dedupe_key) DO NOTHING RETURNING id
      `;
      return rows.length > 0;
    },
    async pendingNotifications({ limit = 20 } = {}) {
      const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
      const rows = await sql`
        SELECT id, channel_id, payload, attempts FROM notification_outbox
        WHERE state = 'pending' AND next_attempt_at <= NOW()
        ORDER BY created_at LIMIT ${safeLimit}
      `;
      return rows.map((row) => ({ id: row.id, channelId: row.channel_id, payload: row.payload, attempts: row.attempts }));
    },
    async cancelPendingNotifications(targetType, targetId, status = "down") {
      await sql`
        UPDATE notification_outbox SET state = 'cancelled', last_error = 'Cancelled after target recovery'
        WHERE state = 'pending'
          AND payload->'event'->>'targetType' = ${targetType}
          AND payload->'event'->>'targetId' = ${targetId}
          AND payload->'event'->>'status' = ${status}
      `;
    },
    async markNotificationDelivered(id) {
      await sql`
        UPDATE notification_outbox SET state = 'delivered', delivered_at = NOW(),
          attempts = attempts + 1, last_error = '' WHERE id = ${id}
      `;
    },
    async markNotificationCancelled(id, reason = "Channel unavailable") {
      await sql`
        UPDATE notification_outbox SET state = 'cancelled', last_error = ${String(reason).slice(0, 1000)}
        WHERE id = ${id}
      `;
    },
    async markNotificationFailed(id, error, { maximumAttempts = 6 } = {}) {
      const [row] = await sql`SELECT attempts FROM notification_outbox WHERE id = ${id}`;
      if (!row) return;
      const attempts = row.attempts + 1;
      const delaySeconds = Math.min(3600, 15 * (2 ** Math.min(attempts - 1, 8)));
      await sql`
        UPDATE notification_outbox SET
          state = ${attempts >= maximumAttempts ? "failed" : "pending"},
          attempts = ${attempts}, last_error = ${String(error).slice(0, 1000)},
          next_attempt_at = NOW() + (${delaySeconds} * INTERVAL '1 second')
        WHERE id = ${id}
      `;
    },
    async notificationHistory({ limit = 50 } = {}) {
      const safeLimit = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));
      const rows = await sql`
        SELECT id, channel_id, payload, state, attempts, last_error, created_at, delivered_at
        FROM notification_outbox ORDER BY created_at DESC LIMIT ${safeLimit}
      `;
      return rows.map((row) => ({
        id: row.id, channelId: row.channel_id, event: row.payload?.event ?? {}, state: row.state,
        attempts: row.attempts, lastError: row.last_error, createdAt: row.created_at.toISOString(),
        deliveredAt: row.delivered_at?.toISOString() ?? null
      }));
    },
    async activeMaintenance(targetType, targetId, at = new Date()) {
      const [row] = await sql`
        SELECT EXISTS(SELECT 1 FROM maintenance_window
          WHERE target_type = ${targetType} AND target_id = ${targetId}
            AND starts_at <= ${at} AND ends_at > ${at}) AS active
      `;
      return row.active;
    },
    async listMaintenanceWindows({ activeOnly = false } = {}) {
      const rows = activeOnly
        ? await sql`SELECT * FROM maintenance_window WHERE ends_at > NOW() ORDER BY starts_at`
        : await sql`SELECT * FROM maintenance_window ORDER BY starts_at DESC LIMIT 200`;
      return rows.map((row) => ({
        id: row.id, targetType: row.target_type, targetId: row.target_id, reason: row.reason,
        startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString(),
        createdBy: row.created_by, createdAt: row.created_at.toISOString()
      }));
    },
    async createMaintenanceWindow({ targetType, targetId, reason = "", startsAt = new Date(), endsAt, createdBy }) {
      const [row] = await sql`
        INSERT INTO maintenance_window (target_type, target_id, reason, starts_at, ends_at, created_by)
        VALUES (${targetType}, ${targetId}, ${reason}, ${startsAt}, ${endsAt}, ${createdBy})
        RETURNING id
      `;
      return row.id;
    },
    async deleteMaintenanceWindow(id) {
      const rows = await sql`DELETE FROM maintenance_window WHERE id = ${id} RETURNING id`;
      return rows.length > 0;
    },
    async resetAdminAccount({ username, displayName, passwordHash, resetMfa = false }) {
      return sql.begin(async (transaction) => {
        const [row] = await transaction`
          INSERT INTO app_user (username, display_name, password_hash, role, active)
          VALUES (${username}, ${displayName}, ${passwordHash}, 'admin', TRUE)
          ON CONFLICT (username) DO UPDATE SET display_name = EXCLUDED.display_name,
            password_hash = EXCLUDED.password_hash, role = 'admin', active = TRUE, updated_at = NOW()
            WHERE app_user.oidc_issuer IS NULL
          RETURNING id, username
        `;
        if (!row) throw new Error("Für die lokale Wiederherstellung ist ein lokaler Benutzername erforderlich.");
        if (resetMfa) await transaction`UPDATE app_user SET mfa_secret = NULL, mfa_last_step = NULL,
          mfa_recovery_hashes = '[]'::jsonb WHERE id = ${row.id}`;
        await transaction`DELETE FROM user_session WHERE user_id = ${row.id}`;
        return row;
      });
    },
    async close() {
      await statusWriteQueue.catch(() => {});
      await sql.end({ timeout: 5 });
    }
  };
}
