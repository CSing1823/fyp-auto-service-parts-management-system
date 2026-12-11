(function attachProductionRestoreMonitor(global) {
  "use strict";

  const API_PREFIX = "/api/production-restore/dashboard";
  const STORAGE_KEY = "fyp-production-restore-monitor";
  const OPERATION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  const TOKEN = /^[A-Za-z0-9_.-]{1,4096}$/;

  function validCredentials(value) {
    return value && typeof value.operationId === "string" && OPERATION_ID.test(value.operationId) &&
      typeof value.token === "string" && TOKEN.test(value.token);
  }

  function restoreCredentials(storage) {
    try {
      const value = JSON.parse(storage.getItem(STORAGE_KEY));
      return validCredentials(value) ? value : null;
    } catch {
      return null;
    }
  }

  function createMonitor({ fetchImpl, apiOrigin = "", storage, onState, signals = () => new AbortController() }) {
    let credentials = null;
    let pending = null;
    let closed = false;

    function store(value) {
      try {
        if (value) storage.setItem(STORAGE_KEY, JSON.stringify(value));
        else storage.removeItem(STORAGE_KEY);
      } catch {
        // Browsers that block tab storage can still monitor until a reload.
      }
    }

    function detach() {
      pending?.abort();
      pending = null;
      credentials = null;
    }

    async function refresh() {
      if (!credentials || pending || closed) return false;
      const control = signals();
      const requested = credentials;
      pending = control;
      const timeout = global.setTimeout?.(() => control.abort(), 10000);
      try {
        const response = await fetchImpl(`${apiOrigin}${API_PREFIX}/${requested.operationId}`, {
          method: "GET",
          credentials: "omit",
          redirect: "error",
          referrerPolicy: "no-referrer",
          cache: "no-store",
          headers: { Accept: "application/json", Authorization: `Bearer ${requested.token}` },
          signal: control.signal
        });
        if (control !== pending) return false;
        if ([401, 403, 404, 410].includes(response.status)) {
          detach();
          store(null);
          onState({ kind: "denied" });
          return false;
        }
        if (!response.ok) throw new Error("Monitor is unavailable.");
        const data = await response.json();
        if (control !== pending) return false;
        if (data.operationId !== requested.operationId || !Number.isSafeInteger(data.epoch) || data.epoch < 0) {
          throw new Error("Monitor response is invalid.");
        }
        store(requested);
        onState({ kind: "online", data });
        return true;
      } catch {
        if (control === pending) onState({ kind: "offline" });
        return false;
      } finally {
        if (timeout !== undefined) global.clearTimeout(timeout);
        if (pending === control) pending = null;
      }
    }

    function connect(value) {
      if (closed || credentials || pending || !validCredentials(value)) return false;
      credentials = { operationId: value.operationId, token: value.token };
      onState({ kind: "connecting" });
      void refresh();
      return true;
    }

    function disconnect() {
      detach();
      store(null);
      onState({ kind: "idle" });
    }

    function dispose() {
      detach();
      closed = true;
    }

    return { connect, refresh, disconnect, dispose };
  }

  const api = { API_PREFIX, OPERATION_ID, validCredentials, createMonitor, restoreCredentials };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (global) global.ProductionRestoreMonitor = api;
})(typeof window !== "undefined" ? window : globalThis);
