"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");
const { createController: createRawController, canManageBackups } = require("../public/js/local-backup-dashboard.js");

let defaultOperationTicketCounter = 0;
function createController(options = {}) {
  const records = options.deviceStore || new Map();
  const storage = typeof records.put === "function" ? records : {
    get: async (key) => records.get(key),
    put: async (key, value) => { records.set(key, value); }
  };
  const innerFetch = options.fetchImpl || (async () => response(404, {}));
  const fetchImpl = async (url, requestOptions) => {
    if (url.endsWith("/pairing/device-challenge")) {
      return response(200, { challengeId: "synthetic-challenge-id", nonce: "c3ludGhldGljLW5vbmNl", expiresAt: "2030-01-01T00:01:00Z" });
    }
    return innerFetch(url, requestOptions);
  };
  return createRawController({
    ...options,
    getOperationTicket: options.getOperationTicket || (async () => `synthetic-operation-ticket-${++defaultOperationTicketCounter}`),
    cryptoApi: webcrypto,
    deviceStore: storage,
    fetchImpl
  });
}

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test("backup dashboard is limited to exact Admin role", () => {
  assert.equal(canManageBackups({ role: "Admin" }), true);
  assert.equal(canManageBackups({ role: "Staff" }), false);
  assert.equal(canManageBackups({ role: "admin" }), false);
  assert.equal(canManageBackups(null), false);
});

test("pairing requires explicit operator approval before protected requests use a token", async (t) => {
  const calls = [];
  let requestPoll = 0;
  const controller = createController({
    baseUrl: "http://agent.test",
    getAdminTicket: async () => "synthetic-admin-ticket",
    wait: async () => {},
    maxPairPolls: 3,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith("/health")) return response(200, { status: "online", version: "1.0.0" });
      if (url.endsWith("/pairing/request")) return response(202, { requestId: "pair-1", challenge: "123456", status: "pending" });
      if (url.endsWith("/pairing/request/pair-1")) {
        requestPoll += 1;
        return requestPoll === 1
          ? response(200, { status: "pending" })
          : response(200, { status: "approved", token: "synthetic-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      }
      if (url.endsWith("/backup/status")) return response(200, { execution: { status: "idle" } });
      if (url.includes("/backup/history")) return response(200, { items: [
        { verified: false, archive: "bad.archive.gz" },
        { verified: true, archive: "verified.archive.gz", completedAt: "2026-12-03T05:00:00Z" }
      ] });
      throw new Error(`Unexpected URL ${url}`);
    }
  });
  t.after(() => controller.dispose());

  assert.equal(await controller.pair(), true);
  assert.equal(controller.snapshot().paired, true);
  assert.equal(controller.snapshot().latestVerified.archive, "verified.archive.gz");
  assert.equal(calls.filter((call) => call.url.endsWith("/pairing/request/pair-1")).length, 2);
  assert.equal(JSON.parse(calls.find((call) => call.url.endsWith("/pairing/request")).options.body).ticket, "synthetic-admin-ticket");
  const enrollment = JSON.parse(calls.find((call) => call.url.endsWith("/pairing/request")).options.body);
  assert.deepEqual(Object.keys(enrollment.publicKey), ["kty", "crv", "x", "y"]);
  assert.equal(enrollment.deviceId.length, 64);
  assert.equal(enrollment.signature.length, 86);
  assert.match(calls.find((call) => call.url.endsWith("/pairing/request")).options.headers["X-FYP-Privileged-Ticket"], /^synthetic-operation-ticket-/);
  const canonicalBytes = new TextEncoder().encode(JSON.stringify(enrollment.publicKey));
  const digest = new Uint8Array(await webcrypto.subtle.digest("SHA-256", canonicalBytes));
  assert.equal(enrollment.deviceId, [...digest].map((value) => value.toString(16).padStart(2, "0")).join(""));
  const publicKey = await webcrypto.subtle.importKey("jwk", enrollment.publicKey, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
  const signature = Buffer.from(enrollment.signature.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  assert.equal(await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, signature,
    new TextEncoder().encode("fyp-local-agent-device-v1\nhttps://dashboard.invalid\nsynthetic-challenge-id\nc3ludGhldGljLW5vbmNl")), true);
  const protectedCall = calls.find((call) => call.url.endsWith("/backup/status"));
  assert.equal(protectedCall.options.credentials, "omit");
  assert.equal(protectedCall.options.mode, "cors");
  assert.equal(protectedCall.options.headers.Authorization, "Bearer synthetic-session-token");
  assert.match(protectedCall.options.headers["X-FYP-Privileged-Ticket"], /^synthetic-operation-ticket-/);
});

test("an enrolled device automatically reconnects with a fresh challenge and tickets without operator approval", async (t) => {
  const deviceRecords = new Map();
  let enrollmentRequestCount = 0;
  let approvalPolls = 0;
  let operationTickets = 0;
  let adminTickets = 0;
  const first = createController({
    baseUrl: "http://agent.test", origin: "https://dashboard.example", deviceStore: deviceRecords,
    getAdminTicket: async () => { adminTickets += 1; return "synthetic-admin-ticket"; },
    getOperationTicket: async () => { operationTickets += 1; return `synthetic-operation-ticket-${operationTickets}`; },
    wait: async () => {}, maxPairPolls: 1,
    fetchImpl: async (url) => {
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) { enrollmentRequestCount += 1; return response(202, { status: "pending", requestId: "first-request", challenge: "approval-challenge", code: "DEVICE_ENROLLMENT_APPROVAL_REQUIRED" }); }
      if (url.endsWith("/pairing/request/first-request")) { approvalPolls += 1; return response(200, { status: "approved", token: "synthetic-first-session-token", expiresAt: "2030-01-01T00:00:00Z" }); }
      if (url.endsWith("/backup/status")) return response(200, { execution: { status: "idle" } });
      if (url.includes("/backup/history")) return response(200, { items: [] });
      throw new Error(`Unexpected URL ${url}`);
    }
  });
  t.after(() => { first.dispose(); });
  assert.equal(await first.pair(), true);
  const stored = deviceRecords.get("enrollment:https://dashboard.example");
  assert.equal(stored.privateKey.extractable, false);
  assert.equal(Object.hasOwn(stored, "token"), false);
  const recordBefore = { deviceId: stored.deviceId, publicKey: stored.publicKey, privateKey: stored.privateKey };
  first.dispose();

  const second = createController({
    baseUrl: "http://agent.test", origin: "https://dashboard.example", deviceStore: deviceRecords,
    getAdminTicket: async () => { adminTickets += 1; return "synthetic-admin-ticket"; },
    getOperationTicket: async ({ method, path }) => {
      operationTickets += 1;
      if (path === "/pairing/request") assert.equal(method, "POST");
      return `synthetic-operation-ticket-${operationTickets}`;
    },
    fetchImpl: async (url, options) => {
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) {
        enrollmentRequestCount += 1;
        const body = JSON.parse(options.body);
        assert.equal(body.deviceId, recordBefore.deviceId);
        assert.deepEqual(body.publicKey, recordBefore.publicKey);
        return response(200, { status: "approved", code: "DEVICE_RECONNECTED", autoReconnected: true,
          token: "synthetic-reconnected-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      }
      if (url.endsWith("/backup/status")) return response(200, { execution: { status: "idle" } });
      if (url.includes("/backup/history")) return response(200, { items: [] });
      throw new Error(`Unexpected URL ${url}`);
    }
  });
  t.after(() => second.dispose());
  assert.equal(await second.pair(), true);
  assert.equal(second.snapshot().paired, true);
  assert.match(second.snapshot().message, /securely reconnected/i);
  assert.equal(enrollmentRequestCount, 2);
  assert.equal(approvalPolls, 1);
  assert.equal(adminTickets, 2);
  assert.equal(operationTickets, 7); // Enrollment, approval poll, protected status/history, then reconnect plus protected status/history.
  assert.equal(Object.hasOwn(deviceRecords.get("enrollment:https://dashboard.example"), "token"), false);
});

test("an already connected dashboard automatically reconnects after the Agent restarts", async (t) => {
  let agentReady = true;
  let pairingCalls = 0;
  let nextTimerId = 0;
  const timers = [];
  const controller = createController({
    baseUrl: "http://agent.test", getAdminTicket: async () => "synthetic-admin-ticket",
    getOperationTicket: async () => "synthetic-operation-ticket",
    wait: async () => {}, maxPairPolls: 1,
    setTimeout: (callback, delay) => { const item = { id: ++nextTimerId, callback, delay }; timers.push(item); return item.id; },
    clearTimeout: () => {},
    fetchImpl: async (url) => {
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) {
        pairingCalls += 1;
        return pairingCalls === 1
          ? response(202, { requestId: "first", challenge: "approval", status: "pending", code: "DEVICE_ENROLLMENT_APPROVAL_REQUIRED" })
          : response(200, { status: "approved", code: "DEVICE_RECONNECTED", autoReconnected: true,
            token: "synthetic-restarted-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      }
      if (url.endsWith("/pairing/request/first")) return response(200, { status: "approved", token: "synthetic-initial-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      if (["/backup/status", "/backup/history?limit=20"].some((path) => url.endsWith(path))) {
        if (!agentReady) throw new TypeError("Local Backup Agent restarted");
        return url.endsWith("/backup/status") ? response(200, { execution: { status: "idle" } }) : response(200, { items: [] });
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });
  t.after(() => controller.dispose());
  assert.equal(await controller.pair(), true);
  controller.startAutoConnect();
  agentReady = false;
  await controller.refreshProtectedData();
  assert.equal(controller.snapshot().paired, false);
  assert.equal(timers[0].delay, 1000);
  agentReady = true;
  timers[0].callback();
  for (let attempt = 0; attempt < 8 && !controller.snapshot().paired; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(controller.snapshot().paired, true);
  assert.match(controller.snapshot().message, /securely reconnected/i);
  assert.equal(pairingCalls, 2);
});

test("agent offline state is reported without retaining a token", async () => {
  const controller = createController({ fetchImpl: async () => { throw new TypeError("network unavailable"); } });
  assert.equal(await controller.checkHealth(), false);
  assert.equal(controller.snapshot().online, false);
  assert.match(controller.snapshot().message, /unavailable/i);
  assert.match(controller.snapshot().message, /local-network access/i);
});

test("automatic Agent detection retries with bounded backoff and supports cancellation", async () => {
  let healthCalls = 0;
  let timerId = 0;
  const scheduled = [];
  const cancelled = [];
  const controller = createController({
    baseUrl: "http://agent.test",
    fetchImpl: async (url) => {
      if (url.endsWith("/health")) { healthCalls += 1; throw new TypeError("browser blocked loopback access"); }
      throw new Error("Unexpected request");
    },
    retryDelays: [1000, 2000, 5000],
    setTimeout: (callback, delay) => { const timer = { id: ++timerId, callback, delay }; scheduled.push(timer); return timer.id; },
    clearTimeout: (id) => cancelled.push(id)
  });
  controller.startAutoConnect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(healthCalls, 1);
  assert.equal(scheduled[0].delay, 1000);
  scheduled[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(healthCalls, 2);
  assert.equal(scheduled[1].delay, 2000);
  controller.stopAutoConnect();
  assert.deepEqual(cancelled, [scheduled[1].id]);
  controller.dispose();
});

test("unavailable device trust state fails closed without automatic re-enrollment retries", async () => {
  let pairingRequests = 0;
  let timerCount = 0;
  const controller = createController({
    baseUrl: "http://agent.test",
    getAdminTicket: async () => "synthetic-admin-ticket",
    getOperationTicket: async () => "synthetic-operation-ticket",
    fetchImpl: async (url) => {
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) { pairingRequests += 1; return response(503, { code: "DEVICE_TRUST_STATE_UNAVAILABLE" }); }
      throw new Error(`Unexpected URL ${url}`);
    },
    setTimeout: () => { timerCount += 1; return timerCount; }
  });
  assert.equal(await controller.pair(), false);
  assert.equal(controller.snapshot().error, "device_trust_unavailable");
  assert.match(controller.snapshot().message, /trust record is unavailable/i);
  controller.startAutoConnect();
  assert.equal(pairingRequests, 1);
  assert.equal(timerCount, 0);
  controller.dispose();
});

test("privileged session expiry clears cached Agent data and does not schedule reconnect", async (t) => {
  let privilegedExpired = false;
  let redirectCount = 0;
  let timerCount = 0;
  const controller = createController({
    baseUrl: "http://agent.test", getAdminTicket: async () => "synthetic-admin-ticket",
    getOperationTicket: async () => {
      if (privilegedExpired) { const error = new Error("expired"); error.code = "privileged_session_expired"; throw error; }
      return "synthetic-operation-ticket";
    },
    wait: async () => {}, maxPairPolls: 1,
    onPrivilegedSessionExpired: () => { redirectCount += 1; },
    setTimeout: () => { timerCount += 1; return timerCount; },
    fetchImpl: async (url) => {
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) return response(202, { requestId: "p", challenge: "c", status: "pending" });
      if (url.endsWith("/pairing/request/p")) return response(200, { status: "approved", token: "synthetic-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      if (url.endsWith("/backup/status")) return response(200, { execution: { status: "idle" } });
      if (url.includes("/backup/history")) return response(200, { items: [{ verified: true, archive: "sensitive-history-item" }] });
      throw new Error(`Unexpected URL ${url}`);
    }
  });
  t.after(() => controller.dispose());
  assert.equal(await controller.pair(), true);
  controller.startAutoConnect();
  privilegedExpired = true;
  await controller.refreshProtectedData();
  assert.equal(controller.snapshot().paired, false);
  assert.equal(controller.snapshot().history.length, 0);
  assert.equal(controller.snapshot().error, "privileged_session_expired");
  assert.equal(redirectCount, 1);
  assert.equal(timerCount, 0);
});

test("pairing ticket retrieval failure never creates a local pairing request", async () => {
  let localPairRequests = 0;
  const controller = createController({
    baseUrl: "http://agent.test",
    getAdminTicket: async () => { throw new Error("unauthorized detail must not be surfaced"); },
    fetchImpl: async (url) => {
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) localPairRequests += 1;
      throw new Error("Unexpected request");
    }
  });
  assert.equal(await controller.pair(), false);
  assert.equal(localPairRequests, 0);
  assert.match(controller.snapshot().message, /Privileged pairing authorization expired/);
  controller.dispose();
});

test("an ended workflow without an explicit Verified manifest is not called a verified backup", async (t) => {
  const controller = createController({
    baseUrl: "http://agent.test",
    getAdminTicket: async () => "synthetic-admin-ticket",
    wait: async () => {},
    maxPairPolls: 1,
    fetchImpl: async (url) => {
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) return response(202, { requestId: "p", challenge: "c", status: "pending" });
      if (url.endsWith("/pairing/request/p")) return response(200, { status: "approved", token: "synthetic-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      if (url.endsWith("/backup/status")) return response(200, { execution: { status: "succeeded", verified: false } });
      if (url.includes("/backup/history")) return response(200, { items: [{ status: "succeeded", verified: false }] });
      throw new Error("Unexpected request");
    }
  });
  t.after(() => controller.dispose());
  await controller.pair();
  assert.equal(controller.snapshot().latestVerified, null);
  assert.equal(controller.snapshot().execution.verified, false);
});

test("backup success is accepted from the backend but only explicit verified status is surfaced as verified", async (t) => {
  let runRequested = false;
  const controller = createController({
    baseUrl: "http://agent.test",
    getAdminTicket: async () => "synthetic-admin-ticket",
    wait: async () => {},
    maxPairPolls: 1,
    fetchImpl: async (url) => {
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) return response(202, { requestId: "p", challenge: "c", status: "pending" });
      if (url.endsWith("/pairing/request/p")) return response(200, { status: "approved", token: "synthetic-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      if (url.endsWith("/backup/status")) return response(200, { execution: { status: "succeeded", verified: true, runId: "run-1" } });
      if (url.includes("/backup/history")) return response(200, { items: [{ status: "succeeded", verified: true, runId: "run-1", archive: "fyp_db_backup_2026-12-03_133843.archive.gz" }] });
      if (url.endsWith("/backup/run")) { runRequested = true; return response(202, { status: "running", runId: "run-2" }); }
      throw new Error("Unexpected request");
    }
  });
  t.after(() => controller.dispose());
  await controller.pair();
  assert.equal(await controller.runBackup(), true);
  assert.equal(runRequested, true);
  assert.equal(controller.snapshot().execution.verified, true);
});

test("duplicate backup requests are blocked while a request is in flight", async (t) => {
  let releaseRun;
  let runCalls = 0;
  const controller = createController({
    baseUrl: "http://agent.test",
    getAdminTicket: async () => "synthetic-admin-ticket",
    wait: async () => {},
    maxPairPolls: 2,
    fetchImpl: async (url) => {
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) return response(202, { requestId: "p", challenge: "c", status: "pending" });
      if (url.endsWith("/pairing/request/p")) return response(200, { status: "approved", token: "synthetic-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      if (url.endsWith("/backup/status")) return response(200, { execution: { status: "idle" } });
      if (url.includes("/backup/history")) return response(200, { items: [] });
      if (url.endsWith("/backup/run")) {
        runCalls += 1;
        return new Promise((resolve) => { releaseRun = () => resolve(response(202, { status: "running", runId: "r" })); });
      }
      throw new Error("Unexpected request");
    }
  });
  t.after(() => controller.dispose());
  await controller.pair();
  const first = controller.runBackup();
  await Promise.resolve();
  assert.equal(await controller.runBackup(), false);
  assert.equal(runCalls, 1);
  releaseRun();
  assert.equal(await first, true);
});

test("revocation clears the in-memory session and protected history", async (t) => {
  const controller = createController({
    baseUrl: "http://agent.test",
    getAdminTicket: async () => "synthetic-admin-ticket",
    wait: async () => {},
    maxPairPolls: 1,
    fetchImpl: async (url) => {
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) return response(202, { requestId: "p", challenge: "c", status: "pending" });
      if (url.endsWith("/pairing/request/p")) return response(200, { status: "approved", token: "synthetic-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      if (url.endsWith("/backup/status")) return response(200, { execution: null });
      if (url.includes("/backup/history")) return response(200, { items: [{ verified: true, archive: "a.gz" }] });
      if (url.endsWith("/pairing/revoke")) return response(200, { revoked: true });
      throw new Error("Unexpected request");
    }
  });
  t.after(() => controller.dispose());
  await controller.pair();
  assert.equal(controller.snapshot().paired, true);
  assert.equal(await controller.revoke(), true);
  assert.equal(controller.snapshot().paired, false);
  assert.equal(controller.snapshot().history.length, 0);
});

test("restore eligibility and status use paired protected endpoints and retain verified items only", async (t) => {
  const calls = [];
  let poll = 0;
  let eligibilityFailure = false;
  const controller = createController({
    baseUrl: "http://agent.test", getAdminTicket: async () => "synthetic-ticket", wait: async () => {}, maxPairPolls: 1,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) return response(202, { requestId: "p", challenge: "c", status: "pending" });
      if (url.endsWith("/pairing/request/p")) return response(200, { status: "approved", token: "synthetic-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      if (url.endsWith("/backup/status")) return response(200, { execution: { status: "idle" } });
      if (url.includes("/backup/history")) return response(200, { items: [] });
      if (url.endsWith("/restore/eligible")) return eligibilityFailure ? response(503, {}) : response(200, { items: [
        { archive: "good.archive.gz", verified: true }, { archive: "bad.archive.gz", verified: false }
      ] });
      if (url.endsWith("/restore/status")) return response(200, { agent: "online", restore: { restoreId: `r${poll++}`, status: "idle" } });
      throw new Error(`Unexpected request ${url}`);
    }
  });
  t.after(() => controller.dispose());
  await controller.pair();
  assert.equal(controller.snapshot().restoreEligibility, "idle");
  const refreshed = controller.refreshRestoreData();
  assert.equal(controller.snapshot().restoreEligibility, "loading");
  assert.equal(await refreshed, true);
  assert.equal(controller.snapshot().restoreEligibility, "ready");
  assert.deepEqual(controller.snapshot().restoreEligible.map((item) => item.archive), ["good.archive.gz"]);
  eligibilityFailure = true;
  assert.equal(await controller.refreshRestoreData(), false);
  assert.equal(controller.snapshot().restoreEligibility, "unavailable");
  assert.equal(controller.snapshot().restoreStatus, "ready");
  assert.equal(controller.snapshot().restore.restoreId, "r1");
  for (const call of calls.filter((entry) => entry.url.includes("/restore/"))) {
    assert.equal(call.options.headers.Authorization, "Bearer synthetic-session-token");
    assert.match(call.options.headers["X-FYP-Privileged-Ticket"], /^synthetic-operation-ticket-/);
  }
});

test("a slow restore refresh is not discarded by the next poll (no stuck Starting)", async (t) => {
  // Regression: each request waits for a ticket round trip (~3.5 s on production) while the page polls every 3 s.
  let statusCalls = 0;
  let releaseStatus;
  const controller = createController({
    baseUrl: "http://agent.test", getAdminTicket: async () => "synthetic-ticket", wait: async () => {}, maxPairPolls: 1,
    fetchImpl: async (url) => {
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) return response(202, { requestId: "p", challenge: "c", status: "pending" });
      if (url.endsWith("/pairing/request/p")) return response(200, { status: "approved", token: "synthetic-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      if (url.endsWith("/backup/status")) return response(200, { execution: { status: "idle" } });
      if (url.includes("/backup/history")) return response(200, { items: [] });
      if (url.endsWith("/restore/eligible")) return response(200, { items: [{ archive: "a.archive.gz", verified: true }] });
      if (url.endsWith("/restore/status")) {
        statusCalls += 1;
        await new Promise((resolve) => { releaseStatus = resolve; });
        return response(200, { restore: { restoreId: "r1", status: "completed" }, history: [] });
      }
      throw new Error(`Unexpected request ${url}`);
    }
  });
  t.after(() => controller.dispose());
  await controller.pair();
  const first = controller.refreshRestoreData();
  const overlapping = controller.refreshRestoreData();
  assert.equal(overlapping, first, "a poll during a running refresh reuses it");
  await new Promise(setImmediate);
  releaseStatus();
  assert.equal(await overlapping, true);
  assert.equal(statusCalls, 1);
  assert.equal(controller.snapshot().restoreStatus, "ready");
  assert.equal(controller.snapshot().restore.status, "completed");
});

test("every protected Agent request receives a fresh privileged operation ticket bound to method and exact path", async (t) => {
  const agentCalls = [];
  const ticketCalls = [];
  let completed = null;
  const controller = createController({
    baseUrl: "http://agent.test",
    getAdminTicket: async () => "synthetic-admin-ticket",
    getOperationTicket: async ({ method, path }) => {
      ticketCalls.push({ method, path });
      return `synthetic-operation-ticket-${ticketCalls.length}`;
    },
    wait: async () => {},
    maxPairPolls: 1,
    fetchImpl: async (url, options) => {
      agentCalls.push({ url, options });
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) return response(202, { requestId: "p", challenge: "c", status: "pending" });
      if (url.endsWith("/pairing/request/p")) return response(200, { status: "approved", token: "synthetic-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      if (url.endsWith("/backup/status")) return response(200, { execution: { status: "idle" } });
      if (url.includes("/backup/history")) return response(200, { items: [] });
      if (url.endsWith("/restore/eligible")) return response(200, { items: [{ archive: "verified.archive.gz", verified: true }] });
      if (url.endsWith("/restore/status")) return response(200, { restore: completed, history: completed ? [completed] : [] });
      if (url.endsWith("/restore/run")) {
        const { archive, target, clientRequestId: restoreId } = JSON.parse(options.body);
        completed = { restoreId, archive, target, status: "completed" };
        return response(202, { ...completed, status: "running" });
      }
      if (url.endsWith("/backup/run")) return response(202, { status: "running", runId: "run-1" });
      if (url.endsWith("/pairing/revoke")) return response(200, { revoked: true });
      throw new Error(`Unexpected URL ${url}`);
    }
  });
  t.after(() => controller.dispose());
  assert.equal(await controller.pair(), true);
  await controller.refreshRestoreData();
  assert.equal(await controller.runRestore({ archive: "verified.archive.gz", confirmTarget: "fyp_restore_test", confirmRestore: "RESTORE fyp_restore_test" }), true);
  assert.equal(await controller.runBackup(), true);
  assert.equal(await controller.revoke(), true);

  const protectedCalls = agentCalls.filter((call) => !call.url.endsWith("/health"));
  assert.equal(ticketCalls.length, protectedCalls.length);
  assert.deepEqual(ticketCalls.map(({ method, path }) => [method, path]), protectedCalls.map((call) => [call.options.method || "GET", new URL(call.url).pathname + new URL(call.url).search]));
  for (const call of protectedCalls) assert.match(call.options.headers["X-FYP-Privileged-Ticket"], /^synthetic-operation-ticket-/);
});

test("local restore requires an eligible Verified archive and exact target confirmation", async (t) => {
  const calls = [];
  const controller = createController({
    baseUrl: "http://agent.test", getAdminTicket: async () => "synthetic-ticket", wait: async () => {}, maxPairPolls: 1,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) return response(202, { requestId: "p", challenge: "c", status: "pending" });
      if (url.endsWith("/pairing/request/p")) return response(200, { status: "approved", token: "synthetic-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      if (url.endsWith("/backup/status")) return response(200, { execution: { status: "idle" } });
      if (url.includes("/backup/history")) return response(200, { items: [] });
      if (url.endsWith("/restore/eligible")) return response(200, { items: [{ archive: "verified.archive.gz", verified: true }] });
      if (url.endsWith("/restore/status")) return response(200, { restore: { status: "idle" } });
      if (url.endsWith("/restore/run")) {
        const { archive, target, clientRequestId: restoreId } = JSON.parse(options.body);
        return response(202, { restoreId, archive, target, status: "running" });
      }
      throw new Error(`Unexpected request ${url}`);
    }
  });
  t.after(() => controller.dispose());
  await controller.pair();
  await controller.refreshRestoreData();
  assert.equal(await controller.runRestore({ archive: "verified.archive.gz", confirmTarget: "wrong", confirmRestore: "RESTORE fyp_restore_test" }), false);
  assert.equal(await controller.runRestore({ archive: "verified.archive.gz", confirmTarget: "fyp_restore_test", confirmRestore: "RESTORE fyp_restore_test" }), true);
  const request = calls.find((call) => call.url.endsWith("/restore/run"));
  const { clientRequestId, ...argumentsSent } = JSON.parse(request.options.body);
  assert.deepEqual(argumentsSent, {
    archive: "verified.archive.gz", target: "fyp_restore_test", confirmTarget: "fyp_restore_test", confirmRestore: "RESTORE fyp_restore_test"
  });
  assert.match(clientRequestId, /^[0-9a-f-]{36}$/);
});

test("restore submits once immediately and reconciles a lost acknowledgement only by operation ID", async (t) => {
  const archive = "verified.archive.gz";
  const target = "fyp_restore_test";
  const form = { archive, confirmTarget: target, confirmRestore: `RESTORE ${target}` };
  const historical = { restoreId: "historical", archive, target, status: "completed" };
  let submission;
  let release;
  let statusResult = historical;
  let statusUnavailable = true;
  let eligibleUnavailable = false;
  let requestCount = 0;
  const controller = createController({
    baseUrl: "http://agent.test", getAdminTicket: async () => "synthetic-ticket", wait: async () => {}, maxPairPolls: 1,
    fetchImpl: async (url, options) => {
      if (url.endsWith("/health")) return response(200, { status: "online" });
      if (url.endsWith("/pairing/request")) return response(202, { requestId: "p", challenge: "c", status: "pending" });
      if (url.endsWith("/pairing/request/p")) return response(200, { status: "approved", token: "synthetic-session-token", expiresAt: "2030-01-01T00:00:00Z" });
      if (url.endsWith("/backup/status")) return response(200, { execution: { status: "idle" } });
      if (url.includes("/backup/history")) return response(200, { items: [] });
      if (url.endsWith("/restore/eligible")) return eligibleUnavailable ? response(503, {}) : response(200, { items: [{ archive, verified: true }] });
      if (url.endsWith("/restore/status")) return statusUnavailable ? response(503, {}) : response(200, { restore: statusResult, history: [historical] });
      if (url.endsWith("/restore/run")) {
        requestCount++;
        submission = JSON.parse(options.body);
        await new Promise((resolve) => { release = resolve; });
        throw new Error("transport lost after delivery");
      }
      throw new Error(`Unexpected request ${url}`);
    }
  });
  t.after(() => controller.dispose());
  await controller.pair();
  assert.equal(await controller.refreshRestoreData(), false);
  assert.equal(controller.snapshot().restoreEligibility, "ready");
  assert.equal(controller.snapshot().restoreStatus, "unavailable");
  assert.equal(await controller.runRestore(form), false);
  statusUnavailable = false;
  await controller.refreshRestoreData();
  assert.equal(controller.snapshot().restoreSubmission, null);
  const pending = controller.runRestore(form);
  assert.equal(controller.snapshot().restoreSubmission.status, "submitting");
  assert.equal(await controller.runRestore(form), false);
  await new Promise(setImmediate);
  assert.equal(requestCount, 1);
  release();
  assert.equal(await pending, false);
  assert.equal(controller.snapshot().restoreSubmission.status, "unknown");
  assert.equal(await controller.runRestore(form), false);
  statusResult = { restoreId: submission.clientRequestId, archive, target, status: "completed", durationMs: 100 };
  eligibleUnavailable = true;
  assert.equal(await controller.refreshRestoreData(), false);
  assert.equal(controller.snapshot().restoreSubmission.status, "completed");
  assert.equal(controller.snapshot().restoreStatus, "ready");
  assert.equal(controller.snapshot().restoreEligibility, "unavailable");
});
