(function attachDevelopmentBackendReload(global) {
  "use strict";

  const BACKEND_ORIGIN = "http://127.0.0.1:3000";
  const INSTANCE_ENDPOINT = `${BACKEND_ORIGIN}/api/dev/backend-instance`;
  // Development mode has one approved origin: http://127.0.0.1:5501.
  const LOCAL_HOSTS = new Set(["127.0.0.1"]);
  const DEFAULT_POLL_INTERVAL_MS = 2500;

  function createWatcher(options = {}) {
    const location = options.location || global.location;
    const fetchImpl = options.fetchImpl || (global.fetch && global.fetch.bind(global));
    const reload = options.reload || (() => location && location.reload());
    const setIntervalImpl = options.setInterval || global.setInterval.bind(global);
    const clearIntervalImpl = options.clearInterval || global.clearInterval.bind(global);
    const pollIntervalMs = Number.isInteger(options.pollIntervalMs) && options.pollIntervalMs >= 1000
      ? options.pollIntervalMs
      : DEFAULT_POLL_INTERVAL_MS;
    const enabled = Boolean(location && LOCAL_HOSTS.has(String(location.hostname || "").toLowerCase()) && typeof fetchImpl === "function");

    let instanceId = null;
    let unavailable = false;
    let stopped = !enabled;
    let inFlight = false;
    let timer = null;
    let reloadRequested = false;

    function stop() {
      stopped = true;
      if (timer !== null) clearIntervalImpl(timer);
      timer = null;
    }

    async function check() {
      if (stopped || inFlight) return false;
      inFlight = true;
      try {
        const requestOptions = {
          method: "GET",
          mode: "cors",
          credentials: "omit",
          cache: "no-store",
          headers: { Accept: "application/json" }
        };
        if (global.Request && global.Request.prototype && "targetAddressSpace" in global.Request.prototype) {
          requestOptions.targetAddressSpace = "loopback";
        }
        if (global.AbortSignal && typeof global.AbortSignal.timeout === "function") {
          requestOptions.signal = global.AbortSignal.timeout(2000);
        }
        const response = await fetchImpl(INSTANCE_ENDPOINT, requestOptions);
        if (response.status === 404 || response.status === 403) {
          // The endpoint is intentionally absent in production and rejects unapproved local origins.
          stop();
          return false;
        }
        if (response.status === 503 || !response.ok) {
          unavailable = true;
          return false;
        }
        let result;
        try { result = await response.json(); } catch { result = null; }
        if (!result || typeof result.instanceId !== "string" || result.instanceId.length < 16 || result.ready !== true) {
          unavailable = true;
          return false;
        }

        const shouldReload = (instanceId !== null && instanceId !== result.instanceId) || unavailable;
        instanceId = result.instanceId;
        unavailable = false;
        if (shouldReload && !reloadRequested) {
          reloadRequested = true;
          stop();
          reload();
        }
        return true;
      } catch {
        unavailable = true;
        return false;
      } finally {
        inFlight = false;
      }
    }

    function start() {
      if (!enabled || timer !== null) return stop;
      void check();
      timer = setIntervalImpl(() => { void check(); }, pollIntervalMs);
      return stop;
    }

    return {
      enabled,
      start,
      stop,
      check,
      snapshot: () => ({ instanceId, unavailable, stopped, inFlight })
    };
  }

  const api = { createWatcher, BACKEND_ORIGIN, INSTANCE_ENDPOINT, DEFAULT_POLL_INTERVAL_MS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (global) global.DevBackendReload = api;
  if (global && global.document && global.location && LOCAL_HOSTS.has(String(global.location.hostname || "").toLowerCase())) {
    createWatcher().start();
  }
})(typeof window !== "undefined" ? window : globalThis);
