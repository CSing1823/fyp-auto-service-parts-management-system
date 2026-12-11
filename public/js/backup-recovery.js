(function attachBackupRecovery(global) {
  "use strict";
  const FIXED_TARGET = "fyp_restore_test";
  const CONFIRMATION = `RESTORE ${FIXED_TARGET}`;
  // One form, three destinations. Local is unchanged; drill and production use scripts/restore-atlas.js.
  const DESTINATIONS = {
    local: {
      target: FIXED_TARGET, label: "Local Test Database", location: "127.0.0.1:27019", locationLabel: "Local MongoDB",
      subheading: "Local validation", warningTitle: "Destructive local operation.",
      warning: "This restores matching collections to local MongoDB V2 at 127.0.0.1:27019 in fyp_restore_test. Production Atlas restoration is not available from the local workflow.",
      targetLabel: "Local target database",
      checkbox: "I understand matching collections in the local fyp_restore_test database will be replaced.",
      button: "Restore to local test database", footnote: "This action never restores to Production or Atlas.",
      phrase: () => CONFIRMATION,
      replacement: () => "Matching collections in fyp_restore_test will be replaced."
    },
    drill: {
      target: "fyp_db_restore_drill", label: "Atlas Drill", location: "MongoDB Atlas", locationLabel: "Cluster",
      subheading: "Atlas restore drill", warningTitle: "Atlas drill database.",
      warning: "This drops and recreates the separate Atlas database fyp_db_restore_drill from the archive, then compares every collection count with the archive. Production fyp_db is not touched.",
      targetLabel: "Atlas drill database",
      checkbox: "I understand the Atlas database fyp_db_restore_drill will be dropped and recreated.",
      button: "Run Atlas restore drill", footnote: "Drill only: production fyp_db and all other databases are not touched.",
      phrase: (archive) => `RESTORE fyp_db_restore_drill ${archive || "<archive>"}`,
      replacement: () => "The Atlas database fyp_db_restore_drill will be dropped and recreated. Production fyp_db is not touched."
    },
    production: {
      target: "fyp_db", label: "Production MongoDB Atlas", location: "MongoDB Atlas", locationLabel: "Cluster",
      subheading: "Production Atlas restore", warningTitle: "Destructive production operation.",
      warning: "This replaces business data and account collections in the live production database fyp_db from the archive. Transient sign-in, session and OTP collections are skipped, so nobody is logged out. An automatic, verified pre-restore backup of fyp_db runs first; the restore stops if it fails. Other databases are not touched.",
      targetLabel: "Production database",
      checkbox: "I understand the listed collections in production fyp_db will be replaced from this archive.",
      button: "Restore production fyp_db", footnote: "Production restore: an automatic pre-restore backup runs first; session collections are skipped.",
      phrase: (archive) => `RESTORE fyp_db ${archive || "<archive>"}`,
      replacement: (item) => {
        const replace = Array.isArray(item?.productionReplace) ? item.productionReplace : null;
        const skip = Array.isArray(item?.productionSkipped) ? item.productionSkipped : null;
        if (!replace || !skip) return "This replaces the archive's collections in fyp_db, except transient auth/session collections, which are skipped.";
        return `This replaces the ${replace.length} collections in fyp_db: ${replace.join(", ")}. ` +
          `Skipped and left unchanged (${skip.length}): ${skip.join(", ") || "none"}.`;
      }
    }
  };
  const destinationFor = (value) => DESTINATIONS[value] || null;
  const destinationForTarget = (target) => Object.values(DESTINATIONS).find((entry) => entry.target === target) || DESTINATIONS.local;
  const confirmationFor = (value, archive) => destinationFor(value)?.phrase(archive) ?? null;
  const API_ORIGIN = ["localhost", "127.0.0.1"].includes(global.location && global.location.hostname)
    ? "http://127.0.0.1:3000"
    : "";

  async function privilegedJson(path, method = "GET", body, fetchImpl = global.fetch.bind(global)) {
    const response = await fetchImpl(`${API_ORIGIN}${path}`, {
      method,
      credentials: "include",
      cache: "no-store",
      headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    let result = {};
    try { result = await response.json(); } catch { /* Do not surface raw response content. */ }
    if (!response.ok) {
      const error = new Error(response.status === 401 || response.status === 403
        ? "The privileged session expired or is no longer authorized. Sign in again."
        : "The privileged request could not be completed.");
      if (response.status === 401 || response.status === 403) error.code = "privileged_session_expired";
      error.status = response.status;
      throw error;
    }
    return result;
  }

  async function verifyPrivilegedSession(fetchImpl = global.fetch.bind(global)) {
    try {
      const result = await privilegedJson("/api/privileged-access/session", "GET", undefined, fetchImpl);
      return result.authorized === true;
    } catch { return false; }
  }

  const RESTORE_LABELS = {
    submitting: "Submitting", starting: "Starting", running: "Running", completed: "Completed",
    failed: "Failed", unknown: "Outcome uncertain", uncertain: "Outcome uncertain", interrupted: "Interrupted"
  };
  const RESTORE_PENDING = new Set(["submitting", "starting", "running"]);
  const RESTORE_UNCERTAIN = new Set(["unknown", "uncertain", "interrupted"]);
  const RESTORE_RESOLVED = new Set(["completed", "failed"]);
  const RESTORE_FAILURE_REASONS = new Map([
    ["restore_process_start_failed", "The Agent could not start the restore process."],
    ["restore_process_failed", "The restore process exited with an error."],
    ["restore_termination_uncertain", "The restore process was interrupted before the Agent could confirm the outcome."],
    ["restore_acknowledgment_uncertain", "The browser could not confirm that the Agent received the restore request."],
    ["restore_history_unavailable", "The Agent could not verify the stored restore history."],
    ["restore_lock_release_unconfirmed", "The Agent could not confirm release of the restore lock."],
    ["operation_lock_uncertain", "The Agent could not verify the shared operation lock."],
    ["pre_restore_backup_failed", "The automatic pre-restore backup failed, so nothing was restored."],
    ["restore_verification_failed", "The restore ran, but the collection counts did not match the archive."]
  ]);
  const STAGE_LABELS = {
    "verifying archive": "Checking archive", "pre-restore backup": "Pre-restore backup",
    restoring: "Restoring", verifying: "Verifying counts"
  };

  function restoreDuration(durationMs) {
    if (!Number.isFinite(durationMs) || durationMs < 0) return "Unavailable";
    if (durationMs < 1000) return "Less than a second";
    const seconds = Math.floor(durationMs / 1000);
    return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  }

  function restoreResultMessage(record) {
    const destination = destinationForTarget(record.target);
    const local = destination === DESTINATIONS.local;
    const name = local ? "Local Restore" : `${destination.label} restore`;
    if (record.status === "completed") {
      const verified = record.verification?.ok === true ? " Collection counts PASSED." : "";
      const backup = record.preRestoreBackup ? ` Pre-restore backup: ${record.preRestoreBackup}.` : "";
      return `The Agent confirmed the ${name} completed.${verified}${backup}`;
    }
    const reason = RESTORE_FAILURE_REASONS.get(record.errorCategory);
    if (RESTORE_UNCERTAIN.has(record.status)) {
      return `${reason || "The outcome is unresolved."} Keep the Agent online and do not run another restore until the operation is reconciled.`;
    }
    return `${reason || "The Agent reported a failed restore."} Check ${local ? "the local target" : destination.target} before starting another restore.`;
  }

  function createRestorePanel(documentRef, controller) {
    const byId = (id) => documentRef.getElementById(id);
    const archive = byId("restoreArchiveSelect");
    const destination = byId("restoreDestination");
    const checkbox = byId("restoreTargetConfirm");
    const phrase = byId("restoreConfirmationPhrase");
    const button = byId("runRestoreButton");
    const status = byId("restoreExecutionStatus");
    const detail = byId("restoreExecutionDetail");
    const spinner = byId("restoreExecutionSpinner");
    const confirmation = byId("restoreConfirmationDialog");
    const resultDialog = byId("restoreResultDialog");
    const history = byId("restoreHistoryRows");
    const historyEmpty = byId("restoreHistoryEmpty");
    let shownResultId;
    let resolvedResultId;
    let openResult;

    function canUseForm(state) {
      return state.paired && state.restoreStatus === "ready" && state.restoreEligibility === "ready" &&
        !RESTORE_PENDING.has(state.execution?.status) && ![state.restore, state.restoreSubmission].some((record) =>
          RESTORE_PENDING.has(record?.status) || RESTORE_UNCERTAIN.has(record?.status)) && !openResult;
    }

    function updateButton(state = controller.snapshot()) {
      const phraseLabel = byId("restoreRequiredPhrase");
      if (phraseLabel) phraseLabel.textContent = (destinationFor(destination.value) || DESTINATIONS.local).phrase(archive.value);
      button.disabled = !canUseForm(state) || !destinationFor(destination.value) || !checkbox.checked ||
        phrase.value !== confirmationFor(destination.value, archive.value) ||
        !state.restoreEligible.some((item) => item.archive === archive.value && item.verified === true);
    }

    const setText = (id, text) => { const element = byId(id); if (element) element.textContent = text; };

    // Switches every destination-specific text; the required phrase is shown exactly as it must be typed.
    function applyDestination() {
      const selected = destinationFor(destination.value) || DESTINATIONS.local;
      setText("restoreSubheading", selected.subheading);
      setText("restoreWarningTitle", selected.warningTitle);
      setText("restoreWarningText", selected.warning);
      setText("restoreTargetLabel", selected.targetLabel);
      const target = byId("restoreTarget");
      if (target) target.value = selected.target;
      setText("restoreTargetConfirmText", selected.checkbox);
      setText("restoreRequiredPhrase", selected.phrase(archive.value));
      button.textContent = selected.button;
    }

    function selectedArchiveItem() {
      return controller.snapshot().restoreEligible.find((entry) => entry.archive === archive.value);
    }

    function renderVerification(record) {
      const container = byId("restoreResultVerification");
      if (!container) return;
      container.replaceChildren();
      const verification = record.verification;
      container.hidden = !verification || !Array.isArray(verification.rows);
      if (container.hidden) return;
      const heading = documentRef.createElement("p");
      heading.textContent = `Count verification: ${verification.ok ? "PASSED" : "FAILED"}`;
      container.appendChild(heading);
      const table = documentRef.createElement("table");
      table.className = "table table-sm restore-verification-table";
      const head = documentRef.createElement("tr");
      for (const label of ["Collection", "Expected", "Actual", "Status"]) {
        const cell = documentRef.createElement("th");
        cell.textContent = label;
        head.appendChild(cell);
      }
      table.appendChild(head);
      for (const row of verification.rows) {
        const tr = documentRef.createElement("tr");
        for (const value of [row.collection, String(row.expected), row.actual === null ? "-" : String(row.actual), row.status]) {
          const cell = documentRef.createElement("td");
          cell.textContent = value;
          tr.appendChild(cell);
        }
        table.appendChild(tr);
      }
      container.appendChild(table);
      if (Array.isArray(verification.skipped) && verification.skipped.length) {
        const skipped = documentRef.createElement("p");
        skipped.textContent = `Skipped (session data, not restored, left unchanged): ${verification.skipped.join(", ")}`;
        container.appendChild(skipped);
      }
      if (Array.isArray(verification.extra) && verification.extra.length) {
        const extra = documentRef.createElement("p");
        extra.textContent = `Collections not in the archive (left unchanged): ${verification.extra.join(", ")}`;
        container.appendChild(extra);
      }
    }

    function resetForm(record) {
      if (destination.value !== "local") {
        destination.value = "local";
        destination.dispatchEvent(new global.Event("change", { bubbles: true }));
      }
      archive.value = "";
      checkbox.checked = false;
      phrase.value = "";
      controller.dismissRestoreResult(record.restoreId);
      if (!archive.disabled) archive.focus();
    }

    function showResult(record) {
      const selected = destinationForTarget(record.target);
      setText("restoreResultTitle", `${selected === DESTINATIONS.local ? "Local Restore" : selected.label} Result`);
      setText("restoreResultDestination", `${selected.label} · ${selected.target} · ${selected.location}`);
      byId("restoreResultArchive").textContent = record.archive || "Unavailable";
      byId("restoreResultStatus").textContent = RESTORE_LABELS[record.status];
      byId("restoreResultDuration").textContent = restoreDuration(record.durationMs);
      byId("restoreResultMessage").textContent = restoreResultMessage(record);
      renderVerification(record);
      if (!resultDialog.open) resultDialog.showModal();
    }

    function renderHistory(state) {
      const items = state.restoreHistory || [];
      history.hidden = items.length === 0;
      historyEmpty.hidden = !history.hidden;
      historyEmpty.textContent = !state.paired ? "Pair the Agent to load restore history."
        : state.restoreStatus !== "ready" ? "Restore history is unavailable." : "No restore records are available.";
      history.replaceChildren();
      for (const item of items) {
        const row = documentRef.createElement("li");
        const name = documentRef.createElement("code");
        const summary = documentRef.createElement("span");
        name.textContent = item.archive || "Archive unavailable";
        summary.textContent = [destinationForTarget(item.target).target,
          RESTORE_LABELS[item.status] || "Status unavailable",
          item.verification ? `Counts ${item.verification.ok ? "PASSED" : "FAILED"}` : null,
          global.LocalBackupDashboard.formatTimestamp(item.completedAt || item.startedAt),
          Number.isFinite(item.durationMs) ? restoreDuration(item.durationMs) : null].filter(Boolean).join(" · ");
        row.appendChild(name);
        row.appendChild(summary);
        history.appendChild(row);
      }
    }

    function renderArchives(state) {
      const selected = archive.value;
      archive.replaceChildren();
      const placeholder = documentRef.createElement("option");
      placeholder.value = "";
      placeholder.textContent = !state.paired ? "Pair the Agent to load eligible archives"
        : state.restoreEligibility === "loading" ? "Loading eligible archives"
          : state.restoreEligibility !== "ready" ? "Archive eligibility unavailable"
            : state.restoreEligible.length ? "Select a Verified archive" : "No Verified archives eligible";
      archive.appendChild(placeholder);
      for (const item of state.restoreEligible) {
        const option = documentRef.createElement("option");
        option.value = item.archive;
        option.textContent = `${item.archive} · ${global.LocalBackupDashboard.formatTimestamp(item.completedAt || item.startedAt)}`;
        archive.appendChild(option);
      }
      if (state.restoreEligible.some((item) => item.archive === selected)) archive.value = selected;
    }

    function render(state) {
      const submitted = state.restoreSubmission;
      const operation = submitted || (RESTORE_PENDING.has(state.restore?.status) || RESTORE_UNCERTAIN.has(state.restore?.status) ? state.restore : null);
      renderArchives(state);
      renderHistory(state);
      spinner.hidden = !RESTORE_PENDING.has(operation?.status);
      status.textContent = RESTORE_LABELS[operation?.status] || (state.paired && state.restoreStatus === "unavailable" ? "Status unavailable" : "Ready");
      const operationDestination = operation ? destinationForTarget(operation.target) : null;
      const stageText = operation && RESTORE_PENDING.has(operation.status) && STAGE_LABELS[operation.stage]
        ? ` · Stage: ${STAGE_LABELS[operation.stage]}` : "";
      detail.textContent = state.restoreStatus === "unavailable" && operation && RESTORE_PENDING.has(operation.status)
        ? "The latest status is unavailable. Keep the Agent online and do not resubmit."
        : state.restoreMessage || (operation
        ? `${operation.archive || "Archive unavailable"} · ${operationDestination === DESTINATIONS.local ? "Local target" : operationDestination.label} ${operationDestination.target}${stageText}${RESTORE_UNCERTAIN.has(operation.status) ? " · Do not resubmit." : ""}`
        : state.paired && state.restoreStatus === "unavailable" ? "Restore is blocked until the Agent confirms its status."
          : (destinationFor(destination.value) || DESTINATIONS.local).footnote);

      if (submitted?.restoreId && (RESTORE_RESOLVED.has(submitted.status) || RESTORE_UNCERTAIN.has(submitted.status))) {
        const resolved = RESTORE_RESOLVED.has(submitted.status);
        const newlyResolved = resolved && resolvedResultId !== submitted.restoreId;
        if (newlyResolved) {
          resolvedResultId = submitted.restoreId;
          checkbox.checked = false;
          phrase.value = "";
        }
        if (shownResultId !== submitted.restoreId || openResult?.restoreId === submitted.restoreId) {
          shownResultId = submitted.restoreId;
          openResult = submitted;
          if (confirmation.open) confirmation.close();
          showResult(submitted);
        } else if (newlyResolved) {
          resetForm(submitted);
          return;
        }
      }

      archive.disabled = checkbox.disabled = phrase.disabled = !canUseForm(state);
      destination.disabled = !canUseForm(state);
      applyDestination();
      updateButton(state);
    }

    archive.addEventListener("change", () => { applyDestination(); updateButton(); });
    destination.addEventListener("change", () => {
      // A new destination needs fresh confirmations.
      checkbox.checked = false;
      phrase.value = "";
      applyDestination();
      render(controller.snapshot());
    });
    checkbox.addEventListener("change", () => updateButton());
    phrase.addEventListener("input", () => updateButton());
    button.addEventListener("click", () => {
      updateButton();
      if (button.disabled || confirmation.open) return;
      const selected = destinationFor(destination.value);
      byId("restoreConfirmArchive").textContent = archive.value;
      setText("restoreConfirmationTitle", selected === DESTINATIONS.local ? "Confirm Local Restore" : `Confirm ${selected.label} Restore`);
      setText("restoreConfirmDestination", selected.label);
      setText("restoreConfirmTarget", selected.target);
      setText("restoreConfirmLocationLabel", selected.locationLabel);
      setText("restoreConfirmLocation", selected.location);
      setText("restoreReplacementText", selected.replacement(selectedArchiveItem()));
      const note = byId("restorePreBackupNote");
      if (note) {
        note.hidden = destination.value !== "production";
        note.textContent = destination.value === "production"
          ? "An automatic, verified pre-restore backup of fyp_db runs first. If it fails, nothing is restored." : "";
      }
      confirmation.showModal();
    });
    byId("cancelLocalRestore").addEventListener("click", () => confirmation.close());
    byId("confirmLocalRestore").addEventListener("click", () => {
      updateButton();
      if (!confirmation.open || button.disabled || byId("restoreConfirmArchive").textContent !== archive.value) return;
      const selected = destinationFor(destination.value);
      if (!selected || byId("restoreConfirmTarget")?.textContent !== selected.target) return;
      confirmation.close();
      void controller.runRestore({ archive: archive.value, target: selected.target, confirmTarget: selected.target, confirmRestore: phrase.value });
    });
    byId("closeRestoreResult").addEventListener("click", () => resultDialog.close());
    resultDialog.addEventListener("close", () => {
      const record = openResult;
      openResult = null;
      if (record && RESTORE_RESOLVED.has(record.status)) resetForm(record);
      else updateButton();
    });

    return { render };
  }

  function init(documentRef = global.document) {
    const root = documentRef && documentRef.getElementById("backupRecoveryRoot");
    if (!root || !global.LocalBackupDashboard) return;
    const denied = documentRef.getElementById("backupRecoveryDenied");
    const byId = (id) => documentRef.getElementById(id);
    const node = {
      agent: byId("backupAgentStatus"), message: byId("backupAgentMessage"), pair: byId("pairBackupAgentButton"),
      revoke: byId("revokeBackupAgentButton"), pairingPanel: byId("backupPairingPanel"), challenge: byId("backupPairingChallenge"),
      pairingStatus: byId("backupPairingStatus"), runBackup: byId("runBackupButton"), executionPanel: byId("backupExecutionPanel"),
      executionStatus: byId("backupExecutionStatus"), runId: byId("backupExecutionRunId"), stage: byId("backupExecutionStage"),
      latest: byId("latestVerifiedArchive"), latestTime: byId("latestVerifiedTimestamp"), size: byId("latestVerifiedSize"),
      validation: byId("latestVerifiedValidation"), retained: byId("retainedVerifiedCount"), badge: byId("latestExecutionBadge"),
      history: byId("backupHistoryRows")
    };
    const logoutButton = byId("backupLogoutButton");
    const logoutLabel = byId("backupLogoutLabel");
    let controller;
    let unsubscribe;
    let restoreTimer;
    let sessionTimer;
    let restoreLoadedForSession = false;
    let restorePanel;

    function setMessage(text, isError) {
      node.message.textContent = text || "";
      node.message.hidden = !text;
      node.message.classList.toggle("is-error", Boolean(isError));
      node.message.classList.toggle("is-info", Boolean(text) && !isError);
    }
    function addCell(row, text) {
      const cell = documentRef.createElement("td");
      cell.textContent = text;
      row.appendChild(cell);
    }
    function renderHistory(items, paired) {
      node.history.replaceChildren();
      if (!items.length) {
        const row = documentRef.createElement("tr");
        const cell = documentRef.createElement("td");
        cell.colSpan = 5;
        cell.className = "empty-row";
        cell.textContent = paired ? "No backup history is available." : "Pair the agent to load backup history.";
        row.appendChild(cell);
        node.history.appendChild(row);
        return;
      }
      for (const item of items.slice(0, 20)) {
        const row = documentRef.createElement("tr");
        addCell(row, global.LocalBackupDashboard.formatTimestamp(item.completedAt || item.startedAt));
        addCell(row, item.archive || "Backup run");
        addCell(row, global.LocalBackupDashboard.formatBytes(item.archiveSizeBytes));
        const verified = item.verified === true;
        const failed = item.status === "failed";
        const removed = !verified && item.removedByRetention === true;
        const validationCell = documentRef.createElement("td");
        validationCell.className = "history-validation";
        validationCell.textContent = verified ? "GZIP + full local restore passed" :
          removed ? "Archive deleted (latest 7 Verified kept)" :
          failed ? "Validation failed" : item.validationStatus || "Not verified";
        row.appendChild(validationCell);
        const statusCell = documentRef.createElement("td");
        const statusLabel = documentRef.createElement("span");
        statusLabel.className = "history-status " + (verified ? "is-verified" : failed ? "is-failed" : removed ? "is-removed" : "is-unverified");
        statusLabel.textContent = verified ? "Verified" : failed ? "Failed" : removed ? "Removed by retention" : "Not verified";
        statusCell.appendChild(statusLabel);
        row.appendChild(statusCell);
        node.history.appendChild(row);
      }
    }
    function render(state) {
      node.agent.textContent = state.online === true ? `Agent online${state.version ? ` · v${state.version}` : ""}`
        : state.online === false ? "Agent temporarily unavailable" : "Agent not checked";
      node.agent.classList.toggle("is-online", state.online === true);
      node.agent.classList.toggle("is-offline", state.online === false);
      node.pairingStatus.textContent = state.paired ? "This browser is securely connected to the local agent." :
        state.approvalType === "trust-recovery" ? "The Agent needs local operator approval to recover its device trust record. Review the recovery details on the operator laptop before approving." :
        state.approvalType === "reenrollment" ? "Approve device re-enrollment on the operator laptop. The existing trusted device remains active until approval." :
          state.approvalType === "enrollment" ? "Approve this browser on the operator laptop to finish its initial enrollment." :
            state.reconnecting ? "Checking Agent availability and reconnecting automatically…" :
              state.online === false ? "Agent is temporarily unavailable. Automatic retries use a short backoff; you can retry manually." :
                state.online === true ? "Agent detected. Establishing a secure browser connection…" : "Agent status has not been checked.";
      node.pair.hidden = state.paired || state.pairing || Boolean(state.approvalType) || state.reconnecting || state.error === "device_trust_unavailable" || state.error === "privileged_session_expired";
      node.pair.disabled = state.pairing || state.reconnecting;
      node.pair.textContent = "Retry Connection";
      node.revoke.hidden = !state.paired;
      node.pairingPanel.hidden = !(state.approvalType && state.challenge);
      node.challenge.textContent = state.challenge || "";
      setMessage(state.message, Boolean(state.error));

      const execution = state.execution;
      node.executionPanel.hidden = !execution;
      if (execution) {
        node.runId.textContent = execution.runId ? `Run ID: ${execution.runId}` : "";
        node.stage.textContent = typeof execution.stage === "string" ? `Stage: ${execution.stage}` : "";
        node.executionStatus.textContent = execution.status === "succeeded" && execution.verified === true ? "Verified backup completed" :
          execution.status === "running" || execution.status === "starting" ? "Backup running" :
          execution.status === "failed" ? "Backup failed" : execution.status === "unknown" ? "Backup outcome unknown" : "Completed; verification not confirmed";
      }
      const backupActive = execution && ["starting", "running"].includes(execution.status);
      const restoreActive = [state.restore, state.restoreSubmission].some((record) =>
        RESTORE_PENDING.has(record?.status) || RESTORE_UNCERTAIN.has(record?.status));
      node.runBackup.disabled = !state.paired || Boolean(backupActive || restoreActive);
      const latest = state.latestVerified && state.latestVerified.verified === true ? state.latestVerified : null;
      node.latest.textContent = latest ? latest.archive || "Verified archive" : "No Verified backup available";
      node.latestTime.textContent = latest ? global.LocalBackupDashboard.formatTimestamp(latest.completedAt || latest.startedAt) :
        state.paired ? "No Verified backup recorded." : "Pair the agent to load backup information.";
      node.size.textContent = latest ? global.LocalBackupDashboard.formatBytes(latest.archiveSizeBytes) : "—";
      node.validation.textContent = latest ? "Full restore validation passed" : "Not verified";
      node.retained.textContent = Number.isSafeInteger(state.retainedVerifiedCount) ? String(state.retainedVerifiedCount) : "—";
      node.badge.textContent = execution ? (execution.verified === true ? "Latest run: Verified" : `Latest run: ${execution.status || "unknown"}`) : "No execution recorded";
      renderHistory(state.history || [], state.paired);
      restorePanel.render(state);
    }

    verifyPrivilegedSession().then((authorized) => {
      if (!authorized) {
        denied.hidden = false;
        global.location.replace("privileged-login.html");
        return;
      }
      root.hidden = false;
      controller = global.LocalBackupDashboard.createController({
        getAdminTicket: async () => {
          const result = await privilegedJson("/api/local-backup/pairing-ticket", "POST", {});
          if (typeof result.ticket !== "string" || result.ticket.length < 16) {
            throw new Error("Privileged pairing authorization failed.");
          }
          return result.ticket;
        },
        getOperationTicket: async ({ method, path }) => {
          let result;
          try { result = await privilegedJson("/api/privileged-access/operation-ticket", "POST", { method, path }); }
          catch (error) {
            if (error.code === "privileged_session_expired") {
              denied.hidden = false;
              global.location.replace("privileged-login.html");
            }
            throw error;
          }
          if (typeof result.ticket !== "string" || result.ticket.length < 16) {
            throw new Error("Privileged operation authorization failed.");
          }
          return result.ticket;
        }
      });
      restorePanel = createRestorePanel(documentRef, controller);
      sessionTimer = global.setInterval(async () => {
        if (await verifyPrivilegedSession()) return;
        if (sessionTimer) global.clearInterval(sessionTimer);
        sessionTimer = null;
        if (restoreTimer) global.clearInterval(restoreTimer);
        restoreTimer = null;
        if (controller) controller.dispose();
        denied.hidden = false;
        global.location.replace("privileged-login.html");
      }, 30000);
      let lastConnected = false;
      unsubscribe = controller.subscribe((state) => {
        render(state);
        if (state.paired && !lastConnected && !restoreLoadedForSession) {
          restoreLoadedForSession = true;
          void controller.refreshRestoreData();
          if (restoreTimer) global.clearInterval(restoreTimer);
          let idlePolls = 0;
          restoreTimer = global.setInterval(() => {
            const current = controller.snapshot();
            const pending = [current.restore, current.restoreSubmission].some((record) => RESTORE_PENDING.has(record?.status));
            if (pending || ++idlePolls === 5) {
              idlePolls = 0;
              void controller.refreshRestoreData();
            }
          }, 3000);
        }
        if (!state.paired) { lastConnected = false; restoreLoadedForSession = false; }
        else lastConnected = true;
      });
      controller.startAutoConnect();
      node.pair.addEventListener("click", async () => {
        await controller.pair();
      });
      node.revoke.addEventListener("click", async () => {
        if (!global.confirm("Disconnect this browser from the paired Local Backup Agent?")) return;
        if (restoreTimer) global.clearInterval(restoreTimer);
        restoreTimer = null;
        await controller.revoke();
      });
      node.runBackup.addEventListener("click", () => {
        const confirmation = byId("backupConfirmationDialog");
        if (!confirmation) return;
        if (typeof confirmation.showModal === "function") confirmation.showModal();
        else confirmation.setAttribute("open", "");
      });
      const closeBackupConfirmation = () => {
        const confirmation = byId("backupConfirmationDialog");
        if (!confirmation) return;
        if (typeof confirmation.close === "function") confirmation.close();
        else confirmation.removeAttribute("open");
      };
      byId("cancelBackupConfirmation")?.addEventListener("click", closeBackupConfirmation);
      byId("confirmBackupCreation")?.addEventListener("click", () => {
        closeBackupConfirmation();
        void controller.runBackup();
      });
      global.addEventListener("pagehide", () => {
        if (sessionTimer) global.clearInterval(sessionTimer);
        if (restoreTimer) global.clearInterval(restoreTimer);
        if (unsubscribe) unsubscribe();
        if (controller) controller.dispose();
      }, { once: true });
      logoutButton?.addEventListener("click", async () => {
        if (logoutButton.disabled) return;
        logoutButton.disabled = true;
        logoutButton.setAttribute("aria-busy", "true");
        if (logoutLabel) logoutLabel.textContent = "Ending session…";
        try { await controller.revoke(); } catch { /* Server-side privileged logout still runs. */ }
        try { await privilegedJson("/api/privileged-access/logout", "POST", {}); } catch { /* Always leave the protected page. */ }
        global.location.replace("privileged-login.html");
      });
    }).catch(() => { denied.hidden = false; });
  }

  const api = { init, createRestorePanel, FIXED_TARGET, CONFIRMATION, DESTINATIONS, confirmationFor, privilegedJson, verifyPrivilegedSession };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (global) global.BackupRecoveryPage = api;
  if (global && global.document) init(global.document);
})(typeof window !== "undefined" ? window : globalThis);
