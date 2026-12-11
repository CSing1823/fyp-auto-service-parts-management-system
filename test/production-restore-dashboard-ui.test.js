"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
// backup-recovery.html no longer embeds the Phase 6.3.6 production panel or loads these scripts;
// the page uses scripts/restore-atlas.js instead. These tests cover the retained modules directly.
const { createMonitor, restoreCredentials, OPERATION_ID } = require("../public/js/production-restore-monitor");
const { handoff, previewRows, progress } = require("../public/js/production-restore-view");

const OPERATION = "12345678-1234-1234-1234-123456789012";
const ARCHIVE = "fyp_db_backup_2026-12-01_173443.archive.gz";
const DIGEST = "a".repeat(64);
const TOKEN = "read-only.token";
const response = (data, status = 200) => ({ ok: status < 300, status, json: async () => data });

function currentPlan(overrides = {}) {
  const base = {
    operationId: OPERATION, epoch: 4, mode: "MAINTENANCE", handoffReady: true,
    preview: {
      epoch: 4, destination: "fyp_db", action: "restore-production", planDigest: DIGEST,
      archive: { filename: ARCHIVE, sha256: DIGEST },
      collections: [{ name: "Customers", action: "replace", count: 0 }, { name: "InventoryUsage", action: "preserve-scope" }],
      excluded: [{ name: "staffUsers", classification: "preserve" }]
    },
    ...overrides
  };
  return base;
}

test("monitor reconnects from tab storage while keeping the bearer out of the URL and rejecting duplicate polls", async () => {
  const storage = new Map();
  const tab = { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) };
  const requests = [];
  const states = [];
  let offline = false;
  let refused = false;
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    if (offline) throw new Error("offline");
    return refused ? response({}, 401) : response(currentPlan());
  };
  const monitor = createMonitor({ fetchImpl, storage: tab, onState: (value) => states.push(value.kind) });
  assert.equal(monitor.connect({ operationId: OPERATION, token: TOKEN }), true);
  assert.equal(monitor.connect({ operationId: OPERATION, token: TOKEN }), false);
  assert.equal(await monitor.refresh(), false);
  await new Promise(setImmediate);
  assert.deepEqual(restoreCredentials(tab), { operationId: OPERATION, token: TOKEN });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.endsWith(OPERATION), true);
  assert.equal(requests[0].url.includes(TOKEN), false);
  assert.equal(requests[0].options.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(requests[0].options.credentials, "omit");
  assert.equal(requests[0].options.redirect, "error");
  monitor.dispose();

  const reopened = createMonitor({ fetchImpl, storage: tab, onState: (value) => states.push(value.kind) });
  offline = true;
  reopened.connect(restoreCredentials(tab));
  await new Promise(setImmediate);
  assert.equal(states.at(-1), "offline");
  offline = false;
  assert.equal(await reopened.refresh(), true);
  refused = true;
  assert.equal(await reopened.refresh(), false);
  assert.equal(states.at(-1), "denied");
  assert.equal(restoreCredentials(tab), null);
});

test("CLI handoff is scoped to the current approved preview and distinguishes explicit empty recovery", () => {
  const data = currentPlan();
  assert.deepEqual(handoff(data, OPERATION_ID), {
    phrase: `RESTORE PRODUCTION fyp_db ${OPERATION}`,
    command: `node scripts/production-restore.js execute-plan ${ARCHIVE} ${DIGEST}`
  });
  assert.equal(handoff(currentPlan({ epoch: 5 }), OPERATION_ID), null);
  assert.equal(handoff(currentPlan({ job: { epoch: 4 } }), OPERATION_ID), null);
  assert.equal(handoff(currentPlan({ handoffReady: false }), OPERATION_ID), null);
  assert.equal(handoff(currentPlan({ preview: { ...data.preview, archive: { filename: `${ARCHIVE};bad`, sha256: DIGEST } } }), OPERATION_ID), null);
  const recovery = currentPlan({ preview: { ...data.preview, action: "recover-production" } });
  assert.equal(handoff(recovery, OPERATION_ID).command, `node scripts/production-restore.js recover-plan ${DIGEST}`);
  const rows = previewRows(data.preview);
  assert.equal(rows[0][2], "0");
  assert.match(rows[1][1], /outside recovery scope/);
  assert.match(rows[2][1], /Preserve current records/);
  assert.match(progress(currentPlan({ mode: "RECOVERY_REQUIRED", failedStage: "delete:Customers" })).recovery, /Customers/);
  assert.match(progress(data).sms, /manual retries/);
});
