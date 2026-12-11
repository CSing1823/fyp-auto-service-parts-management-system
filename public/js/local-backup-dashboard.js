(function attachLocalBackupDashboard(global) {
  "use strict";

  const AGENT_ORIGIN = "http://127.0.0.1:4318";
  const ACTIVE_STATES = new Set(["starting", "running"]);
  const BLOCKING_RESTORE_STATES = new Set(["submitting", "starting", "running", "unknown", "interrupted", "uncertain"]);
  const TERMINAL_RESTORE_STATES = new Set(["completed", "failed", "unknown", "interrupted", "uncertain"]);
  const DEVICE_STORE_NAME = "fyp-local-backup-device-v1";
  const DEVICE_STORE_KEY = "enrollment";
  const DEVICE_CONTEXT = "fyp-local-agent-device-v1";

  function createDeviceStore(indexedDBApi) {
    if (!indexedDBApi || typeof indexedDBApi.open !== "function") return null;
    let databasePromise;
    function database() {
      if (!databasePromise) databasePromise = new Promise((resolve, reject) => {
        const openRequest = indexedDBApi.open(DEVICE_STORE_NAME, 1);
        openRequest.onupgradeneeded = () => openRequest.result.createObjectStore("devices");
        openRequest.onsuccess = () => resolve(openRequest.result);
        openRequest.onerror = () => reject(new Error("Secure browser device storage could not be opened."));
      });
      return databasePromise;
    }
    async function use(mode, action) {
      const db = await database();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction("devices", mode);
        const request = action(transaction.objectStore("devices"));
        let result;
        request.onsuccess = () => { result = request.result; };
        request.onerror = () => reject(new Error("Secure browser device storage request failed."));
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = () => reject(new Error("Secure browser device storage transaction failed."));
      });
    }
    return {
      get: (key) => use("readonly", (store) => store.get(key)),
      put: (key, value) => use("readwrite", (store) => store.put(value, key))
    };
  }

  function createController(options = {}) {
    const fetchImpl = options.fetchImpl || global.fetch.bind(global);
    const getAdminTicket = options.getAdminTicket || (async () => {
      if (typeof global.apiFetch !== "function") throw new Error("Admin pairing authorization is unavailable. Sign in again.");
      const response = await global.apiFetch("/api/local-backup/pairing-ticket", { method: "POST" });
      if (!response.ok) throw new Error("Admin pairing authorization was denied. Confirm your staff session and Admin role.");
      let data;
      try { data = await response.json(); } catch { throw new Error("Admin pairing authorization response was invalid."); }
      if (!data || typeof data.ticket !== "string" || data.ticket.length < 16) {
        throw new Error("Admin pairing authorization response was invalid.");
      }
      return data.ticket;
    });
    const getOperationTicket = options.getOperationTicket || (async () => {
      throw new Error("A privileged operation ticket is required for this request.");
    });
    const wait = options.wait || ((ms) => new Promise((resolve) => global.setTimeout(resolve, ms)));
    const scheduleTimeout = options.setTimeout || global.setTimeout.bind(global);
    const cancelTimeout = options.clearTimeout || global.clearTimeout.bind(global);
    const cryptoApi = options.cryptoApi || global.crypto;
    const deviceStore = options.deviceStore || createDeviceStore(global.indexedDB);
    const baseUrl = options.baseUrl || AGENT_ORIGIN;
    const dashboardOrigin = options.origin || (global.location && global.location.origin) || "https://dashboard.invalid";
    const maxPairPolls = Number.isInteger(options.maxPairPolls) ? options.maxPairPolls : 60;
    const pollIntervalMs = Number.isInteger(options.pollIntervalMs) ? options.pollIntervalMs : 2000;
    const retryDelays = Array.isArray(options.retryDelays) && options.retryDelays.length ? options.retryDelays : [1000, 2000, 5000, 10000, 30000];
    let token = null;
    let tokenExpiresAt = null;
    let pairedOrigin = null;
    let pollTimer = null;
    let busy = false;
    let disposed = false;
    let restoreRefresh = 0;
    let restoreRefreshInFlight = null;
    let autoEnabled = false;
    let autoTimer = null;
    let retryIndex = 0;
    let connectPromise = null;
    let authorizationExpired = false;
    const listeners = new Set();
    const state = {
      online: null,
      version: null,
      paired: false,
      pairing: false,
      reconnecting: false,
      approvalType: null,
      challenge: null,
      execution: null,
      history: [],
      latestVerified: null,
      retainedVerifiedCount: null,
      verifiedBackups: [],
      restoreEligible: [],
      restoreEligibility: "idle",
      restoreStatus: "idle",
      restoreHistory: [],
      restore: null,
      restoreSubmission: null,
      restoreMessage: "",
      error: null,
      message: "Checking Local Backup Agent availability…"
    };

    function snapshot() {
      return {
        ...state,
        execution: state.execution ? { ...state.execution } : null,
        history: [...state.history],
        verifiedBackups: [...state.verifiedBackups],
        restoreEligible: [...state.restoreEligible],
        restoreHistory: state.restoreHistory.map((record) => ({ ...record })),
        restoreSubmission: state.restoreSubmission ? { ...state.restoreSubmission } : null,
        restore: state.restore ? { ...state.restore } : null
      };
    }

    function publish(patch) {
      Object.assign(state, patch);
      const current = snapshot();
      for (const listener of listeners) listener(current);
    }

    function subscribe(listener) {
      listeners.add(listener);
      listener(snapshot());
      return () => listeners.delete(listener);
    }

    function clearSession() {
      restoreRefresh += 1;
      token = null;
      tokenExpiresAt = null;
      pairedOrigin = null;
      if (pollTimer !== null) global.clearInterval(pollTimer);
      pollTimer = null;
      publish({ paired: false, pairing: false, reconnecting: false, challenge: null, execution: null, history: [],
        latestVerified: null, retainedVerifiedCount: null, verifiedBackups: [], restoreEligible: [],
        restoreEligibility: "idle", restoreStatus: "idle", restoreHistory: [], restore: null });
    }

    function handlePrivilegedSessionExpiry(error) {
      if (authorizationExpired) return;
      authorizationExpired = true;
      stopAutoConnect();
      clearSession();
      publish({ reconnecting: false, message: "Your Privileged Staff session expired. Sign in again to reconnect.", error: "privileged_session_expired" });
      if (typeof options.onPrivilegedSessionExpired === "function") options.onPrivilegedSessionExpired(error);
    }

    async function request(path, requestOptions = {}) {
      const headers = { Accept: "application/json" };
      if (requestOptions.body !== undefined) headers["Content-Type"] = "application/json";
      if (requestOptions.auth) {
        if (!token || (tokenExpiresAt && Date.now() >= tokenExpiresAt)) {
          clearSession();
          throw new Error("The agent session expired. Pair the agent again.");
        }
        headers.Authorization = `Bearer ${token}`;
      }
      if (requestOptions.privileged) {
        let operationTicket;
        try { operationTicket = await getOperationTicket({ method: requestOptions.method || "GET", path }); }
        catch (error) {
          if (error && error.code === "privileged_session_expired") handlePrivilegedSessionExpiry(error);
          throw error;
        }
        if (typeof operationTicket !== "string" || operationTicket.length < 16) {
          throw new Error("Privileged operation authorization failed. Sign in again.");
        }
        headers["X-FYP-Privileged-Ticket"] = operationTicket;
      }
      let response;
      try {
        const fetchOptions = {
          method: requestOptions.method || "GET",
          mode: "cors",
          credentials: "omit",
          cache: "no-store",
          headers,
          ...(requestOptions.body === undefined ? {} : { body: JSON.stringify(requestOptions.body) })
        };
        if (global.Request && global.Request.prototype && "targetAddressSpace" in global.Request.prototype) {
          fetchOptions.targetAddressSpace = "loopback";
        }
        response = await fetchImpl(`${baseUrl}${path}`, fetchOptions);
      } catch {
        publish({ online: false, error: "agent_offline", message: "Local Backup Agent is unavailable. Check that it is running on the operator laptop." });
        const error = new Error("Local Backup Agent is unavailable. Check that it is running and that browser local-network access is allowed.");
        error.code = "agent_unavailable";
        error.deliveryUncertain = true;
        throw error;
      }
      let data = {};
      try { data = await response.json(); } catch { /* Ignore non-JSON responses. */ }
      const acceptedStatuses = requestOptions.acceptedStatuses || [];
      if (!response.ok && !acceptedStatuses.includes(response.status)) {
        if (response.status === 401 && requestOptions.auth) clearSession();
        const code = data && typeof data.code === "string" ? data.code : null;
        const message = code === "DEVICE_TRUST_STATE_UNAVAILABLE"
          ? "The Agent device trust record is unavailable. Automatic reconnect stopped; inspect the local Agent before re-enrolling."
          : errorsForStatus(response.status);
        const error = new Error(message);
        error.status = response.status;
        error.code = code;
        error.agentResponse = true;
        throw error;
      }
      publish({ online: true, error: null });
      return data;
    }

    function errorsForStatus(status) {
      const errors = {
        401: "The Agent session expired or was revoked. Reconnecting securely.",
        403: "The Agent rejected this Dashboard origin or request. Check the operator's origin allowlist.",
        409: "A backup is already running or an unresolved execution prevents another run.",
        429: "The Local Backup Agent is temporarily rate limiting requests. Try again shortly.",
        503: "The Local Backup Agent is not ready to accept this request."
      };
      return errors[status] || `Local Backup Agent request failed (${status}).`;
    }

    async function checkHealth() {
      try {
        const health = await request("/health");
        publish({ online: health.status === "online", version: typeof health.version === "string" ? health.version : null,
          message: health.status === "online" ? "Local Backup Agent is online." : "Local Backup Agent is not ready.", error: null });
        return health.status === "online";
      } catch (error) {
        publish({ online: false, message: error.message, error: "agent_offline" });
        return false;
      }
    }

    async function refreshProtectedData() {
      if (!token) return;
      try {
        const [status, historyResult] = await Promise.all([
          request("/backup/status", { auth: true, privileged: true }),
          request("/backup/history?limit=20", { auth: true, privileged: true })
        ]);
        const execution = status.execution || null;
        const history = Array.isArray(historyResult.items) ? historyResult.items : [];
        const verifiedBackups = Array.isArray(status.verifiedBackups)
          ? status.verifiedBackups.filter((item) => item && item.verified === true)
          : history.filter((item) => item && item.verified === true);
        const latestVerified = verifiedBackups[0] || history.find((item) => item && item.verified === true) ||
          (execution && execution.verified === true ? execution : null);
        publish({ execution, history, latestVerified, verifiedBackups,
          retainedVerifiedCount: Number.isSafeInteger(status.retainedVerifiedCount) && status.retainedVerifiedCount >= 0
            ? status.retainedVerifiedCount
            : null,
          online: true, error: null,
          message: execution && ACTIVE_STATES.has(execution.status) ? "Backup is running. Keep the agent online until validation finishes." : "Agent connected." });
        if (execution && ACTIVE_STATES.has(execution.status)) return;
      } catch (error) {
        if (error && error.code === "privileged_session_expired") {
          handlePrivilegedSessionExpiry(error);
          return;
        }
        publish({ message: error.message, error: "agent_request_failed" });
        if (error.status === 401 || error.code === "agent_unavailable") {
          clearSession();
          scheduleReconnect();
        }
      }
    }

    function encodeBase64Url(bytes) {
      let binary = "";
      for (const value of bytes) binary += String.fromCharCode(value);
      return global.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    }

    function canonicalPublicJwk(jwk) {
      if (!jwk || jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string") {
        throw new Error("The browser could not create a valid device identity.");
      }
      return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
    }

    const deviceRecordKey = `enrollment:${dashboardOrigin}`;

    async function getDeviceRecord() {
      if (!cryptoApi || !cryptoApi.subtle || !deviceStore) {
        throw new Error("Secure browser device storage is unavailable. Use a supported browser with IndexedDB and WebCrypto enabled.");
      }
      let record = await deviceStore.get(deviceRecordKey);
      if (record && (!record.privateKey || record.privateKey.extractable !== false || !record.publicKey || !record.deviceId)) {
        const error = new Error("The saved device identity is invalid. Use the explicit re-enrollment recovery control after checking the local Agent.");
        error.code = "device_identity_invalid";
        throw error;
      }
      if (!record) {
        const keyPair = await cryptoApi.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
        const publicKey = canonicalPublicJwk(await cryptoApi.subtle.exportKey("jwk", keyPair.publicKey));
        const digest = new Uint8Array(await cryptoApi.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(publicKey))));
        const deviceId = [...digest].map((value) => value.toString(16).padStart(2, "0")).join("");
        record = { origin: dashboardOrigin, deviceId, publicKey, privateKey: keyPair.privateKey,
          pendingRequestId: null, pendingChallenge: null, reEnrollment: false };
        await deviceStore.put(deviceRecordKey, record);
      }
      if (record.origin !== dashboardOrigin) throw new Error("This saved device identity belongs to a different Dashboard origin.");
      return record;
    }

    async function signedDeviceProof(record, challenge) {
      if (!challenge || typeof challenge.challengeId !== "string" || typeof challenge.nonce !== "string") {
        throw new Error("The Local Backup Agent returned an invalid device challenge.");
      }
      const message = `${DEVICE_CONTEXT}\n${dashboardOrigin}\n${challenge.challengeId}\n${challenge.nonce}`;
      const signature = await cryptoApi.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, record.privateKey,
        new TextEncoder().encode(message));
      return encodeBase64Url(new Uint8Array(signature));
    }

    async function saveDeviceRecord(record) {
      await deviceStore.put(deviceRecordKey, record);
    }

    function startProtectedPolling() {
      if (pollTimer !== null) global.clearInterval(pollTimer);
      pollTimer = global.setInterval(refreshProtectedData, 10000);
    }

    async function installToken(result, autoReconnected) {
      if (!result || typeof result.token !== "string" || result.token.length < 16) {
        throw new Error("The Local Backup Agent returned an invalid session response.");
      }
      token = result.token;
      tokenExpiresAt = Number.isFinite(Date.parse(result.expiresAt)) ? Date.parse(result.expiresAt) : null;
      pairedOrigin = dashboardOrigin;
      retryIndex = 0;
      publish({ paired: true, pairing: false, reconnecting: false, challenge: null, approvalType: null,
        message: autoReconnected ? "Agent securely reconnected using this browser's enrolled device identity." : "Local operator approval confirmed. Agent connected.", error: null });
      await refreshProtectedData();
      if (autoReconnected) publish({ message: "Agent securely reconnected using this browser's enrolled device identity.", error: null });
      startProtectedPolling();
      return true;
    }

    async function pollPendingApproval(record) {
      const requestId = record.pendingRequestId;
      if (!requestId) return false;
      const isTrustRecovery = record.trustRecovery === true;
      const isReEnrollment = record.reEnrollment === true;
      publish({ pairing: true, reconnecting: false, challenge: record.pendingChallenge || null,
        approvalType: isTrustRecovery ? "trust-recovery" : isReEnrollment ? "reenrollment" : "enrollment",
        message: isTrustRecovery ? "The local Agent requires explicit operator approval to recover its device trust record." :
          isReEnrollment ? "Waiting for local approval to replace this browser's device enrollment." : "Waiting for initial local operator approval." });
      for (let attempt = 0; attempt < maxPairPolls && !disposed; attempt += 1) {
        await wait(pollIntervalMs);
        const result = await request(`/pairing/request/${encodeURIComponent(requestId)}`, { privileged: true, acceptedStatuses: [404, 410] });
        if (result.status === "approved" && typeof result.token === "string") {
          record.pendingRequestId = null;
          record.pendingChallenge = null;
          record.reEnrollment = false;
          record.trustRecovery = false;
          await saveDeviceRecord(record);
          return installToken(result, false);
        }
        if (["denied", "expired", "revoked"].includes(result.status) || !result.status) {
          record.pendingRequestId = null;
          record.pendingChallenge = null;
          record.trustRecovery = false;
          await saveDeviceRecord(record);
          publish({ pairing: false, challenge: null, approvalType: null,
            message: result.status ? `Local operator ${result.status} the device enrollment request.` : "The previous approval request is no longer available. A fresh secure request will be started.",
            error: result.status ? `pairing_${result.status}` : null });
          return false;
        }
      }
      publish({ pairing: false, challenge: record.pendingChallenge || null, approvalType: isTrustRecovery ? "trust-recovery" : isReEnrollment ? "reenrollment" : "enrollment",
        message: "Approval is still pending. The request can resume while it remains valid.", error: null });
      return false;
    }

    async function establishDeviceSession() {
      if (connectPromise) return connectPromise;
      connectPromise = (async () => {
        if (busy || state.paired || disposed) return false;
        busy = true;
        try {
          if (!(await checkHealth())) return false;
          publish({ reconnecting: true, pairing: false, message: "Checking this browser's secure Agent enrollment…", error: null });
          const record = await getDeviceRecord();
          if (record.pendingRequestId) return await pollPendingApproval(record);
          const challenge = await request("/pairing/device-challenge");
          const signature = await signedDeviceProof(record, challenge);
          let adminTicket;
          try { adminTicket = await getAdminTicket(); }
          catch (cause) {
            if (cause && cause.code === "privileged_session_expired") throw cause;
            const error = new Error("Privileged pairing authorization expired. Sign in again to reconnect.");
            error.code = "privileged_session_expired";
            throw error;
          }
          const requestData = await request("/pairing/request", {
            method: "POST",
            body: { ticket: adminTicket, challengeId: challenge.challengeId, nonce: challenge.nonce,
              deviceId: record.deviceId, publicKey: record.publicKey, signature },
            privileged: true,
            acceptedStatuses: [202]
          });
          adminTicket = null;
          if (requestData.code === "DEVICE_RECONNECTED" && requestData.autoReconnected === true && requestData.status === "approved") {
            return await installToken(requestData, true);
          }
          if (requestData.status !== "pending" || typeof requestData.requestId !== "string" || typeof requestData.challenge !== "string") {
            throw new Error("The Agent returned an invalid device enrollment response.");
          }
          record.pendingRequestId = requestData.requestId;
          record.pendingChallenge = requestData.challenge;
          record.reEnrollment = requestData.code === "DEVICE_REENROLLMENT_APPROVAL_REQUIRED" || requestData.reEnrollment === true;
          record.trustRecovery = requestData.code === "DEVICE_TRUST_RECOVERY_APPROVAL_REQUIRED" || requestData.recovery === true;
          await saveDeviceRecord(record);
          return await pollPendingApproval(record);
        } catch (error) {
          if (error && error.code === "privileged_session_expired") handlePrivilegedSessionExpiry(error);
          publish({ reconnecting: false, pairing: false, challenge: null, message: error.message,
            error: error.code === "DEVICE_TRUST_STATE_UNAVAILABLE" ? "device_trust_unavailable" :
              error.code === "privileged_session_expired" ? "privileged_session_expired" : "connection_failed" });
          return false;
        } finally {
          busy = false;
          connectPromise = null;
        }
      })();
      return connectPromise;
    }

    async function pair() { return establishDeviceSession(); }

    function scheduleReconnect(delay) {
      if (!autoEnabled || disposed || autoTimer !== null || state.paired ||
          ["device_trust_unavailable", "privileged_session_expired"].includes(state.error)) return;
      const selectedDelay = Number.isFinite(delay) ? delay : retryDelays[Math.min(retryIndex, retryDelays.length - 1)];
      retryIndex = Math.min(retryIndex + 1, retryDelays.length - 1);
      autoTimer = scheduleTimeout(() => {
        autoTimer = null;
        void establishDeviceSession().then((connected) => {
          if (connected) retryIndex = 0;
          else scheduleReconnect();
        });
      }, selectedDelay);
      publish({ reconnecting: true, message: "Agent connection will retry automatically with a short backoff.", error: null });
    }

    function startAutoConnect() {
      autoEnabled = true;
      retryIndex = 0;
      if (!state.paired) void establishDeviceSession().then((connected) => { if (!connected) scheduleReconnect(); });
      return stopAutoConnect;
    }

    function stopAutoConnect() {
      autoEnabled = false;
      if (autoTimer !== null) cancelTimeout(autoTimer);
      autoTimer = null;
    }
    async function revoke() {
      stopAutoConnect();
      if (!token) { clearSession(); return true; }
      try {
        await request("/pairing/revoke", { method: "POST", body: {}, auth: true, privileged: true });
      } catch (error) {
        publish({ message: error.message, error: "revoke_failed" });
        return false;
      }
      clearSession();
      publish({ message: "Agent session disconnected.", error: null, execution: null, history: [], latestVerified: null,
        retainedVerifiedCount: null, verifiedBackups: [], restoreEligible: [], restore: null });
      return true;
    }

    function dispose() {
      stopAutoConnect();
      if (pollTimer !== null) global.clearInterval(pollTimer);
      pollTimer = null;
      token = null;
      tokenExpiresAt = null;
      pairedOrigin = null;
    }

    async function runBackup() {
      if (busy || !token || !state.paired || (state.execution && ACTIVE_STATES.has(state.execution.status)) ||
          BLOCKING_RESTORE_STATES.has(state.restore?.status) || BLOCKING_RESTORE_STATES.has(state.restoreSubmission?.status)) return false;
      busy = true;
      publish({ error: null, message: "Submitting backup request…" });
      try {
        const result = await request("/backup/run", { method: "POST", body: {}, auth: true, privileged: true });
        publish({ execution: { ...(state.execution || {}), runId: result.runId || null, status: result.status || "starting" },
          message: "Backup request accepted. Waiting for full validation." });
        await refreshProtectedData();
        return true;
      } catch (error) {
        publish({ message: error.message, error: "backup_request_failed" });
        return false;
      } finally {
        busy = false;
      }
    }

    // One refresh at a time: each request needs a ticket round trip to the backend (often > 3 s), so a
    // new poll superseding the running one would discard every result and leave the page on "Starting".
    function refreshRestoreData() {
      if (!token || !state.paired) return Promise.resolve(false);
      if (restoreRefreshInFlight) return restoreRefreshInFlight;
      restoreRefreshInFlight = loadRestoreData().finally(() => { restoreRefreshInFlight = null; });
      return restoreRefreshInFlight;
    }

    async function loadRestoreData() {
      const requestedToken = token;
      const refresh = ++restoreRefresh;
      const current = () => token === requestedToken && state.paired && refresh === restoreRefresh;
      publish({
        restoreEligibility: state.restoreEligibility === "ready" ? "ready" : "loading",
        restoreStatus: state.restoreStatus === "ready" ? "ready" : "loading"
      });
      const eligibility = request("/restore/eligible", { auth: true, privileged: true }).then((result) => {
        if (!current()) return false;
        if (!Array.isArray(result.items)) throw new Error("Restore archive list is unavailable.");
        publish({ restoreEligible: result.items.filter((item) => item?.verified === true), restoreEligibility: "ready" });
        return true;
      }).catch(() => {
        if (current()) publish({ restoreEligibility: "unavailable" });
        return false;
      });
      const status = request("/restore/status", { auth: true, privileged: true }).then((result) => {
        if (!current()) return false;
        if (!Object.prototype.hasOwnProperty.call(result, "restore")) throw new Error("Restore status is unavailable.");
        const restore = result.restore || null;
        const restoreHistory = Array.isArray(result.history) ? result.history : [];
        const submission = state.restoreSubmission;
        const submittedResult = submission && [restore, ...restoreHistory].find((record) => record?.restoreId === submission.restoreId);
        const patch = { restoreStatus: "ready", restore, restoreHistory };
        if (submittedResult) {
          patch.restoreSubmission = submittedResult;
          patch.restoreMessage = "";
        }
        publish(patch);
        return true;
      }).catch(() => {
        if (current()) publish({ restoreStatus: "unavailable" });
        return false;
      });
      const [eligibilityReady, statusReady] = await Promise.all([eligibility, status]);
      return eligibilityReady && statusReady;
    }

    async function runRestore({ archive, target = "fyp_restore_test", confirmTarget, confirmRestore } = {}) {
      // Local keeps its fixed phrase; Atlas drill and production include the archive filename.
      const fixedTarget = ["fyp_restore_test", "fyp_db_restore_drill", "fyp_db"].includes(target) ? target : null;
      const phrase = fixedTarget === "fyp_restore_test" ? `RESTORE ${fixedTarget}` : `RESTORE ${fixedTarget} ${archive}`;
      const eligible = state.restoreEligible.some((item) => item && item.verified === true && item.archive === archive);
      if (busy || BLOCKING_RESTORE_STATES.has(state.restore?.status) || BLOCKING_RESTORE_STATES.has(state.restoreSubmission?.status)) return false;
      if (!token || !state.paired || !eligible || !fixedTarget || state.restoreEligibility !== "ready" || state.restoreStatus !== "ready" ||
          confirmTarget !== fixedTarget || confirmRestore !== phrase || ACTIVE_STATES.has(state.execution?.status)) {
        publish({ restoreMessage: "Select a Verified archive and complete both restore confirmations before continuing." });
        return false;
      }
      const restoreId = cryptoApi?.randomUUID?.();
      if (!restoreId) {
        publish({ restoreMessage: "Restore submission requires a secure browser context." });
        return false;
      }
      const submission = { restoreId, archive, target: fixedTarget, status: "submitting" };
      busy = true;
      publish({ restoreSubmission: submission, restoreMessage: "Submitting restore request." });
      try {
        const result = await request("/restore/run", {
          method: "POST",
          body: { archive, target: fixedTarget, confirmTarget: fixedTarget, confirmRestore: phrase, clientRequestId: restoreId },
          auth: true,
          privileged: true
        });
        if (result.restoreId !== restoreId || !ACTIVE_STATES.has(result.status)) {
          const error = new Error("The Agent did not return the expected restore acknowledgment.");
          error.deliveryUncertain = true;
          throw error;
        }
        if (state.restoreSubmission?.status === "submitting") {
          publish({ restoreSubmission: result, restoreMessage: "Restore accepted. Keep the Agent online." });
        }
        return true;
      } catch (error) {
        if (state.restoreSubmission?.status === "submitting") {
          const uncertain = error.deliveryUncertain || (error.agentResponse && error.status >= 500);
          publish(uncertain
            ? { restoreSubmission: { ...submission, status: "unknown", errorCategory: "restore_acknowledgment_uncertain" },
                restoreMessage: "The restore outcome could not be confirmed. Keep the Agent online and do not resubmit." }
            : { restoreSubmission: null, restoreStatus: "unavailable", restoreMessage: error.message });
        }
        return false;
      } finally {
        busy = false;
        await refreshRestoreData();
      }
    }

    function dismissRestoreResult(restoreId) {
      const result = state.restoreSubmission;
      if (result?.restoreId === restoreId && TERMINAL_RESTORE_STATES.has(result.status) && !BLOCKING_RESTORE_STATES.has(result.status)) {
        publish({ restoreSubmission: null, restoreMessage: "" });
      }
    }

    return { subscribe, snapshot, checkHealth, pair, startAutoConnect, stopAutoConnect, revoke, runBackup, refreshProtectedData,
      refreshRestoreData, runRestore, dismissRestoreResult, dispose,
      get pairedOrigin() { return pairedOrigin; } };
  }

  function formatTimestamp(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "Unknown time" : date.toLocaleString("en-MY", { timeZone: "Asia/Kuala_Lumpur" });
  }

  function formatBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes <= 0) return "size unavailable";
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function canManageBackups(user) {
    return Boolean(user && user.role === "Admin");
  }

  function initializeLocalBackupDashboard() {
    const row = document.getElementById("localBackupAdminRow");
    if (!row) return;
    Promise.resolve(global.authSessionReady).then((user) => {
      if (!canManageBackups(user)) return;
      row.hidden = false;
      const status = document.getElementById("backupAgentStatus");
      const message = document.getElementById("backupAgentMessage");
      const pairPanel = document.getElementById("backupPairingPanel");
      const challenge = document.getElementById("backupPairingChallenge");
      const pairButton = document.getElementById("pairBackupAgentButton");
      const runButton = document.getElementById("runBackupButton");
      const revokeButton = document.getElementById("revokeBackupAgentButton");
      const executionPanel = document.getElementById("backupExecutionPanel");
      const executionStatus = document.getElementById("backupExecutionStatus");
      const executionRunId = document.getElementById("backupExecutionRunId");
      const executionStage = document.getElementById("backupExecutionStage");
      const historyList = document.getElementById("backupHistoryList");
      const latest = document.getElementById("latestVerifiedBackup");
      const controller = createController();

      const setMessage = (text, isError) => {
        message.textContent = text || "";
        message.hidden = !text;
        message.classList.toggle("is-error", Boolean(isError));
        message.classList.toggle("is-info", Boolean(text) && !isError);
      };

      controller.subscribe((state) => {
        status.textContent = state.online === true ? `Agent online${state.version ? ` · v${state.version}` : ""}`
          : state.online === false ? "Agent offline" : "Agent not checked";
        status.classList.toggle("is-online", state.online);
        status.classList.toggle("is-offline", !state.online);
        pairButton.disabled = state.pairing || state.paired;
        pairButton.textContent = state.pairing ? "Pairing…" : state.paired ? "Paired" : "Pair Agent";
        runButton.disabled = !state.paired || Boolean(state.execution && ACTIVE_STATES.has(state.execution.status));
        revokeButton.hidden = !state.paired;
        pairPanel.hidden = !state.pairing;
        challenge.textContent = state.challenge || "";
        setMessage(state.message, Boolean(state.error));

        if (state.execution) {
          executionPanel.hidden = false;
          executionRunId.textContent = state.execution.runId ? `Run ID: ${state.execution.runId}` : "";
          executionStage.textContent = typeof state.execution.stage === "string" ? `Stage: ${state.execution.stage}` : "";
          if (state.execution.status === "succeeded" && state.execution.verified === true) executionStatus.textContent = "Verified backup completed";
          else if (state.execution.status === "succeeded") executionStatus.textContent = "Workflow completed; verification is not confirmed";
          else if (state.execution.status === "running" || state.execution.status === "starting") executionStatus.textContent = "Backup running";
          else if (state.execution.status === "failed") executionStatus.textContent = "Backup failed";
          else if (state.execution.status === "unknown") executionStatus.textContent = "Backup outcome unknown";
          else executionStatus.textContent = "Backup status unavailable";
        } else executionPanel.hidden = true;

        if (state.latestVerified && state.latestVerified.verified === true) {
          const item = state.latestVerified;
          latest.textContent = `${item.archive || "Archive"} · ${formatTimestamp(item.completedAt || item.startedAt)} · ${formatBytes(item.archiveSizeBytes)}`;
        } else latest.textContent = "No verified backup recorded.";

        if (state.history.length === 0) {
          historyList.textContent = state.paired ? "No backup history is available." : "Pair the agent to load backup history.";
        } else {
          historyList.replaceChildren(...state.history.slice(0, 20).map((item) => {
            const line = document.createElement("div");
            line.className = "backup-history-item";
            const title = document.createElement("span");
            title.textContent = item.archive || "Backup run";
            const detail = document.createElement("span");
            detail.className = item.verified === true ? "backup-history-verified" : "backup-history-unverified";
            detail.textContent = `${item.verified === true ? "Verified" : item.status === "failed" ? "Failed" : "Not verified"} · ${formatTimestamp(item.completedAt || item.startedAt)}`;
            line.append(title, detail);
            return line;
          }));
        }
      });

      pairButton.addEventListener("click", () => { void controller.pair(); });
      runButton.addEventListener("click", () => { void controller.runBackup(); });
      revokeButton.addEventListener("click", () => { void controller.revoke(); });
      global.localBackupDashboard = controller;
    }).catch(() => { /* The existing auth module redirects when the session is invalid. */ });
  }

  const api = { createController, initializeLocalBackupDashboard, formatTimestamp, formatBytes, canManageBackups };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (global) global.LocalBackupDashboard = api;
  if (global && global.document) initializeLocalBackupDashboard();
})(typeof window !== "undefined" ? window : globalThis);
