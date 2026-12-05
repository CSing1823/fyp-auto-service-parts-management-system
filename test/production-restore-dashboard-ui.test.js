"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createMonitor, restoreCredentials, OPERATION_ID } = require("../public/js/production-restore-monitor");
const { handoff, previewRows, progress } = require("../public/js/production-restore-view");

const OPERATION = "12345678-1234-1234-1234-123456789012";
const ARCHIVE = "fyp_db_backup_2026-12-01_173443.archive.gz";
const DIGEST = "a".repeat(64);
const TOKEN = "read-only.token";
const read = (filename) => readFileSync(path.join(__dirname, "..", "public", filename), "utf8");
const response = (data, status = 200) => ({ ok: status < 300, status, json: async () => data });

function dashboard(mode = "", { availability = () => response({ enabled: true }) } = {}) {
  function element() {
    return {
      hidden: true, value: "", textContent: "", children: [], listeners: {},
      appendChild(child) { this.children.push(child); },
      replaceChildren(...children) { this.children = children; },
      addEventListener(name, handler) { this.listeners[name] = handler; },
      setAttribute(name, value) { this[name] = value; },
      focus() {},
    };
  }
  const nodes = new Map([...read("backup-recovery.html").matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, element()]));
  nodes.get("restoreDestination").value = "local";
  const requests = [];
  const copied = [];
  const window = {
    location: { hostname: "example.test", search: mode },
    document: { getElementById: (id) => nodes.get(id) || null, createElement: element },
    fetch: async (url, options) => {
      requests.push({ url, options });
      return url.endsWith("/availability") ? availability() : response({});
    },
    navigator: { clipboard: { writeText: async (text) => { copied.push(text); } } },
    addEventListener() {},
    setInterval: () => 1,
    clearInterval() {}
  };
  const context = vm.createContext({ window, URLSearchParams, AbortController });
  for (const file of ["production-restore-monitor", "production-restore-view", "production-restore-dashboard", "backup-recovery"]) {
    vm.runInContext(read(`js/${file}.js`), context);
  }
  return { nodes, requests, window, copied };
}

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

test("production preparation waits for the paired Agent's Verified list and explicitly copies only the prepared archive", async () => {
  const { nodes, requests, window, copied } = dashboard();
  assert.equal(nodes.get("localRestorePanel").hidden, false);
  assert.equal(nodes.get("productionRestorePanel").hidden, true);
  assert.equal(requests.length, 0);
  nodes.get("restoreDestination").value = "production";
  nodes.get("restoreDestination").listeners.change();
  await new Promise(setImmediate);
  assert.equal(nodes.get("productionRestorePanel").hidden, false);
  assert.equal(nodes.get("localRestorePanel").hidden, true);
  assert.equal(requests[0].options.method, "GET");
  const archive = nodes.get("productionArchiveSelect");
  const prepare = nodes.get("productionPrepare");
  const reason = nodes.get("productionPrepareReason");
  const copyPlan = nodes.get("productionCopyPlanCommand");
  const command = nodes.get("productionPlanCommand");
  const handoffPanel = nodes.get("productionPrepareHandoff");
  const setArchiveState = window.ProductionRestoreDashboard.setArchiveState;
  assert.equal(prepare.disabled, true);
  assert.match(reason.textContent, /Pair the Local Backup Agent/);
  setArchiveState({ paired: true, status: "loading", items: [] });
  assert.equal(prepare.disabled, true);
  assert.match(reason.textContent, /Waiting for the Agent/);
  setArchiveState({ paired: true, status: "unavailable", items: [] });
  assert.equal(prepare.disabled, true);
  assert.match(reason.textContent, /could not load/);
  setArchiveState({ paired: true, status: "ready", items: [] });
  assert.equal(prepare.disabled, true);
  assert.match(reason.textContent, /no eligible Verified archives/);
  setArchiveState({ paired: true, status: "ready", items: [
    { archive: ARCHIVE, verified: true }, { archive: "unsafe.ps1", verified: true }, { archive: "excluded", verified: false }
  ] });
  assert.deepEqual(archive.children.map((option) => option.value), ["", ARCHIVE]);
  assert.equal(prepare.disabled, true);
  assert.match(reason.textContent, /Select a Verified archive/);
  archive.value = ARCHIVE;
  archive.listeners.change();
  assert.equal(prepare.disabled, false);
  assert.equal(handoffPanel.hidden, true);
  assert.equal(command.textContent, "");
  prepare.listeners.click();
  assert.equal(handoffPanel.hidden, false);
  assert.equal(command.textContent, `node scripts/production-restore.js publish-plan ${ARCHIVE}`);
  assert.deepEqual(copied, []);
  await copyPlan.listeners.click();
  assert.deepEqual(copied, [command.textContent]);
  setArchiveState({ paired: false, status: "ready", items: [{ archive: ARCHIVE, verified: true }] });
  assert.equal(prepare.disabled, true);
  assert.equal(handoffPanel.hidden, true);
  assert.equal(command.textContent, "");
  await copyPlan.listeners.click();
  assert.equal(copied.length, 1);
  assert.equal(requests.length, 1);
});

test("production preparation stays disabled unless dashboard availability is explicitly enabled", async () => {
  for (const [availability, matcher] of [
    [() => response({ enabled: false, reason: "disabled" }), /recovery is disabled/],
    [() => response({ enabled: false, reason: "configuration-required" }), /configuration is incomplete/],
    [() => response({}, 503), /availability could not be confirmed/],
    [() => response({ enabled: "true" }), /availability could not be confirmed/]
  ]) {
    const { nodes, window } = dashboard("", { availability });
    nodes.get("restoreDestination").value = "production";
    nodes.get("restoreDestination").listeners.change();
    assert.match(nodes.get("productionPrepareReason").textContent, /Checking production/);
    await new Promise(setImmediate);
    window.ProductionRestoreDashboard.setArchiveState({
      paired: true, status: "ready", items: [{ archive: ARCHIVE, verified: true }]
    });
    nodes.get("productionArchiveSelect").value = ARCHIVE;
    nodes.get("productionArchiveSelect").listeners.change();
    assert.equal(nodes.get("productionPrepare").disabled, true);
    assert.match(nodes.get("productionPrepareReason").textContent, matcher);
  }
});

test("monitor mode keeps the privileged dashboard hidden and reveals only token entry", async () => {
  const { nodes, requests } = dashboard("?production-monitor=1");
  await new Promise(setImmediate);
  assert.equal(nodes.get("backupRecoveryRoot").hidden, true);
  assert.equal(nodes.get("productionRestoreMonitorRoot").hidden, false);
  assert.equal(nodes.get("productionMonitorControls").hidden, false);
  assert.equal(nodes.get("productionOperationSummary").hidden, true);
  assert.equal(nodes.get("productionRestoreMonitorSlot").children[0], nodes.get("productionRestorePanel"));
  assert.equal(requests.every(({ url }) => url.endsWith("/availability")), true);
});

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
