"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRestorePanel, FIXED_TARGET, CONFIRMATION, confirmationFor } = require("../public/js/backup-recovery.js");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

test("Backup & Recovery requires its separate privileged session, not normal staff auth", () => {
  const js = read("public/js/backup-recovery.js");
  const html = read("public/backup-recovery.html");
  assert.match(js, /api\/privileged-access\/session/);
  assert.match(js, /result\.authorized === true/);
  assert.match(js, /global\.location\.replace\("privileged-login\.html"\)/);
  assert.doesNotMatch(html, /js\/auth\.js|requireAuth\(\)|logoutUser/);
  assert.match(html, /End Privileged Session/i);
  assert.match(js, /logoutButton\.disabled = true/);
  assert.match(js, /api\/privileged-access\/logout/);
});

test("Backup & Recovery header and history table use the dark branded treatment", () => {
  const html = read("public/backup-recovery.html");
  const css = read("public/css/backup-recovery.css");
  const js = read("public/js/backup-recovery.js");
  assert.match(html, /class="backup-brand-icon"[\s\S]*?<svg/);
  assert.match(html, /class="btn backup-main-login-button"/);
  assert.match(html, /class="btn backup-end-session-button"/);
  for (const label of ["Backup Date &amp; Time", "Archive Name", "Archive Size", "Validation Result", "Status"]) {
    assert.equal(html.includes(label), true);
  }
  assert.match(css, /--bs-table-bg:\s*transparent/);
  assert.match(css, /\.backup-history-table thead th/);
  assert.match(css, /\.history-status\.is-verified/);
  assert.match(css, /\.history-status\.is-failed/);
  assert.match(css, /overflow-x:\s*auto/);
  assert.match(js, /history-status " \+/);
  assert.match(css, /\.history-status\.is-removed/);
  assert.match(js, /item\.removedByRetention === true/);
  assert.match(js, /"Removed by retention"/);
});

test("Login Page routes Backup & Recovery through the separate privileged sign-in", () => {
  const login = read("public/login.html");
  const privileged = read("public/privileged-login.html");
  assert.match(login, /href="privileged-login\.html"/);
  assert.match(privileged, /id="privilegedCredentialsForm"/);
  assert.match(privileged, /id="privilegedOtpForm"/);
});

test("dashboard business navigation remains and normal dashboard has no backup module entry or panel", () => {
  const dashboard = read("public/dashboard.html");
  const dashboardScript = read("public/js/dashboard.js");
  for (const [href, label] of [
    ["home.html", "Home"],
    ["dashboard.html", "Dashboard"],
    ["customers.html", "Customers"],
    ["vehicles.html", "Vehicles & Services"],
    ["enquiries.html", "Customer Enquiries"],
    ["reminders.html", "Service Reminders"],
    ["inventory.html", "Inventory Usage"]
  ]) {
    assert.match(dashboard, new RegExp(`href="${href}"[\\s\\S]*?<span>${label.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}</span>`));
  }
  assert.doesNotMatch(dashboard, /backup-recovery\.html|localBackupAdminRow|Local Database Backup/);
  assert.doesNotMatch(dashboardScript, /backupRecoveryNavLink|initializeLocalBackupDashboard/);
});

test("Backup & Recovery requests a privileged operation ticket for the existing pairing flow", () => {
  const js = read("public/js/backup-recovery.js");
  assert.match(js, /api\/privileged-access\/operation-ticket/);
  assert.match(js, /getOperationTicket: async \(\{ method, path \}\)/);
  assert.match(js, /api\/local-backup\/pairing-ticket/);
});

test("backup action has Yes/No confirmation and restore retains target, phrase and final confirmation", () => {
  const html = read("public/backup-recovery.html");
  const js = read("public/js/backup-recovery.js");
  const controller = read("public/js/local-backup-dashboard.js");
  assert.match(html, /id="backupConfirmationDialog"/);
  assert.match(html, />No<|>No<\/button>/);
  assert.match(html, />Yes, create backup<\/button>/);
  assert.match(js, /confirmation\.showModal\(\)/);
  assert.match(js, /confirmBackupCreation/);
  assert.match(html, /value="fyp_restore_test" readonly/);
  assert.match(html, /id="restoreTargetConfirm" type="checkbox"/);
  assert.match(html, /RESTORE fyp_restore_test/);
  assert.match(html, /Production Atlas restoration is not available/);
  assert.match(html, /id="restoreConfirmationDialog"/);
  assert.match(html, /id="restoreResultDialog"/);
  assert.doesNotMatch(js, /global\.confirm\(`This replaces matching collections in local/);
  assert.match(controller, /confirmTarget !== fixedTarget/);
  assert.match(controller, /confirmRestore !== phrase/);
});

function mountRestorePanel(t) {
  class Element extends EventTarget {
    constructor() {
      super();
      this.children = [];
      this.value = "";
      this.textContent = "";
      this.openCount = 0;
    }
    replaceChildren() { this.children = []; this.value = ""; }
    appendChild(child) { this.children.push(child); }
    showModal() { this.open = true; this.openCount++; }
    close() { this.open = false; this.dispatchEvent(new Event("close")); }
    focus() { this.focused = true; }
    fire(name) { this.dispatchEvent(new Event(name)); }
  }
  const archive = "fyp_db_backup_2026-12-03_232325.archive.gz";
  const elements = new Map();
  const node = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const state = {
    paired: true, restoreStatus: "ready", restoreEligibility: "ready",
    restoreEligible: [{ archive, verified: true, collectionCount: 13,
      productionReplace: ["Customers", "InventoryUsage", "Vehicles&Services", "customerEnquiries", "privilegedStaffAccounts", "staffUsers"],
      productionSkipped: ["localBackupPairingTickets", "passwordResetOtps", "privilegedAccessChallenges", "privilegedAccessOperationTickets",
        "privilegedAccessSessions", "privilegedPasswordResetChallenges", "staffSessions"] }],
    restoreHistory: [], restoreSubmission: null, restore: null
  };
  const submitted = [];
  const submission = { restoreId: "restore-one", archive, target: FIXED_TARGET };
  const controller = {
    snapshot: () => state,
    runRestore(form) {
      submitted.push(form);
      render({ restoreSubmission: { ...submission, status: "submitting" } });
    },
    dismissRestoreResult(id) {
      if (state.restoreSubmission?.restoreId === id) render({ restoreSubmission: null });
    }
  };
  const previousDashboard = global.LocalBackupDashboard;
  global.LocalBackupDashboard = { formatTimestamp: (value) => value || "Unknown time" };
  t.after(() => { global.LocalBackupDashboard = previousDashboard; });
  const panel = createRestorePanel({ getElementById: node, createElement: () => new Element() }, controller);
  const render = (patch = {}) => panel.render(Object.assign(state, patch));
  node("restoreDestination").value = "local";
  render();
  const fill = () => {
    node("restoreArchiveSelect").value = archive;
    node("restoreTargetConfirm").checked = true;
    node("restoreConfirmationPhrase").value = CONFIRMATION;
    node("restoreConfirmationPhrase").fire("input");
  };
  return { archive, node, submitted, submission, render, fill };
}

test("Local Restore custom confirmation cancels without sending and starts visible feedback once", (t) => {
  const { archive, node, submitted, submission, render, fill } = mountRestorePanel(t);
  const button = node("runRestoreButton");
  assert.equal(button.disabled, true);
  fill();
  assert.equal(button.disabled, false);
  button.fire("click");
  assert.equal(node("restoreConfirmationDialog").open, true);
  assert.equal(node("restoreConfirmArchive").textContent, archive);
  node("cancelLocalRestore").fire("click");
  assert.equal(node("restoreConfirmationDialog").open, false);
  assert.equal(submitted.length, 0);
  button.fire("click");
  node("confirmLocalRestore").fire("click");
  node("confirmLocalRestore").fire("click");
  assert.deepEqual(submitted, [{ archive, target: FIXED_TARGET, confirmTarget: FIXED_TARGET, confirmRestore: CONFIRMATION }]);
  assert.equal(node("restoreExecutionStatus").textContent, "Submitting");
  assert.equal(node("restoreExecutionSpinner").hidden, false);
  assert.equal(button.disabled, true);
  render({ restoreSubmission: { ...submission, status: "running" } });
  assert.equal(node("restoreExecutionStatus").textContent, "Running");
  assert.equal(node("restoreResultDialog").openCount, 0);
});

for (const status of ["completed", "failed"]) {
  test(`Local Restore ${status} result appears once and dismissal requires a fresh confirmation`, (t) => {
    const { node, submission, render, fill } = mountRestorePanel(t);
    const result = { ...submission, status, durationMs: 1200,
      errorCategory: status === "failed" ? "restore_process_start_failed" : null };
    render({ restore: result, restoreHistory: [result] });
    assert.equal(node("restoreResultDialog").openCount, 0);
    assert.equal(node("restoreHistoryRows").children.length, 1);
    fill();
    render({ restoreSubmission: result });
    assert.equal(node("restoreResultDialog").openCount, 1);
    assert.equal(node("restoreResultStatus").textContent.toLowerCase(), status);
    assert.equal(node("restoreResultDuration").textContent, "1 s");
    assert.match(node("restoreResultMessage").textContent, status === "failed" ? /could not start/ : /confirmed/);
    assert.equal(node("restoreTargetConfirm").checked, false);
    assert.equal(node("restoreConfirmationPhrase").value, "");
    node("closeRestoreResult").fire("click");
    render();
    assert.equal(node("restoreResultDialog").openCount, 1);
    assert.equal(node("restoreDestination").value, "local");
    assert.equal(node("restoreArchiveSelect").value, "");
    assert.equal(node("restoreExecutionStatus").textContent, "Ready");
    assert.equal(node("runRestoreButton").disabled, true);
    assert.equal(node("restoreHistoryRows").children.length, 1);
    fill();
    assert.equal(node("runRestoreButton").disabled, false);
  });
}

test("dismissed uncertainty keeps Local Restore locked until that operation is reconciled", (t) => {
  const { node, submission, render, fill } = mountRestorePanel(t);
  const result = { ...submission, status: "unknown", errorCategory: "private diagnostic must not render" };
  fill();
  render({ restoreSubmission: result });
  assert.equal(node("restoreResultDialog").openCount, 1);
  assert.equal(node("restoreResultStatus").textContent, "Outcome uncertain");
  assert.doesNotMatch(node("restoreResultMessage").textContent, /private diagnostic/);
  node("closeRestoreResult").fire("click");
  render();
  assert.equal(node("restoreResultDialog").openCount, 1);
  assert.equal(node("restoreTargetConfirm").checked, true);
  assert.equal(node("runRestoreButton").disabled, true);
  render({ restoreSubmission: { ...result, status: "failed" } });
  assert.equal(node("restoreResultDialog").openCount, 1);
  assert.equal(node("restoreTargetConfirm").checked, false);
  assert.equal(node("restoreArchiveSelect").value, "");
  assert.equal(node("runRestoreButton").disabled, true);
  render({ restore: result });
  fill();
  assert.equal(node("restoreResultDialog").openCount, 1);
  assert.equal(node("runRestoreButton").disabled, true);
});

test("restore page offers three destinations and no longer embeds the Phase 6.3.6 production panel", () => {
  const html = read("public/backup-recovery.html");
  assert.match(html, /<option value="local">Local Test Database · fyp_restore_test<\/option>/);
  assert.match(html, /<option value="drill">Atlas Drill · fyp_db_restore_drill<\/option>/);
  assert.match(html, /<option value="production">Production MongoDB Atlas · fyp_db<\/option>/);
  assert.doesNotMatch(html, /productionRestorePanel|productionRestoreMonitorRoot/);
  assert.doesNotMatch(html, /production-restore-(monitor|view|dashboard)\.js/);
  for (const file of ["production-restore-monitor", "production-restore-view", "production-restore-dashboard"]) {
    assert.equal(fs.existsSync(path.join(__dirname, "..", "public", "js", `${file}.js`)), true, `${file}.js stays in the repo`);
  }
});

test("each destination requires its own exact confirmation phrase", () => {
  const archive = "fyp_db_backup_2026-12-03_232325.archive.gz";
  assert.equal(confirmationFor("local", archive), "RESTORE fyp_restore_test");
  assert.equal(confirmationFor("drill", archive), `RESTORE fyp_db_restore_drill ${archive}`);
  assert.equal(confirmationFor("production", archive), `RESTORE fyp_db ${archive}`);
  assert.equal(confirmationFor("atlas-anything", archive), null);
});

for (const [value, target, title] of [["drill", "fyp_db_restore_drill", "Confirm Atlas Drill Restore"], ["production", "fyp_db", "Confirm Production MongoDB Atlas Restore"]]) {
  test(`${value} destination switches texts, requires its phrase and submits the ${target} target`, (t) => {
    const { archive, node, submitted, fill } = mountRestorePanel(t);
    node("restoreDestination").value = value;
    node("restoreDestination").fire("change");
    assert.equal(node("restoreTarget").value, target);
    assert.doesNotMatch(node("restoreExecutionDetail").textContent, /never restores to Production or Atlas/);
    fill(); // types the Local phrase
    assert.equal(node("runRestoreButton").disabled, true, "the Local phrase does not unlock an Atlas restore");
    assert.equal(node("restoreRequiredPhrase").textContent, `RESTORE ${target} ${archive}`);
    node("restoreConfirmationPhrase").value = `RESTORE ${target} ${archive}`;
    node("restoreConfirmationPhrase").fire("input");
    assert.equal(node("runRestoreButton").disabled, false);
    node("runRestoreButton").fire("click");
    assert.equal(node("restoreConfirmationTitle").textContent, title);
    assert.equal(node("restoreConfirmTarget").textContent, target);
    if (value === "production") {
      const text = node("restoreReplacementText").textContent;
      assert.match(text, /replaces the 6 collections in fyp_db: Customers, InventoryUsage, Vehicles&Services, customerEnquiries, privilegedStaffAccounts, staffUsers\./);
      assert.match(text, /Skipped and left unchanged \(7\): .*privilegedAccessSessions.*staffSessions/);
      assert.equal(node("restorePreBackupNote").hidden, false);
      assert.match(node("restorePreBackupNote").textContent, /automatic, verified pre-restore backup/);
    } else {
      assert.match(node("restoreReplacementText").textContent, /fyp_db_restore_drill will be dropped and recreated/);
      assert.equal(node("restorePreBackupNote").hidden, true);
    }
    node("confirmLocalRestore").fire("click");
    assert.deepEqual(submitted, [{ archive, target, confirmTarget: target, confirmRestore: `RESTORE ${target} ${archive}` }]);
  });
}

test("switching destination clears confirmations", (t) => {
  const { node, fill } = mountRestorePanel(t);
  fill();
  assert.equal(node("runRestoreButton").disabled, false);
  node("restoreDestination").value = "drill";
  node("restoreDestination").fire("change");
  assert.equal(node("restoreTargetConfirm").checked, false);
  assert.equal(node("restoreConfirmationPhrase").value, "");
  assert.equal(node("runRestoreButton").disabled, true);
});

test("Atlas restore shows its stage while running and the count table with PASSED/FAILED in the result", (t) => {
  const { archive, node, render } = mountRestorePanel(t);
  const base = { restoreId: "restore-two", archive, target: "fyp_db" };
  render({ restoreSubmission: { ...base, status: "running", stage: "pre-restore backup" } });
  assert.match(node("restoreExecutionDetail").textContent, /Production MongoDB Atlas fyp_db · Stage: Pre-restore backup/);
  render({ restoreSubmission: { ...base, status: "running", stage: "verifying" } });
  assert.match(node("restoreExecutionDetail").textContent, /Stage: Verifying counts/);
  const verification = { ok: true, rows: [{ collection: "Customers", expected: 18, actual: 18, status: "OK" }], extra: [], skipped: ["privilegedAccessSessions"] };
  render({ restoreSubmission: { ...base, status: "completed", durationMs: 4000, verification,
    preRestoreBackup: "fyp_db_backup_2026-12-11_113838.archive.gz" } });
  assert.equal(node("restoreResultTitle").textContent, "Production MongoDB Atlas Result");
  assert.match(node("restoreResultDestination").textContent, /fyp_db · MongoDB Atlas/);
  assert.match(node("restoreResultMessage").textContent, /PASSED.*fyp_db_backup_2026-12-11_113838/);
  const panel = node("restoreResultVerification");
  assert.equal(panel.hidden, false);
  assert.equal(panel.children[0].textContent, "Count verification: PASSED");
  const table = panel.children[1];
  assert.deepEqual(table.children[1].children.map((cell) => cell.textContent), ["Customers", "18", "18", "OK"]);
  assert.match(panel.children[2].textContent, /Skipped \(session data, not restored, left unchanged\): privilegedAccessSessions/);
});

test("failed Atlas restore explains a pre-restore backup failure or count mismatch", (t) => {
  const { archive, node, render } = mountRestorePanel(t);
  render({ restoreSubmission: { restoreId: "r3", archive, target: "fyp_db", status: "failed", errorCategory: "pre_restore_backup_failed" } });
  assert.match(node("restoreResultMessage").textContent, /pre-restore backup failed, so nothing was restored/);
  node("closeRestoreResult").fire("click");
  render({ restoreSubmission: { restoreId: "r4", archive, target: "fyp_db_restore_drill", status: "failed", errorCategory: "restore_verification_failed",
    verification: { ok: false, rows: [{ collection: "Customers", expected: 18, actual: 17, status: "MISMATCH" }], extra: [] } } });
  assert.match(node("restoreResultMessage").textContent, /counts did not match/);
  assert.equal(node("restoreResultVerification").children[0].textContent, "Count verification: FAILED");
});

test("normal staff redirects no longer include a privileged dashboard return target", () => {
  const login = read("public/js/login.js");
  const auth = read("public/js/auth.js");
  assert.doesNotMatch(login, /returnTo|backup-recovery\.html/);
  assert.doesNotMatch(auth, /returnTo|backup-recovery\.html/);
});
