export function overviewProbeStatus(status) {
  if (status === "up") return "up";
  if (status === "down" || status === "unsupported") return "down";
  return "pending";
}

export function overviewChannelStatus(channel) {
  if (!channel.enabled) return "disabled";
  if (channel.deliveryEnabled === false) return "paused";
  return channel.ready ? "up" : "down";
}

export function summarizeOverview(rows) {
  const counts = { up: 0, down: 0, pending: 0, paused: 0, disabled: 0 };
  let problems = 0;
  let pendingTargets = 0;
  for (const row of rows) {
    counts[row.status] += 1;
    if (overviewRowHasProblem(row)) problems += 1;
    if (row.status === "pending" || hasPendingCheck(row)) pendingTargets += 1;
  }
  const status = problems ? "down" : pendingTargets ? "pending" : counts.up ? "up" : "";
  return { counts, problems, pendingTargets, status };
}

function hasPendingCheck(row) {
  return row.checks?.some((check) => check.status === "pending") ?? false;
}

function overviewRowHasProblem(row) {
  return row.status === "down" || (row.checks?.some((check) => check.status === "down") ?? false);
}

export function filterOverviewRows(rows, filter) {
  const priority = (row) => overviewRowHasProblem(row) ? 0 : row.status === "pending" || hasPendingCheck(row) ? 1 : 2;
  return rows.filter((row) => filter !== "problems" || overviewRowHasProblem(row))
    .sort((a, b) => priority(a) - priority(b));
}
