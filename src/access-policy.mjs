const operatorPermissions = Object.freeze([
  "remote.connect", "discovery.review", "diagnostics.run", "agents.view", "agents.manage",
  "notifications.manage", "notifications.test", "maintenance.manage"
]);

export function validateAccessPolicy(policy, authenticate) {
  if (policy === undefined) return;
  if (authenticate !== true) throw new Error("authorization benötigt authenticate: true.");
  if (!policy || typeof policy !== "object" || Array.isArray(policy) || Object.keys(policy).some((key) => key !== "operator")) {
    throw new Error("authorization unterstützt nur die Konfiguration der Operator-Rolle.");
  }
  if (!Object.hasOwn(policy, "operator")) return;
  if (!Array.isArray(policy.operator) || policy.operator.some((permission) => !operatorPermissions.includes(permission))
    || new Set(policy.operator).size !== policy.operator.length) {
    throw new Error("authorization.operator muss eine Liste eindeutiger, gültiger Berechtigungen sein.");
  }
}

export function effectivePermissions(inventory, user, remoteAccessRole = "operator") {
  if (inventory.authenticate !== true) return [];
  if (user?.role === "admin") return [...operatorPermissions, "admin.manage", "discovery.export", "audit.read"];
  if (user?.role !== "operator") return [];
  const permissions = new Set(inventory.authorization?.operator ?? ["remote.connect"]);
  if (remoteAccessRole === "admin") permissions.delete("remote.connect");
  if (permissions.has("agents.manage")) permissions.add("agents.view");
  return [...permissions];
}
