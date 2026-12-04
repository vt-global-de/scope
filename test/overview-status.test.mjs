import assert from "node:assert/strict";
import test from "node:test";
import { filterOverviewRows, overviewChannelStatus, overviewProbeStatus, summarizeOverview } from "../public/overview-status.mjs";

test("the reachability count and problem list distinguish TLS from a service outage", () => {
  const rows = [
    { status: "pending" },
    { status: "up", checks: [{ status: "down" }, { status: "down" }] },
    { status: "down" }
  ];
  assert.deepEqual(summarizeOverview(rows), {
    counts: { up: 1, down: 1, pending: 1, paused: 0, disabled: 0 }, problems: 2, pendingTargets: 1, status: "down"
  });
  assert.deepEqual(filterOverviewRows(rows, "problems"), [rows[1], rows[2]]);
  assert.deepEqual(filterOverviewRows(rows, "all"), [rows[1], rows[2], rows[0]]);
});

test("missing and pending agent results are not outages", () => {
  assert.equal(overviewProbeStatus(undefined), "pending");
  assert.equal(overviewProbeStatus("pending"), "pending");
  const rows = [{ status: "up", checks: [{ status: "pending" }, { status: "pending" }] }];
  assert.equal(summarizeOverview(rows).status, "pending");
  assert.equal(summarizeOverview(rows).pendingTargets, 1);
  assert.deepEqual(filterOverviewRows(rows, "problems"), []);
});

test("pausing or disabling a channel does not make it an incident or count it as ready", () => {
  const rows = [
    { enabled: true, ready: true },
    { enabled: true, ready: true, deliveryEnabled: false },
    { enabled: true, ready: false },
    { enabled: false }
  ].map((channel) => ({ status: overviewChannelStatus(channel) }));
  assert.deepEqual(summarizeOverview(rows).counts, { up: 1, down: 1, pending: 0, paused: 1, disabled: 1 });
  assert.deepEqual(filterOverviewRows(rows, "problems"), [rows[2]]);
});
