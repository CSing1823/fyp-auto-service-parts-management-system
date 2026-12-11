(function attachProductionRestoreDashboard(global) {
  "use strict";

  function isMonitorMode(location = global.location) {
    return new URLSearchParams(location?.search || "").get("production-monitor") === "1";
  }

  function init(documentRef, client, view) {
    const node = (id) => documentRef.getElementById(id);
    const panel = node("productionRestorePanel");
    if (!panel || !client || !view) return null;
    const monitorMode = isMonitorMode();
    const apiOrigin = ["localhost", "127.0.0.1"].includes(global.location?.hostname) ? "http://127.0.0.1:3000" : "";
    const archive = node("productionArchiveSelect");
    const prepare = node("productionPrepare");
    const copyPlan = node("productionCopyPlanCommand");
    const message = node("productionMonitorMessage");
    const confirmation = node("productionConfirmation");
    const copy = node("productionCopyCommand");
    const command = node("productionHandoffCommand");
    const connect = node("productionMonitorConnect");
    const disconnect = node("productionMonitorDisconnect");
    const operationId = node("productionOperationId");
    const token = node("productionMonitorToken");
    let handoff = null;
    let availability = "checking";
    let availabilityPending = false;
    let paired = false;
    let archiveStatus = "idle";
    let preparedArchive = "";
    let copyingPlan = false;
    let copying = false;
    let archiveNames = [];
    let poll;

    function write(id, text) {
      const element = node(id);
      if (element.textContent !== text) element.textContent = text;
    }

    function renderArchives() {
      const selected = archive.value;
      const placeholder = !paired ? "Pair the Local Backup Agent to load Verified archives"
        : archiveStatus === "unavailable" ? "Verified archive list unavailable"
          : archiveStatus !== "ready" ? "Loading Verified archives"
            : archiveNames.length ? "Select a Verified archive" : "No Verified archives found";
      const options = [
        ["", placeholder],
        ...archiveNames.map((name) => [name, name])
      ];
      archive.replaceChildren(...options.map(([value, text]) => {
        const option = documentRef.createElement("option");
        option.value = value;
        option.textContent = text;
        return option;
      }));
      archive.value = archiveNames.includes(selected) ? selected : "";
      archive.disabled = availability !== "configured" || !paired || archiveStatus !== "ready" || !archiveNames.length;
      updatePreparation();
    }

    function prepareReason() {
      if (availability === "checking") return "Checking production dashboard configuration.";
      if (availability === "disabled") return "Production recovery is disabled in this environment.";
      if (availability === "configuration-required") return "Production dashboard configuration is incomplete.";
      if (availability !== "configured") return "Production dashboard availability could not be confirmed.";
      if (!paired) return "Pair the Local Backup Agent before preparing a restore.";
      if (archiveStatus === "unavailable") return "The Agent could not load the Verified archive list. Wait for the next refresh or reconnect the Agent.";
      if (archiveStatus !== "ready") return "Waiting for the Agent to load the Verified archive list.";
      if (!archiveNames.length) return "The Agent reported no eligible Verified archives.";
      if (!archiveNames.includes(archive.value)) return "Select a Verified archive to prepare a production restore.";
      return "";
    }

    function updatePreparation() {
      const blocked = prepareReason();
      const visible = !blocked && preparedArchive === archive.value;
      prepare.disabled = Boolean(blocked);
      prepare.setAttribute("aria-expanded", String(visible));
      node("productionPrepareHandoff").hidden = !visible;
      copyPlan.disabled = !visible || copyingPlan;
      write("productionPrepareReason", blocked);
      write("productionPlanCommand", visible ? `${view.COMMAND} publish-plan ${preparedArchive}` : "");
      if (!visible) {
        preparedArchive = "";
        write("productionPrepareCopyMessage", "");
      }
    }

    async function updateAvailability() {
      if (availabilityPending) return;
      availabilityPending = true;
      availability = "checking";
      write("productionAvailabilityBadge", "Checking availability");
      renderArchives();
      try {
        const response = await global.fetch(`${apiOrigin}${client.API_PREFIX}/availability`, {
          method: "GET", credentials: "include", redirect: "error", cache: "no-store", headers: { Accept: "application/json" }
        });
        if (!response.ok) throw new Error("Availability unavailable.");
        const status = await response.json();
        availability = status.enabled === true ? "configured" :
          status.enabled === false && ["configuration-required", "disabled"].includes(status.reason) ? status.reason : "unavailable";
        write("productionAvailabilityBadge", {
          configured: "Dashboard configured", "configuration-required": "Configuration required", disabled: "Disabled",
          unavailable: "Availability unconfirmed"
        }[availability]);
        write("productionAvailabilityMessage", availability === "configured"
          ? "The Agent confirms Atlas access, maintenance readiness, and operator authorization separately."
          : "Production recovery is unavailable in this environment. Review the activation requirements.");
      } catch {
        availability = "unavailable";
        write("productionAvailabilityBadge", "Availability unconfirmed");
        write("productionAvailabilityMessage", "Check the connection or ask the operator to verify production configuration.");
      } finally {
        availabilityPending = false;
        renderArchives();
      }
    }

    function renderPreview(data) {
      const preview = data.preview;
      const visible = view.validPreview(preview);
      node("productionPreview").hidden = !visible;
      if (!visible) return;
      write("productionPreviewArchive", preview.archive.filename);
      write("productionPreviewArchiveDigest", preview.archive.sha256);
      write("productionPreviewPlanDigest", preview.planDigest);
      write("productionPreviewState", preview.epoch === data.epoch
        ? "Preflight passed for the current maintenance epoch."
        : "This preview belongs to a previous epoch. Publish a new preflight before execution.");
      const rows = view.previewRows(preview);
      node("productionPreviewRows").replaceChildren(...rows.map((values) => {
        const row = documentRef.createElement("tr");
        for (const value of values) {
          const cell = documentRef.createElement("td");
          cell.textContent = value;
          row.appendChild(cell);
        }
        return row;
      }));
    }

    function updateCopy() {
      const confirmed = handoff && confirmation.value === handoff.phrase;
      copy.disabled = !confirmed || copying;
      command.hidden = !confirmed;
      write("productionHandoffCommand", confirmed ? handoff.command : "");
    }

    function setHandoff(next) {
      if (handoff?.command !== next?.command || handoff?.phrase !== next?.phrase) {
        confirmation.value = "";
        write("productionCopyMessage", "");
      }
      handoff = next;
      node("productionAgentHandoff").hidden = !handoff;
      write("productionConfirmationPhrase", handoff?.phrase || "");
      updateCopy();
    }

    function renderState(state) {
      const active = ["connecting", "online", "offline"].includes(state.kind);
      connect.disabled = active;
      operationId.readOnly = active;
      token.disabled = active;
      disconnect.hidden = !active;
      if (state.kind === "online") {
        const data = state.data;
        write("productionMonitorMessage", `Monitoring operation ${data.operationId} · epoch ${data.epoch}`);
        node("productionOperationSummary").hidden = false;
        const labels = view.progress(data);
        for (const [key, id] of Object.entries({
          maintenance: "productionMaintenanceState", drain: "productionDrainState", backup: "productionBackupState",
          execution: "productionExecutionState", verification: "productionVerificationState",
          recovery: "productionRecoveryState", release: "productionReleaseState", sms: "productionSmsHoldState"
        })) write(id, labels[key]);
        const recovered = Array.isArray(data.timeline) &&
          data.timeline.some((entry) => entry.event === "RECOVERY_ENTERED" && entry.epoch === data.epoch);
        write("productionNextStep", data.mode === "RECOVERY_REQUIRED"
          ? "Review the failed stage with the operator. Separately signed recovery is required before publishing a recovery preflight."
          : data.mode === "VERIFIED_AWAITING_RELEASE"
            ? "The independent proof is recorded. Release requires separate signed operator approval."
            : data.mode === "MAINTENANCE" && data.verification?.passed === true
              ? "The verifier proof passed. An independent operator must sign verification before release approval."
              : data.mode === "MAINTENANCE" && !view.validPreview(data.preview)
                ? recovered ? "Ask the approved Agent to run publish-recovery for the pinned archive."
                  : "No passing preflight is published. Check the Agent preflight results and publish a current plan."
                : "");
        renderPreview(data);
        setHandoff(view.handoff(data, client.OPERATION_ID));
        return;
      }
      setHandoff(null);
      if (state.kind !== "offline") {
        node("productionOperationSummary").hidden = true;
        node("productionPreview").hidden = true;
      }
      const statuses = {
        connecting: "Connecting to the operation monitor…",
        offline: "Connection lost. The last confirmed status may be stale. Reconnecting automatically.",
        denied: "The operation or token is unavailable. Request a fresh read-only token from the Agent.",
        idle: "Operation monitor disconnected."
      };
      if (message.textContent !== statuses[state.kind]) message.textContent = statuses[state.kind];
    }

    function initMonitor() {
      node("productionRestoreMonitorSlot").appendChild(panel);
      panel.hidden = false;
      node("productionRestoreMonitorRoot").hidden = false;
      node("productionArchivePlanning").hidden = true;
      node("productionMonitorControls").hidden = false;
      let storage;
      try { storage = global.sessionStorage; } catch { /* Monitoring remains available with tab storage blocked. */ }
      const monitor = client.createMonitor({ fetchImpl: global.fetch.bind(global), apiOrigin, storage, onState: renderState });
      function resume() {
        void monitor.refresh();
        if (!poll) poll = global.setInterval(() => { void monitor.refresh(); }, 5000);
      }
      node("productionMonitorForm").addEventListener("submit", (event) => {
        event.preventDefault();
        if (monitor.connect({ operationId: operationId.value.trim(), token: token.value.trim() })) token.value = "";
        else if (!connect.disabled) write("productionMonitorMessage", "Enter the operation ID and monitor token from the Agent.");
      });
      disconnect.addEventListener("click", () => { monitor.disconnect(); operationId.focus(); });
      global.addEventListener("online", () => { void monitor.refresh(); });
      global.addEventListener("pagehide", (event) => {
        global.clearInterval(poll);
        poll = undefined;
        if (!event.persisted) monitor.dispose();
      });
      global.addEventListener("pageshow", resume);
      const previous = client.restoreCredentials(storage);
      if (previous) {
        operationId.value = previous.operationId;
        monitor.connect(previous);
      }
      resume();
      void updateAvailability();
    }

    confirmation.addEventListener("input", updateCopy);
    copy.addEventListener("click", async () => {
      if (copy.disabled || !handoff) return;
      const selected = handoff.command;
      copying = true;
      updateCopy();
      try {
        await global.navigator.clipboard.writeText(selected);
        if (handoff?.command === selected) write("productionCopyMessage", "Command copied. Continue in the approved Agent terminal.");
      } catch {
        if (handoff?.command === selected) write("productionCopyMessage", "Clipboard unavailable. Select and copy the command above.");
      } finally {
        copying = false;
        updateCopy();
      }
    });
    archive.addEventListener("change", updatePreparation);
    prepare.addEventListener("click", () => {
      if (prepareReason()) return;
      preparedArchive = archive.value;
      updatePreparation();
    });
    copyPlan.addEventListener("click", async () => {
      if (copyingPlan || prepareReason() || preparedArchive !== archive.value) return;
      const selected = preparedArchive;
      copyingPlan = true;
      updatePreparation();
      try {
        await global.navigator.clipboard.writeText(`${view.COMMAND} publish-plan ${selected}`);
        if (preparedArchive === selected) write("productionPrepareCopyMessage", "Preflight command copied.");
      } catch {
        if (preparedArchive === selected) write("productionPrepareCopyMessage", "Clipboard unavailable. Select and copy the preflight command above.");
      } finally {
        copyingPlan = false;
        updatePreparation();
      }
    });
    if (monitorMode) initMonitor();
    else {
      const destination = node("restoreDestination");
      function displayDestination() {
        const production = destination.value === "production";
        panel.hidden = !production;
        node("localRestorePanel").hidden = production;
        if (production) void updateAvailability();
      }
      destination.addEventListener("change", displayDestination);
      displayDestination();
    }
    return {
      setArchiveState({ paired: nextPaired, status, items }) {
        const isPaired = nextPaired === true;
        const nextStatus = isPaired && ["loading", "ready", "unavailable"].includes(status) ? status : "idle";
        const names = [...new Set((nextStatus === "ready" && Array.isArray(items) ? items : []).filter((item) => item?.verified === true && typeof item.archive === "string" &&
          view.ARCHIVE.test(item.archive)).map((item) => item.archive))];
        if (paired === isPaired && archiveStatus === nextStatus && JSON.stringify(names) === JSON.stringify(archiveNames)) return;
        paired = isPaired;
        archiveStatus = nextStatus;
        archiveNames = names;
        renderArchives();
      }
    };
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { isMonitorMode };
  if (global) {
    const dashboard = global.document && init(global.document, global.ProductionRestoreMonitor, global.ProductionRestoreView);
    global.ProductionRestoreDashboard = { isMonitorMode, setArchiveState: dashboard?.setArchiveState };
  }
})(typeof window !== "undefined" ? window : globalThis);
