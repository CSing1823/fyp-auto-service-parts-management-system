(function attachProductionRestoreView(global) {
  "use strict";

  const ARCHIVE = /^fyp_db_backup_\d{4}-\d{2}-\d{2}_\d{6}\.archive\.gz$/;
  const SHA256 = /^[a-f0-9]{64}$/;
  const COMMAND = "node scripts/production-restore.js";
  const COLLECTIONS = new Set(["Customers", "Vehicles&Services", "customerEnquiries", "InventoryUsage"]);
  const MODES = {
    OPEN: "Open", DRAINING: "Draining active writes", MAINTENANCE: "Maintenance enabled",
    RECOVERY_REQUIRED: "Maintenance enabled · recovery required",
    VERIFIED_AWAITING_RELEASE: "Maintenance enabled · awaiting release", RELEASED: "Released"
  };
  const STAGES = {
    authorization: "Authorization recorded", "pre-restore-backup": "Checking the pinned pre-restore backup",
    "sms-evidence": "Preserving SMS delivery evidence", "awaiting-verification": "Execution complete · awaiting verification"
  };
  const COLLECTION_ACTIONS = {
    replace: "Replace documents", "preserve-absent": "Preserve · absent from archive",
    "preserve-scope": "Preserve · outside recovery scope"
  };
  const EXCLUDED_ACTIONS = {
    preserve: "Preserve current records", temporary: "Exclude archived records · invalidate current grants",
    legacy: "Exclude legacy collection"
  };

  function formatStage(stage) {
    if (typeof stage !== "string") return "";
    if (Object.hasOwn(STAGES, stage)) return STAGES[stage];
    const [action, name] = stage.split(":");
    if (action === "invalidate") return "Invalidating temporary authorization";
    if (COLLECTIONS.has(name) && action === "delete") return `Clearing eligible documents in ${name}`;
    if (COLLECTIONS.has(name) && action === "insert") return `Recovering documents in ${name}`;
    return "Operator review required";
  }

  function progress(data) {
    const job = data.job;
    const stage = formatStage(job?.stage);
    const priorEpoch = job && job.epoch !== data.epoch;
    let sms = "Restored reminders stay on hold for manual review. These holds apply to automatic sending and manual retries.";
    if (job?.epoch === data.epoch && job.smsReview?.inScope === false) {
      sms = "This operation leaves Vehicles&Services untouched. Existing SMS holds still apply.";
    } else if (job?.epoch === data.epoch && Number.isSafeInteger(job.smsReview?.archivedRecords) && job.smsReview.archivedRecords >= 0) {
      const count = job.smsReview.archivedRecords;
      sms = `${count} archive service ${count === 1 ? "record is" : "records are"} covered by the manual-review hold. Holds apply to automatic sending and manual retries.`;
    }
    return {
      maintenance: Object.hasOwn(MODES, data.mode) ? MODES[data.mode] : "Status unavailable",
      drain: data.mode === "DRAINING"
        ? `${Number.isSafeInteger(data.permitCount) ? data.permitCount : "Unknown number of"} active permits`
        : ["MAINTENANCE", "VERIFIED_AWAITING_RELEASE"].includes(data.mode) ? "Drained"
          : data.mode === "RELEASED" ? "Drain closed" : "See maintenance status",
      backup: job?.preRestoreBackupVerified === true ? priorEpoch ? "Verified pin from prior epoch" : "Verified and pinned"
        : job?.stage === "pre-restore-backup" ? "Pending verification" : "No verified pin reported",
      execution: stage ? priorEpoch ? `${stage} · prior epoch` : stage : "No execution recorded",
      verification: data.verification?.passed === true ? "Passed"
        : job?.stage === "awaiting-verification" ? "Awaiting the independent verifier" : "No passing proof recorded",
      recovery: data.mode === "RECOVERY_REQUIRED"
        ? `Required · ${formatStage(data.failedStage) || "inspect the failed stage"}`
        : job?.recovery === true || data.preview?.action === "recover-production"
          ? "Recovery from pinned backup" : "No recovery action pending",
      release: data.verification?.releaseApproved === true ? "Authorized release recorded"
        : data.mode === "VERIFIED_AWAITING_RELEASE" ? "Awaiting signed operator approval" : "No release approval recorded",
      sms
    };
  }

  function validPreview(preview) {
    return preview?.destination === "fyp_db" && ARCHIVE.test(preview.archive?.filename) &&
      SHA256.test(preview.archive?.sha256) && SHA256.test(preview.planDigest) &&
      ["restore-production", "recover-production"].includes(preview.action);
  }

  function handoff(data, operationPattern) {
    const preview = data.preview;
    if (data.handoffReady !== true || data.mode !== "MAINTENANCE" || data.job?.epoch === data.epoch ||
        !operationPattern.test(data.operationId) || !validPreview(preview) || preview.epoch !== data.epoch) return null;
    const recovery = preview.action === "recover-production";
    return {
      phrase: `${recovery ? "RECOVER" : "RESTORE"} PRODUCTION fyp_db ${data.operationId}`,
      command: recovery ? `${COMMAND} recover-plan ${preview.planDigest}`
        : `${COMMAND} execute-plan ${preview.archive.filename} ${preview.planDigest}`
    };
  }

  function previewRows(preview) {
    const business = (Array.isArray(preview.collections) ? preview.collections : []).slice(0, 4)
      .filter((entry) => COLLECTIONS.has(entry?.name) && Object.hasOwn(COLLECTION_ACTIONS, entry.action))
      .map((entry) => [entry.name, COLLECTION_ACTIONS[entry.action],
        entry.action === "replace" && Number.isSafeInteger(entry.count) && entry.count >= 0 ? String(entry.count) : "—"]);
    const excluded = (Array.isArray(preview.excluded) ? preview.excluded : []).slice(0, 20)
      .filter((entry) => typeof entry?.name === "string" && /^[A-Za-z&][A-Za-z0-9&]{0,63}$/.test(entry.name) &&
        Object.hasOwn(EXCLUDED_ACTIONS, entry.classification))
      .map((entry) => [entry.name, EXCLUDED_ACTIONS[entry.classification], "—"]);
    return [...business, ...excluded];
  }

  const api = { ARCHIVE, COMMAND, validPreview, previewRows, progress, handoff };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (global) global.ProductionRestoreView = api;
})(typeof window !== "undefined" ? window : globalThis);
