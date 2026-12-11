"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { createLocalBackupAgent, isTrustedRequest, verifyDashboardPairingTicket, verifyDashboardOperationTicket, requiresOperationTicket, isLocalBackupDevelopmentMode, startupFailureCategory } = require("../scripts/local-backup-agent");
const { createManifest } = require("../scripts/backup-lib");

const RUN_ID = "a1047e77-702e-4841-9e83-b72eb395d9af";
const SECRET = "mongodb://synthetic-user:synthetic-password@atlas.invalid/fyp_db?authMechanism=PLAIN&token=synthetic-token";
const DASHBOARD_ORIGIN = "https://dashboard.example.test";
const OPERATOR_NONCE = "a".repeat(64);
const ADMIN_TICKET = "T".repeat(43);
const OPERATION_TICKET = "O".repeat(43);
const PRODUCTION_ORIGIN = "https://chai-huah-auto-service.vercel.app";
const LOCAL_DEVELOPMENT_ORIGIN = "http://127.0.0.1:5501";

async function fixture(t, { spawnProcess, logRows = [], lockRecord, autoPair = true, now, ...settings } = {}) {
  const root = fs.mkdtempSync(path.join(__dirname, ".local-agent-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupDirectory = path.join(root, "backups");
  fs.mkdirSync(backupDirectory, { recursive: true });
  fs.writeFileSync(path.join(root, "backup-database.js"), "// mock target\n");
  fs.writeFileSync(path.join(root, "restore-database.js"), "// mock target\n");
  fs.writeFileSync(path.join(root, "node.exe"), "mock executable");
  const executionLogPath = path.join(backupDirectory, "backup-execution.jsonl");
  const lockPath = path.join(backupDirectory, "backup-execution.lock");
  if (logRows.length) fs.writeFileSync(executionLogPath, logRows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  if (lockRecord) fs.writeFileSync(lockPath, JSON.stringify(lockRecord));
  const agent = createLocalBackupAgent({
    root,
    backupDirectory,
    executionLogPath,
    lockPath,
    backupScript: path.join(root, "backup-database.js"),
    restoreScript: path.join(root, "restore-database.js"),
    nodeExecutable: path.join(root, "node.exe"),
    toolsDirectory: path.join(root, "tools"),
    allowedOrigins: [DASHBOARD_ORIGIN],
    operatorNonce: OPERATOR_NONCE,
    verifyPairingTicket: async ({ ticket, origin }) => ticket === ADMIN_TICKET && origin === DASHBOARD_ORIGIN,
    verifyOperationTicket: async ({ ticket, origin, method, path: requestPath }) => ticket === OPERATION_TICKET && origin === DASHBOARD_ORIGIN &&
      typeof method === "string" && typeof requestPath === "string",
    now,
    version: "test-version",
    port: 0,
    runIdWaitMs: 250,
    spawnProcess,
    ...settings
  });
  const address = await agent.listen();
  t.after(() => agent.close());
  const result = { agent, address, root, backupDirectory, executionLogPath, lockPath, deviceTrustPath: path.join(backupDirectory, "agent-device-trust.json"), token: null };
  if (autoPair) result.token = await pairAgent(result);
  result.authHeaders = () => ({ Origin: DASHBOARD_ORIGIN, Authorization: `Bearer ${result.token}`, "X-FYP-Privileged-Ticket": OPERATION_TICKET });
  return result;
}

async function pairAgent(f) {
  const base = `http://127.0.0.1:${f.address.port}`;
  const { request } = await requestDevicePair(f);
  assert.equal(request.status, 202);
  const pending = await request.json();
  const localApproval = await fetch(`${base}/pairing/approve`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: pending.requestId, challenge: pending.challenge, operatorNonce: OPERATOR_NONCE })
  });
  assert.equal(localApproval.status, 200);
  const redeemed = await fetch(`${base}/pairing/request/${pending.requestId}`, { headers: { Origin: DASHBOARD_ORIGIN, "X-FYP-Privileged-Ticket": OPERATION_TICKET } });
  assert.equal(redeemed.status, 200);
  return (await redeemed.json()).token;
}

async function requestDevicePair(f, { origin = DASHBOARD_ORIGIN, ticket = OPERATION_TICKET, pairingTicket = ADMIN_TICKET, keyPair, challenge: suppliedChallenge } = {}) {
  const base = `http://127.0.0.1:${f.address.port}`;
  let challenge = suppliedChallenge;
  if (!challenge) {
    const challengeResponse = await fetch(`${base}/pairing/device-challenge`, { headers: { Origin: origin } });
    if (!challengeResponse.ok) return { challengeResponse };
    challenge = await challengeResponse.json();
  }
  const pair = keyPair || crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const exported = pair.publicKey.export({ format: "jwk" });
  const publicKey = { kty: exported.kty, crv: exported.crv, x: exported.x, y: exported.y };
  const canonical = Buffer.from(JSON.stringify(publicKey), "utf8");
  const deviceId = crypto.createHash("sha256").update(canonical).digest("hex");
  const message = Buffer.from(`fyp-local-agent-device-v1\n${origin}\n${challenge.challengeId}\n${challenge.nonce}`, "utf8");
  const signature = crypto.sign("sha256", message, { key: pair.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  const request = await fetch(`${base}/pairing/request`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", ...(ticket ? { "X-FYP-Privileged-Ticket": ticket } : {}) },
    body: JSON.stringify({ ticket: pairingTicket, challengeId: challenge.challengeId, nonce: challenge.nonce, deviceId, publicKey, signature })
  });
  return { request, challenge, publicKey, deviceId, keyPair: pair, payload: { ticket: pairingTicket, challengeId: challenge.challengeId, nonce: challenge.nonce, deviceId, publicKey, signature } };
}

async function approveDevicePair(f, pending, origin = DASHBOARD_ORIGIN) {
  const base = `http://127.0.0.1:${f.address.port}`;
  const approval = await fetch(`${base}/pairing/approve`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: pending.requestId, challenge: pending.challenge, operatorNonce: OPERATOR_NONCE })
  });
  assert.equal(approval.status, 200);
  return fetch(`${base}/pairing/request/${pending.requestId}`, { headers: { Origin: origin, "X-FYP-Privileged-Ticket": OPERATION_TICKET } });
}

function authenticatedFetch(f, url, init = {}) {
  return fetch(url, { ...init, headers: { ...f.authHeaders(), "X-FYP-Privileged-Ticket": OPERATION_TICKET, ...(init.headers || {}) } });
}

function row(overrides = {}) {
  return {
    runId: RUN_ID,
    startTimestampUtc: "2026-12-03T04:00:00.000Z",
    completionTimestampUtc: null,
    stage: "source database dump",
    outcome: "running",
    mongodumpProcessCreated: true,
    mongodumpPid: 4321,
    mongodumpExitCode: null,
    mongodumpSignal: null,
    archivePath: "D:\\FYP\\backups\\fyp_db_backup_2026-12-03_120000.archive.gz.inprogress",
    archiveSizeBytes: null,
    gzipIntegrity: "not_run",
    failureDiagnostic: SECRET,
    failureDetails: SECRET,
    ...overrides
  };
}

function mockChild(pid = 4321) {
  const child = new EventEmitter();
  child.pid = pid;
  return child;
}

function fakeSpawnFactory(fixtureRef, { exitCode = 0, outcome, diagnostic = null, keepOpen = false } = {}) {
  return (executable, args, options) => {
    assert.equal(path.basename(executable).toLowerCase(), "node.exe");
    assert.equal(args[0], path.join(fixtureRef.root, "backup-database.js"));
    assert.equal(options.cwd, fixtureRef.root);
    assert.equal(options.stdio, "ignore");
    assert.match(options.env.Path || options.env.PATH || "", /node|tools/i);
    const child = mockChild();
    fs.writeFileSync(fixtureRef.lockPath, JSON.stringify({ runId: RUN_ID, pid: child.pid }));
    fs.appendFileSync(fixtureRef.executionLogPath, `${JSON.stringify(row())}\n`);
    setImmediate(() => child.emit("spawn"));
    child.finish = () => {
      fs.appendFileSync(fixtureRef.executionLogPath, `${JSON.stringify(row({
        stage: outcome === "succeeded" ? "completed" : "source database dump",
        outcome: outcome || (exitCode === 0 ? "succeeded" : "failed"),
        completionTimestampUtc: "2026-12-03T04:01:00.000Z",
        mongodumpExitCode: exitCode,
        gzipIntegrity: outcome === "succeeded" ? "passed" : "not_run",
        failureDiagnostic: diagnostic,
        failureDetails: diagnostic
      }))}\n`);
      try { fs.unlinkSync(fixtureRef.lockPath); } catch { /* simulated backend cleanup */ }
      child.emit("close", exitCode, null);
    };
    if (!keepOpen) setTimeout(() => child.finish(), 30);
    return child;
  };
}

function addVerifiedArchive(f) {
  const archive = "fyp_db_backup_2026-12-03_120000.archive.gz";
  const archivePath = path.join(f.backupDirectory, archive);
  fs.writeFileSync(archivePath, Buffer.from("synthetic archive"));
  const manifest = createManifest({
    filename: archive,
    timestamp: { iso: "2026-12-03T12:00:00+08:00", timezone: "Asia/Kuala_Lumpur (UTC+08:00)" },
    fileSize: fs.statSync(archivePath).size,
    toolsVersion: "100.20.1",
    mongoRestoreToolsVersion: "100.20.1",
    validationDatabaseName: "fyp_validation_mx73y8ui_d0f2d1db99f6",
    status: "completed", validationStatus: "passed", validationCleanupStatus: "passed"
  });
  fs.writeFileSync(`${archivePath}.json`, JSON.stringify(manifest));
  fs.writeFileSync(f.executionLogPath, `${JSON.stringify(row({
    outcome: "succeeded", stage: "completed", archivePath,
    archiveSizeBytes: fs.statSync(archivePath).size, gzipIntegrity: "passed",
    completionTimestampUtc: "2026-12-03T04:01:00.000Z"
  }))}\n`);
  return { archive, archivePath };
}

function restoreSpawnFactory(f, { exitCode = 0, signal = null, keepOpen = false, throwOnStart = false } = {}) {
  return (executable, args, options) => {
    assert.equal(path.basename(executable).toLowerCase(), "node.exe");
    assert.equal(args[0], path.join(f.root, "restore-database.js"));
    assert.deepEqual(args.slice(1), [
      "--archive", path.join(f.backupDirectory, "fyp_db_backup_2026-12-03_120000.archive.gz"),
      "--target", "fyp_restore_test",
      "--confirm-target", "fyp_restore_test",
      "--confirm-restore", "RESTORE fyp_restore_test"
    ]);
    assert.equal(options.cwd, f.root);
    assert.equal(options.stdio, "ignore");
    assert.match(options.env.Path || options.env.PATH || "", /node|tools/i);
    const lock = JSON.parse(fs.readFileSync(f.lockPath, "utf8"));
    assert.equal(lock.operation, "restore");
    assert.equal(lock.pid, process.pid);
    assert.equal(lock.target, "fyp_restore_test");
    if (throwOnStart) throw new Error(SECRET);
    const child = mockChild(5432);
    setImmediate(() => child.emit("spawn"));
    child.finish = () => child.emit("close", exitCode, signal);
    if (!keepOpen) setTimeout(() => child.finish(), 30);
    return child;
  };
}

test("health and idle status endpoints respond without sensitive data", async (t) => {
  const f = await fixture(t);
  const health = await fetch(`http://127.0.0.1:${f.address.port}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "online", version: "test-version" });
  const status = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/backup/status`);
  assert.deepEqual(await status.json(), { agent: "online", execution: { runId: null, status: "idle" }, retainedVerifiedCount: 0, verifiedBackups: [] });
});

test("pairing requires explicit local approval and returns a bearer token once", async (t) => {
  const f = await fixture(t, { autoPair: false });
  const base = `http://127.0.0.1:${f.address.port}`;
  const rejectedOrigin = await fetch(`${base}/pairing/request`, {
    method: "POST", headers: { Origin: "https://unlisted.example", "Content-Type": "application/json" }, body: "{}"
  });
  assert.equal(rejectedOrigin.status, 403);
  const { request: requestResponse } = await requestDevicePair(f);
  assert.equal(requestResponse.status, 202);
  const request = await requestResponse.json();
  assert.equal(request.status, "pending");
  for (let index = 0; index < 9; index += 1) {
    const { request: extra } = await requestDevicePair(f);
    assert.equal(extra.status, 202);
  }
  const { request: capped } = await requestDevicePair(f);
  assert.equal(capped.status, 429);
  const pendingResponse = await fetch(`${base}/pairing/pending`);
  const pending = (await pendingResponse.json()).items[0];
  assert.equal(pending.origin, DASHBOARD_ORIGIN);
  assert.equal(pending.challenge, request.challenge);
  const selfApprove = await fetch(`${base}/pairing/approve`, {
    method: "POST", headers: { Origin: DASHBOARD_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: request.requestId, challenge: request.challenge, operatorNonce: OPERATOR_NONCE })
  });
  assert.equal(selfApprove.status, 403);
  const approve = await fetch(`${base}/pairing/approve`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: request.requestId, challenge: request.challenge, operatorNonce: OPERATOR_NONCE })
  });
  assert.equal(approve.status, 200);
  const redeem = await fetch(`${base}/pairing/request/${request.requestId}`, { headers: { Origin: DASHBOARD_ORIGIN, "X-FYP-Privileged-Ticket": OPERATION_TICKET } });
  const granted = await redeem.json();
  assert.equal(granted.status, "approved");
  assert.match(granted.token, /^[A-Za-z0-9_-]{40,}$/);
  const secondRedeem = await fetch(`${base}/pairing/request/${request.requestId}`, { headers: { Origin: DASHBOARD_ORIGIN, "X-FYP-Privileged-Ticket": OPERATION_TICKET } });
  assert.equal((await secondRedeem.json()).token, undefined);
  const status = await fetch(`${base}/backup/status`, { headers: { Origin: DASHBOARD_ORIGIN, Authorization: `Bearer ${granted.token}`, "X-FYP-Privileged-Ticket": OPERATION_TICKET } });
  assert.equal(status.status, 200);
});

test("device challenge is origin-bound, expires, and cannot be replayed", async (t) => {
  let clock = 1_800_000_000_000;
  const f = await fixture(t, { autoPair: false, now: () => clock });
  const base = `http://127.0.0.1:${f.address.port}`;
  const foreign = await fetch(`${base}/pairing/device-challenge`, { headers: { Origin: "https://attacker.example" } });
  assert.equal(foreign.status, 403);
  const challengeResponse = await fetch(`${base}/pairing/device-challenge`, { headers: { Origin: DASHBOARD_ORIGIN } });
  assert.equal(challengeResponse.status, 200);
  const challenge = await challengeResponse.json();
  clock += 60_001;
  const expired = await requestDevicePair(f, { challenge });
  assert.equal(expired.request.status, 401);
  const fresh = await requestDevicePair(f);
  assert.equal(fresh.request.status, 202);
  const replay = await requestDevicePair(f, { challenge: fresh.challenge, keyPair: fresh.keyPair });
  assert.equal(replay.request.status, 401);
  assert.equal((await replay.request.json()).code, "DEVICE_CHALLENGE_INVALID");
});

test("approved public device key persists and trusted proof reconnects with an in-memory session", async (t) => {
  const f = await fixture(t, { autoPair: false });
  const enrollment = await requestDevicePair(f);
  assert.equal(enrollment.request.status, 202);
  const pending = await enrollment.request.json();
  assert.equal(pending.code, "DEVICE_ENROLLMENT_APPROVAL_REQUIRED");
  const initialPoll = await approveDevicePair(f, pending);
  const initial = await initialPoll.json();
  assert.match(initial.token, /^[A-Za-z0-9_-]{40,100}$/);
  const trust = JSON.parse(fs.readFileSync(f.deviceTrustPath, "utf8"));
  assert.equal(trust.deviceId, enrollment.deviceId);
  assert.deepEqual(trust.publicKey, enrollment.publicKey);
  assert.equal(Object.hasOwn(trust, "privateKey"), false);
  assert.equal(Object.hasOwn(trust.publicKey, "d"), false);

  const reconnect = await requestDevicePair(f, { keyPair: enrollment.keyPair });
  assert.equal(reconnect.request.status, 200);
  const reconnected = await reconnect.request.json();
  assert.equal(reconnected.code, "DEVICE_RECONNECTED");
  assert.equal(reconnected.autoReconnected, true);
  assert.notEqual(reconnected.token, initial.token);
  const status = await fetch(`http://127.0.0.1:${f.address.port}/backup/status`, {
    headers: { Origin: DASHBOARD_ORIGIN, Authorization: `Bearer ${reconnected.token}`, "X-FYP-Privileged-Ticket": OPERATION_TICKET }
  });
  assert.equal(status.status, 200);
  const oldStatus = await fetch(`http://127.0.0.1:${f.address.port}/backup/status`, {
    headers: { Origin: DASHBOARD_ORIGIN, Authorization: `Bearer ${initial.token}`, "X-FYP-Privileged-Ticket": OPERATION_TICKET }
  });
  assert.equal(oldStatus.status, 401);
});

test("lost device key requires local re-enrollment approval and old trust stays active until approved", async (t) => {
  const f = await fixture(t, { autoPair: false });
  const first = await requestDevicePair(f);
  const firstPending = await first.request.json();
  const firstSession = await (await approveDevicePair(f, firstPending)).json();
  const replacement = await requestDevicePair(f);
  assert.equal(replacement.request.status, 202);
  const pending = await replacement.request.json();
  assert.equal(pending.reEnrollment, true);
  assert.equal(pending.code, "DEVICE_REENROLLMENT_APPROVAL_REQUIRED");
  const beforeApproval = await fetch(`http://127.0.0.1:${f.address.port}/backup/status`, {
    headers: { Origin: DASHBOARD_ORIGIN, Authorization: `Bearer ${firstSession.token}`, "X-FYP-Privileged-Ticket": OPERATION_TICKET }
  });
  assert.equal(beforeApproval.status, 200);
  const replacementSessionResponse = await approveDevicePair(f, pending);
  const replacementSession = await replacementSessionResponse.json();
  assert.equal(replacementSessionResponse.status, 200);
  const oldSessionAfter = await fetch(`http://127.0.0.1:${f.address.port}/backup/status`, {
    headers: { Origin: DASHBOARD_ORIGIN, Authorization: `Bearer ${firstSession.token}`, "X-FYP-Privileged-Ticket": OPERATION_TICKET }
  });
  assert.equal(oldSessionAfter.status, 401);
  assert.equal(JSON.parse(fs.readFileSync(f.deviceTrustPath, "utf8")).deviceId, replacement.deviceId);
  assert.ok(replacementSession.token);
});

test("corrupt trust state can only be replaced after explicit loopback approval", async (t) => {
  const f = await fixture(t, { autoPair: false });
  fs.writeFileSync(f.deviceTrustPath, "corrupt synthetic state");
  const recovery = await requestDevicePair(f);
  assert.equal(recovery.request.status, 202);
  const pending = await recovery.request.json();
  assert.equal(pending.recovery, true);
  assert.equal(pending.code, "DEVICE_TRUST_RECOVERY_APPROVAL_REQUIRED");
  assert.equal(fs.readFileSync(f.deviceTrustPath, "utf8"), "corrupt synthetic state");
  const recovered = await (await approveDevicePair(f, pending)).json();
  assert.ok(recovered.token);
  assert.equal(JSON.parse(fs.readFileSync(f.deviceTrustPath, "utf8")).deviceId, recovery.deviceId);
});

test("operator denial remains visible to dashboard polling until expiry", async (t) => {
  const f = await fixture(t, { autoPair: false });
  const base = `http://127.0.0.1:${f.address.port}`;
  const { request: response } = await requestDevicePair(f);
  const pending = await response.json();
  const denied = await fetch(`${base}/pairing/deny`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: pending.requestId, challenge: pending.challenge, operatorNonce: OPERATOR_NONCE })
  });
  assert.equal(denied.status, 200);
  const poll = await fetch(`${base}/pairing/request/${pending.requestId}`, { headers: { Origin: DASHBOARD_ORIGIN, "X-FYP-Privileged-Ticket": OPERATION_TICKET } });
  assert.equal((await poll.json()).status, "denied");
});

test("an approved but unredeemed pairing expires without orphaning a session", async (t) => {
  let clock = 1_800_000_000_000;
  const f = await fixture(t, { autoPair: false, now: () => clock });
  const base = `http://127.0.0.1:${f.address.port}`;
  const { request } = await requestDevicePair(f);
  const pair = await request.json();
  const approval = await fetch(`${base}/pairing/approve`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: pair.requestId, challenge: pair.challenge, operatorNonce: OPERATOR_NONCE })
  });
  assert.equal(approval.status, 200);
  clock += 2 * 60 * 1000 + 1;
  const expired = await fetch(`${base}/pairing/request/${pair.requestId}`, { headers: { Origin: DASHBOARD_ORIGIN, "X-FYP-Privileged-Ticket": OPERATION_TICKET } });
  assert.equal(expired.status, 410);
  const { request: freshPair } = await requestDevicePair(f);
  assert.equal(freshPair.status, 202);
});

test("backup endpoints reject requests without bearer authorization", async (t) => {
  let spawnCount = 0;
  const f = await fixture(t, { autoPair: false, spawnProcess: () => { spawnCount += 1; } });
  const response = await fetch(`http://127.0.0.1:${f.address.port}/backup/run`, {
    method: "POST", headers: { Origin: DASHBOARD_ORIGIN, "Content-Type": "application/json" }, body: "{}"
  });
  assert.equal(response.status, 401);
  assert.equal(spawnCount, 0);
});

test("pairing requires a Vercel-verified Administrator ticket", async (t) => {
  const f = await fixture(t, { autoPair: false, verifyPairingTicket: async () => false });
  const { request: response } = await requestDevicePair(f);
  assert.equal(response.status, 401);
  const body = await response.text();
  assert.ok(!body.includes(ADMIN_TICKET));
  const pending = await fetch(`http://127.0.0.1:${f.address.port}/pairing/pending`);
  assert.deepEqual((await pending.json()).items, []);
});

test("Local Agent consumes the Admin ticket over HTTPS without exposing it in errors", async () => {
  let captured;
  let timeoutMs;
  const allowed = await verifyDashboardPairingTicket({ ticket: ADMIN_TICKET, origin: DASHBOARD_ORIGIN }, async (url, options) => {
    captured = { url, options };
    return { ok: true, json: async () => ({ authorized: true }) };
  }, (milliseconds) => { timeoutMs = milliseconds; return new AbortController().signal; });
  assert.equal(allowed, true);
  assert.equal(captured.url, `${DASHBOARD_ORIGIN}/api/local-backup/pairing-ticket/consume`);
  assert.deepEqual(JSON.parse(captured.options.body), { ticket: ADMIN_TICKET, origin: DASHBOARD_ORIGIN });
  assert.equal(timeoutMs, 15000);
  assert.equal(captured.options.signal.aborted, false);
  const nonSuccess = await verifyDashboardPairingTicket({ ticket: ADMIN_TICKET, origin: DASHBOARD_ORIGIN }, async () => ({ ok: false, status: 401 }));
  assert.equal(nonSuccess, false);
  const denied = await verifyDashboardPairingTicket({ ticket: ADMIN_TICKET, origin: DASHBOARD_ORIGIN }, async () => {
    throw new Error(`synthetic network error with ticket ${ADMIN_TICKET}`);
  });
  assert.equal(denied, false);
});

test("local development origin is accepted only by explicit opt-in and only for the exact loopback origin", () => {
  const enabled = { FYP_LOCAL_BACKUP_DEVELOPMENT_MODE: "true" };
  assert.equal(isLocalBackupDevelopmentMode(enabled), true);
  assert.doesNotThrow(() => createLocalBackupAgent({
    environment: { ...enabled, FYP_LOCAL_BACKUP_ALLOWED_ORIGINS: LOCAL_DEVELOPMENT_ORIGIN }
  }));
  for (const origin of ["http://localhost:5501", "http://127.0.0.1:5502", "http://192.0.2.1:5501", "http://evil.example:5501", "*", `${LOCAL_DEVELOPMENT_ORIGIN}/path`]) {
    assert.throws(() => createLocalBackupAgent({
      environment: { ...enabled, FYP_LOCAL_BACKUP_ALLOWED_ORIGINS: origin }
    }), { code: "AGENT_ORIGIN_CONFIGURATION_INVALID" });
  }
  assert.throws(() => createLocalBackupAgent({
    environment: { FYP_LOCAL_BACKUP_ALLOWED_ORIGINS: LOCAL_DEVELOPMENT_ORIGIN }
  }), { code: "AGENT_ORIGIN_CONFIGURATION_INVALID" });
  assert.throws(() => createLocalBackupAgent({
    environment: { FYP_LOCAL_BACKUP_DEVELOPMENT_MODE: "true", NODE_ENV: "production", FYP_LOCAL_BACKUP_ALLOWED_ORIGINS: LOCAL_DEVELOPMENT_ORIGIN }
  }), { code: "AGENT_ORIGIN_CONFIGURATION_INVALID" });
  assert.doesNotThrow(() => createLocalBackupAgent({
    environment: { FYP_LOCAL_BACKUP_ALLOWED_ORIGINS: PRODUCTION_ORIGIN }
  }));
});

test("local development mode is disabled by production and hosted runtime markers", () => {
  assert.equal(isLocalBackupDevelopmentMode({ FYP_LOCAL_BACKUP_DEVELOPMENT_MODE: "true", NODE_ENV: "production" }), false);
  assert.equal(isLocalBackupDevelopmentMode({ FYP_LOCAL_BACKUP_DEVELOPMENT_MODE: "true", VERCEL: "1" }), false);
  assert.equal(isLocalBackupDevelopmentMode({ FYP_LOCAL_BACKUP_DEVELOPMENT_MODE: "true", VERCEL_ENV: "production" }), false);
  assert.equal(isLocalBackupDevelopmentMode({ FYP_LOCAL_BACKUP_DEVELOPMENT_MODE: "True" }), false);
});

test("local development pairing still requires backend ticket validation and explicit operator approval", async (t) => {
  const root = fs.mkdtempSync(path.join(__dirname, ".local-dev-pairing-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupDirectory = path.join(root, "backups");
  fs.mkdirSync(backupDirectory, { recursive: true });
  const agent = createLocalBackupAgent({
    root,
    backupDirectory,
    executionLogPath: path.join(backupDirectory, "backup-execution.jsonl"),
    lockPath: path.join(backupDirectory, "backup-execution.lock"),
    backupScript: path.join(root, "backup-database.js"),
    restoreScript: path.join(root, "restore-database.js"),
    nodeExecutable: path.join(root, "node.exe"),
    allowedOrigins: [LOCAL_DEVELOPMENT_ORIGIN],
    environment: { FYP_LOCAL_BACKUP_DEVELOPMENT_MODE: "true" },
    operatorNonce: OPERATOR_NONCE,
    verifyPairingTicket: async ({ ticket, origin }) => ticket === ADMIN_TICKET && origin === LOCAL_DEVELOPMENT_ORIGIN,
    verifyOperationTicket: async ({ ticket, method, path: requestPath, origin }) => ticket === OPERATION_TICKET && origin === LOCAL_DEVELOPMENT_ORIGIN &&
      ((method === "POST" && requestPath === "/pairing/request") || (method === "GET" && /^\/pairing\/request\/[0-9a-f-]{36}$/i.test(requestPath))),
    version: "test-version",
    port: 0
  });
  const address = await agent.listen();
  t.after(() => agent.close());
  const base = `http://127.0.0.1:${address.port}`;
  const { request } = await requestDevicePair({ address }, { origin: LOCAL_DEVELOPMENT_ORIGIN });
  assert.equal(request.status, 202);
  const pending = await request.json();
  const approval = await fetch(`${base}/pairing/approve`, {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: pending.requestId, challenge: pending.challenge, operatorNonce: OPERATOR_NONCE })
  });
  assert.equal(approval.status, 200);
  const poll = await fetch(`${base}/pairing/request/${pending.requestId}`, {
    headers: { Origin: LOCAL_DEVELOPMENT_ORIGIN, "X-FYP-Privileged-Ticket": OPERATION_TICKET }
  });
  assert.equal(poll.status, 200);
  const session = await poll.json();
  assert.equal(session.status, "approved");
  assert.match(session.token, /^[A-Za-z0-9_-]{40,100}$/);
});

test("Local Agent routes development ticket redemption to the exact local backend endpoint", async () => {
  const calls = [];
  const captureFetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ authorized: true }) };
  };
  assert.equal(await verifyDashboardPairingTicket(
    { ticket: ADMIN_TICKET, origin: LOCAL_DEVELOPMENT_ORIGIN }, captureFetch, undefined, { developmentMode: true }
  ), true);
  assert.equal(await verifyDashboardOperationTicket({
    ticket: OPERATION_TICKET, method: "GET", path: "/backup/status", origin: LOCAL_DEVELOPMENT_ORIGIN
  }, captureFetch, undefined, { developmentMode: true }), true);
  assert.equal(calls[0].url, "http://127.0.0.1:3000/api/local-backup/pairing-ticket/consume");
  assert.equal(calls[1].url, "http://127.0.0.1:3000/api/privileged-access/operation-ticket/consume");
  assert.equal(calls[0].body.origin, LOCAL_DEVELOPMENT_ORIGIN);
  assert.equal(calls[1].body.origin, LOCAL_DEVELOPMENT_ORIGIN);
  assert.equal(await verifyDashboardPairingTicket(
    { ticket: ADMIN_TICKET, origin: "http://evil.example:3000" }, captureFetch, undefined, { developmentMode: true }
  ), false);
  assert.equal(calls.length, 2);
  assert.equal(await verifyDashboardPairingTicket(
    { ticket: ADMIN_TICKET, origin: LOCAL_DEVELOPMENT_ORIGIN }, captureFetch, undefined
  ), false);
});

test("startup diagnostics expose only safe categories and never raw error details", () => {
  const error = { code: "AGENT_ORIGIN_CONFIGURATION_INVALID", message: "private synthetic secret" };
  const output = `Local Backup Agent could not start (${startupFailureCategory(error)}).`;
  assert.equal(output, "Local Backup Agent could not start (origin_configuration_invalid).");
  assert.equal(output.includes(error.message), false);
  assert.equal(startupFailureCategory({ code: "EADDRINUSE", message: "private path" }), "listen_eaddrinuse");
  assert.equal(startupFailureCategory({ code: "SENSITIVE_CODE", message: "secret" }), "startup_failed");
});

test("Local Agent redeems short-lived privileged operation tickets with exact method and URL", async () => {
  let captured;
  let timeoutMs;
  const authorized = await verifyDashboardOperationTicket({
    ticket: OPERATION_TICKET, method: "GET", path: "/backup/history?limit=20", origin: DASHBOARD_ORIGIN
  }, async (url, options) => {
    captured = { url, options };
    return { ok: true, json: async () => ({ authorized: true }) };
  }, (milliseconds) => { timeoutMs = milliseconds; return new AbortController().signal; });
  assert.equal(authorized, true);
  assert.equal(captured.url, `${DASHBOARD_ORIGIN}/api/privileged-access/operation-ticket/consume`);
  assert.deepEqual(JSON.parse(captured.options.body), {
    ticket: OPERATION_TICKET, method: "GET", path: "/backup/history?limit=20", origin: DASHBOARD_ORIGIN
  });
  assert.equal(timeoutMs, 15000);
  assert.equal(await verifyDashboardOperationTicket({ ticket: OPERATION_TICKET, method: "GET", path: "/backup/status", origin: DASHBOARD_ORIGIN }, async () => ({ ok: false })), false);
  assert.equal(await verifyDashboardOperationTicket({ ticket: OPERATION_TICKET, method: "GET", path: "/backup/status", origin: DASHBOARD_ORIGIN }, async () => { throw new Error("network error"); }), false);
});

test("protected Local Agent operations reject missing, invalid, mismatched, and replayed operation tickets", async (t) => {
  const remaining = new Map([["one-use-ticket", { method: "POST", path: "/pairing/request", origin: DASHBOARD_ORIGIN }]]);
  const f = await fixture(t, {
    autoPair: false,
    verifyOperationTicket: async ({ ticket, method, path: requestPath, origin }) => {
      const expected = remaining.get(ticket);
      if (!expected || expected.method !== method || expected.path !== requestPath || expected.origin !== origin) return false;
      remaining.delete(ticket);
      return true;
    }
  });
  assert.equal((await requestDevicePair(f, { ticket: null })).request.status, 401);
  assert.equal((await requestDevicePair(f, { ticket: "invalid-ticket" })).request.status, 401);
  assert.equal((await requestDevicePair(f, { ticket: "one-use-ticket" })).request.status, 202);
  assert.equal((await requestDevicePair(f, { ticket: "one-use-ticket" })).request.status, 401);
});

test("a normal paired Agent bearer token without a privileged operation ticket cannot access protected status", async (t) => {
  const f = await fixture(t);
  const response = await fetch(`http://127.0.0.1:${f.address.port}/backup/status`, {
    headers: { Origin: DASHBOARD_ORIGIN, Authorization: `Bearer ${f.token}` }
  });
  assert.equal(response.status, 401);
});

test("Agent blocks protected requests after the backend reports the privileged session revoked", async (t) => {
  let privilegedSessionIsLive = true;
  const f = await fixture(t, {
    verifyOperationTicket: async ({ ticket, origin }) => privilegedSessionIsLive && ticket === OPERATION_TICKET && origin === DASHBOARD_ORIGIN
  });
  const endpoint = `http://127.0.0.1:${f.address.port}/backup/status`;
  const beforeLogout = await authenticatedFetch(f, endpoint);
  assert.equal(beforeLogout.status, 200);
  privilegedSessionIsLive = false;
  const afterLogout = await authenticatedFetch(f, endpoint);
  assert.equal(afterLogout.status, 401);
});

test("every Backup, Restore, and dashboard pairing API route is covered by privileged operation validation", () => {
  const routes = [
    ["GET", "/backup/status"], ["GET", "/backup/history"], ["GET", "/restore/eligible"], ["GET", "/restore/status"],
    ["POST", "/backup/run"], ["POST", "/restore/run"], ["POST", "/pairing/request"], ["GET", `/pairing/request/${RUN_ID}`],
    ["POST", "/pairing/revoke"]
  ];
  for (const [method, pathname] of routes) assert.equal(requiresOperationTicket(method, pathname), true, `${method} ${pathname}`);
  assert.equal(requiresOperationTicket("GET", "/health"), false);
  assert.equal(requiresOperationTicket("GET", "/pairing/pending"), false);
});

test("session tokens expire and can be revoked", async (t) => {
  let clock = 1_800_000_000_000;
  const f = await fixture(t, { now: () => clock });
  const token = f.token;
  const revoke = await fetch(`http://127.0.0.1:${f.address.port}/pairing/revoke`, {
    method: "POST", headers: f.authHeaders()
  });
  assert.equal(revoke.status, 200);
  assert.equal((await revoke.json()).status, "revoked");
  const afterRevoke = await fetch(`http://127.0.0.1:${f.address.port}/backup/status`, {
    headers: { Origin: DASHBOARD_ORIGIN, Authorization: `Bearer ${token}` }
  });
  assert.equal(afterRevoke.status, 401);

  const replacementToken = await pairAgent(f);
  clock += 8 * 60 * 60 * 1000 + 1;
  const afterExpiry = await fetch(`http://127.0.0.1:${f.address.port}/backup/status`, {
    headers: { Origin: DASHBOARD_ORIGIN, Authorization: `Bearer ${replacementToken}` }
  });
  assert.equal(afterExpiry.status, 401);
});

test("PNA preflight is allowed only for configured dashboard origin", async (t) => {
  const f = await fixture(t);
  const base = `http://127.0.0.1:${f.address.port}`;
  const headers = {
    Origin: DASHBOARD_ORIGIN,
    "Access-Control-Request-Method": "POST",
    "Access-Control-Request-Headers": "authorization,content-type,x-fyp-privileged-ticket",
    "Access-Control-Request-Private-Network": "true"
  };
  const allowed = await fetch(base, { method: "OPTIONS", headers });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), DASHBOARD_ORIGIN);
  assert.equal(allowed.headers.get("access-control-allow-private-network"), "true");
  assert.match(allowed.headers.get("access-control-allow-headers"), /X-FYP-Privileged-Ticket/i);
  const denied = await fetch(base, { method: "OPTIONS", headers: { ...headers, Origin: "https://unlisted.example" } });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
});

test("history reports verified only when the completed manifest validates", async (t) => {
  const f = await fixture(t, { autoPair: false });
  const archive = "fyp_db_backup_2026-12-03_120000.archive.gz";
  const archivePath = path.join(f.backupDirectory, archive);
  fs.writeFileSync(archivePath, Buffer.from("synthetic archive"));
  const manifest = createManifest({
    filename: archive,
    timestamp: { iso: "2026-12-03T12:00:00+08:00", timezone: "Asia/Kuala_Lumpur (UTC+08:00)" },
    fileSize: fs.statSync(archivePath).size,
    toolsVersion: "100.20.1",
    mongoRestoreToolsVersion: "100.20.1",
    validationDatabaseName: "fyp_validation_mx73y8ui_d0f2d1db99f6",
    status: "completed", validationStatus: "passed", validationCleanupStatus: "passed"
  });
  fs.writeFileSync(`${archivePath}.json`, JSON.stringify(manifest));
  fs.writeFileSync(f.executionLogPath, `${JSON.stringify(row({ outcome: "succeeded", stage: "completed", archivePath, archiveSizeBytes: fs.statSync(archivePath).size, gzipIntegrity: "passed" }))}\n`);
  const token = await pairAgent(f);
  const response = await fetch(`http://127.0.0.1:${f.address.port}/backup/history`, { headers: { Origin: DASHBOARD_ORIGIN, Authorization: `Bearer ${token}`, "X-FYP-Privileged-Ticket": OPERATION_TICKET } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).items[0].verified, true);
  fs.writeFileSync(f.executionLogPath, `${JSON.stringify(row({ outcome: "succeeded", stage: "completed", archivePath, archiveSizeBytes: fs.statSync(archivePath).size + 1, gzipIntegrity: "passed" }))}\n`);
  const mismatch = await fetch(`http://127.0.0.1:${f.address.port}/backup/history`, { headers: { Origin: DASHBOARD_ORIGIN, Authorization: `Bearer ${token}`, "X-FYP-Privileged-Ticket": OPERATION_TICKET } });
  assert.equal((await mismatch.json()).items[0].verified, false);
});

test("run endpoint validates an empty JSON request and invokes the existing backend once", async (t) => {
  let spawnCount = 0;
  let child;
  let f;
  f = await fixture(t, { spawnProcess: (...args) => { spawnCount += 1; child = fakeSpawnFactory(f, { outcome: "succeeded" })(...args); return child; } });
  const invalid = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/backup/run`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ unexpected: true })
  });
  assert.equal(invalid.status, 400);
  assert.equal(spawnCount, 0);
  const response = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/backup/run`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
  });
  assert.equal(response.status, 202);
  const result = await response.json();
  assert.equal(result.runId, RUN_ID);
  assert.equal(result.status, "running");
  assert.equal(spawnCount, 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await (await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/backup/status`)).json()).execution.status, "succeeded");
});

test("duplicate requests are rejected while a child process is active", async (t) => {
  let child;
  let spawnCount = 0;
  let f;
  f = await fixture(t, { spawnProcess: (...args) => { spawnCount += 1; child = fakeSpawnFactory(f, { keepOpen: true })(...args); return child; } });
  const post = () => authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/backup/run`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
  });
  const first = await post();
  assert.equal(first.status, 202);
  const second = await post();
  assert.equal(second.status, 409);
  assert.equal(spawnCount, 1);
  child.finish();
});

test("failed backend execution is reported without exposing diagnostics", async (t) => {
  let child;
  let f;
  f = await fixture(t, { spawnProcess: (...args) => {
    child = fakeSpawnFactory(f, { exitCode: 1, outcome: "failed", diagnostic: SECRET })(...args);
    return child;
  } });
  const response = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/backup/run`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
  });
  assert.equal(response.status, 202);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const statusResponse = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/backup/status`);
  const body = await statusResponse.text();
  assert.equal(JSON.parse(body).execution.status, "failed");
  assert.ok(!body.includes("synthetic-user"));
  assert.ok(!body.includes("synthetic-password"));
  assert.ok(!body.includes("synthetic-token"));
});

test("child process startup failure is returned safely", async (t) => {
  const f = await fixture(t, { spawnProcess: () => { throw new Error(SECRET); } });
  const response = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/backup/run`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
  });
  assert.equal(response.status, 503);
  const body = await response.text();
  assert.ok(body.includes("process could not be started"));
  assert.ok(!body.includes("synthetic-user"));
  assert.ok(!body.includes("synthetic-password"));
});

test("history allowlists fields and removes credentials, diagnostics, and absolute paths", async (t) => {
  const f = await fixture(t, { logRows: [row({ outcome: "failed", failureDiagnostic: SECRET, failureDetails: SECRET })] });
  const response = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/backup/history`);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(!text.includes("synthetic-user"));
  assert.ok(!text.includes("synthetic-password"));
  assert.ok(!text.includes("synthetic-token"));
  assert.ok(!text.includes("D:\\FYP"));
  const item = JSON.parse(text).items[0];
  assert.equal(item.runId, RUN_ID);
  assert.equal(item.archive, "fyp_db_backup_2026-12-03_120000.archive.gz.inprogress");
  assert.equal(item.failureCategory, "source_dump_failed");
  assert.equal("failureDiagnostic" in item, false);
  assert.equal("failureDetails" in item, false);
});

test("history marks a completed run whose archive and manifest are gone as removed by retention", async (t) => {
  const archive = "fyp_db_backup_2026-12-03_210423.archive.gz";
  const f = await fixture(t, { logRows: [row({
    outcome: "succeeded", stage: "completed", completionTimestampUtc: "2026-12-03T13:04:25.393Z",
    archivePath: `D:\\FYP\\backups\\${archive}`, archiveSizeBytes: 9000, gzipIntegrity: "passed"
  })] });
  const history = async () => (await (await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/backup/history`)).json()).items[0];
  const pruned = await history();
  assert.equal(pruned.verified, false);
  assert.equal(pruned.removedByRetention, true);

  fs.writeFileSync(path.join(f.backupDirectory, archive), "still here but not verifiable");
  const present = await history();
  assert.equal(present.verified, false);
  assert.equal(present.removedByRetention, false, "an archive that still exists is just Not verified");
});

test("existing uncertain lock prevents launching another child", async (t) => {
  let spawnCount = 0;
  const f = await fixture(t, { lockRecord: { runId: RUN_ID, pid: 321 } , spawnProcess: () => { spawnCount += 1; } });
  const response = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/backup/run`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
  });
  assert.equal(response.status, 409);
  assert.equal(spawnCount, 0);
});

test("rejects hostile Origin and non-loopback request metadata", async (t) => {
  const f = await fixture(t);
  const badOrigin = await fetch(`http://127.0.0.1:${f.address.port}/health`, { headers: { Origin: "https://dashboard.example" } });
  assert.equal(badOrigin.status, 403);
  assert.equal(isTrustedRequest({ socket: { remoteAddress: "192.0.2.9" }, headers: { host: `127.0.0.1:${f.address.port}` } }, f.address.port), false);
  assert.equal(isTrustedRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { host: `evil.example:${f.address.port}` } }, f.address.port), false);
});

test("process environment accepts only the exact configured Production origin and remains loopback-bound", async (t) => {
  const f = await fixture(t, {
    autoPair: false,
    allowedOrigins: undefined,
    environment: { FYP_LOCAL_BACKUP_ALLOWED_ORIGINS: PRODUCTION_ORIGIN }
  });
  assert.equal(f.address.host, "127.0.0.1");

  const allowed = await fetch(`http://127.0.0.1:${f.address.port}/health`, {
    headers: { Origin: PRODUCTION_ORIGIN }
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("access-control-allow-origin"), PRODUCTION_ORIGIN);

  const unrelated = await fetch(`http://127.0.0.1:${f.address.port}/health`, {
    headers: { Origin: "https://unrelated.example" }
  });
  assert.equal(unrelated.status, 403);
  assert.equal(unrelated.headers.get("access-control-allow-origin"), null);
});

test("close waits for the active child instead of terminating it", async (t) => {
  let child;
  let f;
  f = await fixture(t, { spawnProcess: (...args) => { child = fakeSpawnFactory(f, { keepOpen: true })(...args); return child; } });
  const response = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/backup/run`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
  });
  assert.equal(response.status, 202);
  let closed = false;
  const closing = f.agent.close().then(() => { closed = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(closed, false);
  child.finish();
  await closing;
  assert.equal(closed, true);
});

test("verified archive summary and restore eligibility contain only verified sanitized files", async (t) => {
  const f = await fixture(t);
  const verified = addVerifiedArchive(f);
  const unprovenArchive = "fyp_db_backup_2026-12-03_120100.archive.gz";
  const unprovenPath = path.join(f.backupDirectory, unprovenArchive);
  fs.writeFileSync(unprovenPath, Buffer.from("synthetic archive without successful execution proof"));
  const unprovenManifest = createManifest({
    filename: unprovenArchive,
    timestamp: { iso: "2026-12-03T12:01:00+08:00", timezone: "Asia/Kuala_Lumpur (UTC+08:00)" },
    fileSize: fs.statSync(unprovenPath).size,
    toolsVersion: "100.20.1",
    mongoRestoreToolsVersion: "100.20.1",
    validationDatabaseName: "fyp_validation_mx73y8ui_d0f2d1db99f6",
    status: "completed", validationStatus: "passed", validationCleanupStatus: "passed"
  });
  fs.writeFileSync(`${unprovenPath}.json`, JSON.stringify(unprovenManifest));
  const recentFailures = Array.from({ length: 60 }, (_, index) => {
    const suffix = (index + 1).toString(16).padStart(12, "0");
    return JSON.stringify(row({
      runId: `b2047e77-702e-4841-9e83-${suffix}`,
      outcome: "failed", stage: "source database dump", completionTimestampUtc: "2026-12-03T04:02:00.000Z",
      archivePath: `${f.backupDirectory}\\fyp_db_backup_2026-12-03_120100.archive.gz.inprogress`, gzipIntegrity: "not_run"
    }));
  }).join("\n");
  fs.appendFileSync(f.executionLogPath, `${recentFailures}\n`);
  const status = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/backup/status`);
  const statusBody = await status.json();
  assert.equal(statusBody.retainedVerifiedCount, 1);
  assert.deepEqual(statusBody.verifiedBackups.map((item) => item.archive), [verified.archive]);
  const eligible = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/restore/eligible`);
  assert.equal(eligible.status, 200);
  const eligibleBody = await eligible.json();
  assert.deepEqual(eligibleBody.items.map((item) => item.archive), [verified.archive]);
  assert.equal(JSON.stringify(eligibleBody).includes(f.backupDirectory), false);
  assert.equal(JSON.stringify(eligibleBody).includes(SECRET), false);
  assert.equal(eligibleBody.items.some((item) => item.archive === unprovenArchive), false);
});

test("restore run requires exact disposable target, confirmations, eligible archive, and bearer auth", async (t) => {
  let spawnCount = 0;
  const f = await fixture(t, { spawnProcess: () => { spawnCount += 1; } });
  const { archive } = addVerifiedArchive(f);
  const base = `http://127.0.0.1:${f.address.port}`;
  const request = (body, auth = true) => fetch(`${base}/restore/run`, {
    method: "POST",
    headers: { ...(auth ? f.authHeaders() : { Origin: DASHBOARD_ORIGIN }), "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  assert.equal((await request({ archive, target: "fyp_db", confirmTarget: "fyp_db", confirmRestore: "RESTORE fyp_db" })).status, 400);
  assert.equal((await request({ archive, target: "fyp_restore_test", confirmTarget: "wrong", confirmRestore: "RESTORE fyp_restore_test" })).status, 400);
  assert.equal((await request({ archive: `..\\${archive}`, target: "fyp_restore_test", confirmTarget: "fyp_restore_test", confirmRestore: "RESTORE fyp_restore_test" })).status, 400);
  assert.equal((await request({ archive: `${archive}.inprogress`, target: "fyp_restore_test", confirmTarget: "fyp_restore_test", confirmRestore: "RESTORE fyp_restore_test" })).status, 409);
  assert.equal((await request({ archive, target: "fyp_restore_test", confirmTarget: "fyp_restore_test", confirmRestore: "RESTORE fyp_restore_test" }, false)).status, 401);
  assert.equal(spawnCount, 0);
});

test("restore reuses the guarded CLI, owns the shared lock, and releases it after success", async (t) => {
  let child;
  let f;
  f = await fixture(t, { spawnProcess: (...args) => { child = restoreSpawnFactory(f, { keepOpen: true })(...args); return child; } });
  const { archive } = addVerifiedArchive(f);
  const base = `http://127.0.0.1:${f.address.port}`;
  const postRestore = () => authenticatedFetch(f, `${base}/restore/run`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ archive, target: "fyp_restore_test", confirmTarget: "fyp_restore_test", confirmRestore: "RESTORE fyp_restore_test" })
  });
  const started = await postRestore();
  assert.equal(started.status, 202);
  const startedBody = await started.json();
  assert.equal(startedBody.status, "starting");
  assert.match(startedBody.restoreId, /^[0-9a-f-]{36}$/i);
  assert.equal((await postRestore()).status, 409);
  const backupDuringRestore = await authenticatedFetch(f, `${base}/backup/run`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
  });
  assert.equal(backupDuringRestore.status, 409);
  child.finish();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(fs.existsSync(f.lockPath), false);
  const status = await authenticatedFetch(f, `${base}/restore/status`);
  assert.equal((await status.json()).restore.status, "completed");
});

test("scoped Agent children keep backup credential loading isolated and pin Local Restore to V2", async (t) => {
  const scopes = [
    { route: "/backup/run", restore: false },
    { route: "/restore/run", restore: true }
  ];
  for (const { route, restore } of scopes) {
    let f;
    let invoked = false;
    f = await fixture(t, {
      environment: {
        FYP_LOCAL_SCOPED_CREDENTIALS: "true", MONGODB_URI: SECRET, mongodb_restore_uri: SECRET,
        FYP_MAINTENANCE_ENABLED: "false", FYP_PRODUCTION_BACKUP_URI: SECRET, NODE_OPTIONS: "--require legacy"
      },
      spawnProcess(executable, args, settings) {
        invoked = true;
        const env = settings.env;
        assert.equal(env.FYP_MAINTENANCE_ENABLED, "true");
        assert.equal(env.FYP_LOCAL_SCOPED_CREDENTIALS, "true");
        assert.equal(env.FYP_PRODUCTION_BACKUP_URI, undefined);
        assert.equal(env.NODE_OPTIONS, undefined);
        assert.equal(env.mongodb_restore_uri, undefined);
        assert.ok(!JSON.stringify(settings).includes(SECRET));
        if (restore) {
          assert.equal(env.MONGODB_URI, "mongodb+srv://fyp-cluster.xlmrcgz.mongodb.net/fyp_db");
          assert.equal(env.MONGODB_RESTORE_URI, "mongodb://127.0.0.1:27019/?directConnection=true");
          return restoreSpawnFactory(f)(executable, args, settings);
        }
        assert.deepEqual(args.slice(1), ["--scoped"]);
        assert.equal(env.MONGODB_URI, undefined);
        assert.equal(env.MONGODB_RESTORE_URI, undefined);
        return fakeSpawnFactory(f)(executable, args, settings);
      }
    });
    const body = restore ? {
      archive: addVerifiedArchive(f).archive, target: "fyp_restore_test",
      confirmTarget: "fyp_restore_test", confirmRestore: "RESTORE fyp_restore_test"
    } : {};
    const response = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}${route}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    assert.equal(response.status, 202);
    assert.ok(invoked);
    await f.agent.close();
  }
});

test("restore history persists sanitized duration and rejects a repeated client request after restart", async (t) => {
  let clock = Date.UTC(2026, 0, 1);
  let child;
  let f;
  f = await fixture(t, { now: () => clock, spawnProcess: (...args) => {
    child = restoreSpawnFactory(f, { keepOpen: true })(...args);
    return child;
  } });
  const { archive } = addVerifiedArchive(f);
  const postRestore = (agent, clientRequestId) => authenticatedFetch(agent, `http://127.0.0.1:${agent.address.port}/restore/run`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ archive, target: "fyp_restore_test", confirmTarget: "fyp_restore_test", confirmRestore: "RESTORE fyp_restore_test", clientRequestId })
  });
  const idle = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/restore/status`);
  assert.deepEqual((await idle.json()).history, []);
  assert.equal((await postRestore(f, SECRET)).status, 400);
  const started = await postRestore(f, RUN_ID);
  assert.equal(started.status, 202);
  assert.equal((await started.json()).restoreId, RUN_ID);
  clock += 3210;
  child.finish();
  await f.agent.close();

  const restarted = await fixture(t, {
    backupDirectory: f.backupDirectory, executionLogPath: f.executionLogPath, lockPath: f.lockPath,
    deviceTrustPath: path.join(f.backupDirectory, "restart-device-trust.json"),
    spawnProcess: () => assert.fail("a duplicate restore must never spawn")
  });
  const response = await authenticatedFetch(restarted, `http://127.0.0.1:${restarted.address.port}/restore/status`);
  const { restore, history } = await response.json();
  assert.deepEqual(restore, {
    restoreId: RUN_ID, status: "completed", archive, target: "fyp_restore_test",
    startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:00:03.210Z", durationMs: 3210,
    errorCategory: null
  });
  assert.deepEqual(history, [restore]);
  assert.equal((await postRestore(restarted, RUN_ID.toUpperCase())).status, 409);
  assert.equal(fs.existsSync(f.lockPath), false);
});

test("a restore journal without a durable outcome is uncertain after restart even when the lock is missing", async (t) => {
  const f = await fixture(t, { spawnProcess: () => assert.fail("uncertain prior restore must block new operations") });
  const { archive } = addVerifiedArchive(f);
  fs.writeFileSync(path.join(f.backupDirectory, "restore-history.jsonl"), JSON.stringify({
    restoreId: RUN_ID, status: "starting", archive, target: "fyp_restore_test",
    startedAt: "2026-01-01T00:00:00.000Z", completedAt: null, errorCategory: null,
    diagnostic: SECRET
  }) + "\n");
  const base = `http://127.0.0.1:${f.address.port}`;
  const response = await authenticatedFetch(f, `${base}/restore/status`);
  const wire = await response.text();
  assert.equal(wire.includes(SECRET), false);
  const { restore, history } = JSON.parse(wire);
  assert.equal(restore.restoreId, RUN_ID);
  assert.equal(restore.status, "unknown");
  assert.equal(restore.errorCategory, "restore_outcome_uncertain");
  assert.deepEqual(history, [restore]);
  const run = (route, body) => authenticatedFetch(f, `${base}/${route}/run`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  assert.equal((await run("backup", {})).status, 409);
  assert.equal((await run("restore", {
    archive, target: "fyp_restore_test", confirmTarget: "fyp_restore_test", confirmRestore: "RESTORE fyp_restore_test"
  })).status, 409);
});

test("an unreadable restore outcome keeps the shared lock and never reports completion", async (t) => {
  let child;
  let f;
  f = await fixture(t, { spawnProcess: (...args) => {
    child = restoreSpawnFactory(f, { keepOpen: true })(...args);
    return child;
  } });
  const { archive } = addVerifiedArchive(f);
  const base = `http://127.0.0.1:${f.address.port}`;
  const response = await authenticatedFetch(f, `${base}/restore/run`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ archive, target: "fyp_restore_test", confirmTarget: "fyp_restore_test", confirmRestore: "RESTORE fyp_restore_test" })
  });
  assert.equal(response.status, 202);
  const { restoreId } = await response.json();
  const journal = path.join(f.backupDirectory, "restore-history.jsonl");
  const accepted = JSON.parse(fs.readFileSync(journal, "utf8"));
  fs.writeFileSync(journal, JSON.stringify({ ...accepted, archive: path.join(f.backupDirectory, archive) }) + "\n");
  child.finish();
  assert.equal(JSON.parse(fs.readFileSync(f.lockPath, "utf8")).runId, restoreId);
  const status = await authenticatedFetch(f, `${base}/restore/status`);
  const wire = await status.text();
  assert.equal(wire.includes(JSON.stringify(f.backupDirectory).slice(1, -1)), false);
  const { restore, history } = JSON.parse(wire);
  assert.equal(restore.status, "unknown");
  assert.equal(restore.errorCategory, "restore_history_unavailable");
  assert.deepEqual(history, [restore]);
});

test("signalled restore preserves uncertain shared lock and blocks later operations", async (t) => {
  let f;
  let child;
  f = await fixture(t, { spawnProcess: (...args) => { child = restoreSpawnFactory(f, { keepOpen: true, signal: "SIGTERM" })(...args); return child; } });
  const { archive } = addVerifiedArchive(f);
  const base = `http://127.0.0.1:${f.address.port}`;
  const started = await authenticatedFetch(f, `${base}/restore/run`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ archive, target: "fyp_restore_test", confirmTarget: "fyp_restore_test", confirmRestore: "RESTORE fyp_restore_test" })
  });
  assert.equal(started.status, 202);
  child.finish();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const lock = JSON.parse(fs.readFileSync(f.lockPath, "utf8"));
  const status = await authenticatedFetch(f, `${base}/restore/status`);
  const { restore, history } = await status.json();
  assert.equal(restore.status, "unknown");
  assert.deepEqual(history, [restore]);
  assert.equal(JSON.parse(fs.readFileSync(f.lockPath, "utf8")).runId, lock.runId);
  const again = await authenticatedFetch(f, `${base}/restore/run`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ archive, target: "fyp_restore_test", confirmTarget: "fyp_restore_test", confirmRestore: "RESTORE fyp_restore_test" })
  });
  assert.equal(again.status, 409);
});

// ---- Atlas drill and production restore through the same /restore/run route ----

const ARCHIVE_NAME = "fyp_db_backup_2026-12-03_120000.archive.gz";
const atlasPhrase = (target) => `RESTORE ${target} ${ARCHIVE_NAME}`;
const PLAN_REPLACE = ["Customers", "InventoryUsage", "Vehicles&Services", "customerEnquiries", "privilegedStaffAccounts", "staffUsers"];
const PLAN_SKIP = ["localBackupPairingTickets", "passwordResetOtps", "privilegedAccessChallenges", "privilegedAccessOperationTickets",
  "privilegedAccessSessions", "privilegedPasswordResetChallenges", "staffSessions"];

async function atlasFixture(t, spawnProcess) {
  const f = await fixture(t, { spawnProcess, readArchivePlan: () => ({ collectionCount: 13, replace: PLAN_REPLACE, skip: PLAN_SKIP }) });
  fs.mkdirSync(path.join(f.root, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(f.root, "scripts", "restore-atlas.js"), "// mock target\n");
  addVerifiedArchive(f);
  return f;
}

function atlasChild() {
  const { PassThrough } = require("node:stream");
  const child = mockChild(6543);
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.progress = (event) => child.stdout.write(`@@restore-atlas ${JSON.stringify(event)}\n`);
  child.finish = (code) => { child.stdout.end(); child.stderr.end(); setImmediate(() => child.emit("close", code, null)); };
  setImmediate(() => child.emit("spawn"));
  return child;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("Atlas restore targets require their exact phrase and the existing authorization", async (t) => {
  let spawnCount = 0;
  const f = await atlasFixture(t, () => { spawnCount += 1; });
  const base = `http://127.0.0.1:${f.address.port}`;
  const request = (body, headers = f.authHeaders()) => fetch(`${base}/restore/run`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const body = (target, confirmRestore, extra = {}) => ({ archive: ARCHIVE_NAME, target, confirmTarget: target, confirmRestore, ...extra });
  for (const bad of [
    body("fyp_db_restore_drill", "RESTORE fyp_restore_test"),
    body("fyp_db_restore_drill", atlasPhrase("fyp_db")),
    body("fyp_db", atlasPhrase("fyp_db_restore_drill")),
    body("fyp_db", "RESTORE fyp_db"),
    body("fyp_db", `${atlasPhrase("fyp_db")} `),
    body("fyp_db", atlasPhrase("fyp_db"), { confirmTarget: "fyp_db_restore_drill" }),
    body("fyp_recovery_control", atlasPhrase("fyp_recovery_control")),
    body("admin", atlasPhrase("admin"))
  ]) {
    assert.equal((await request(bad)).status, 400, JSON.stringify(bad));
  }
  const good = body("fyp_db", atlasPhrase("fyp_db"));
  assert.equal((await request(good, { Origin: DASHBOARD_ORIGIN })).status, 401, "no bearer token");
  assert.equal((await request(good, { Origin: DASHBOARD_ORIGIN, Authorization: `Bearer ${f.token}` })).status, 401, "no privileged operation ticket");
  assert.equal((await request(good, { ...f.authHeaders(), "X-FYP-Privileged-Ticket": "W".repeat(43) })).status, 401, "wrong operation ticket");
  assert.equal(spawnCount, 0);
});

test("eligible archives report which collections a production restore replaces and skips", async (t) => {
  const f = await atlasFixture(t, () => assert.fail("no spawn"));
  const response = await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/restore/eligible`);
  const { items } = await response.json();
  assert.equal(items[0].collectionCount, 13);
  assert.deepEqual(items[0].productionReplace, PLAN_REPLACE);
  assert.deepEqual(items[0].productionSkipped, PLAN_SKIP);
});

test("default archive plan uses restore-atlas.js's single skip list", async (t) => {
  const { PRODUCTION_SKIPPED_COLLECTIONS } = require("../scripts/restore-atlas");
  const { BSON } = require("mongoose").mongo;
  const zlib = require("node:zlib");
  const f = await fixture(t, { spawnProcess: () => assert.fail("no spawn") });
  const { archivePath } = addVerifiedArchive(f);
  // Replace the synthetic archive with a real mongodump-format archive containing 13 collections like fyp_db.
  const term = Buffer.alloc(4); term.writeInt32LE(-1);
  const magic = Buffer.alloc(4); magic.writeUInt32LE(0x8199e26d);
  const names = [...PLAN_REPLACE, ...PRODUCTION_SKIPPED_COLLECTIONS];
  const parts = [magic, BSON.serialize({ version: "0.1" })];
  for (const name of names) parts.push(BSON.serialize({ db: "fyp_db", collection: name, metadata: "{}", size: 0, type: "collection" }));
  parts.push(term);
  for (const name of names) parts.push(BSON.serialize({ db: "fyp_db", collection: name, EOF: false, CRC: 0n }), term);
  fs.writeFileSync(archivePath, zlib.gzipSync(Buffer.concat(parts)));
  const size = fs.statSync(archivePath).size;
  const manifest = JSON.parse(fs.readFileSync(`${archivePath}.json`, "utf8"));
  fs.writeFileSync(`${archivePath}.json`, JSON.stringify({ ...manifest, fileSize: size }));
  const log = JSON.parse(fs.readFileSync(f.executionLogPath, "utf8"));
  fs.writeFileSync(f.executionLogPath, `${JSON.stringify({ ...log, archiveSizeBytes: size })}\n`);
  const { items } = await (await authenticatedFetch(f, `http://127.0.0.1:${f.address.port}/restore/eligible`)).json();
  const sorted = (list) => [...list].sort();
  assert.equal(items[0].collectionCount, 13);
  assert.deepEqual(sorted(items[0].productionReplace), sorted(PLAN_REPLACE));
  assert.deepEqual(sorted(items[0].productionSkipped), sorted(PRODUCTION_SKIPPED_COLLECTIONS));
});

for (const target of ["fyp_db_restore_drill", "fyp_db"]) {
  test(`${target} restore routes to restore-atlas.js under the shared lock and reports stages and counts`, async (t) => {
    let child;
    let spawned;
    let f;
    f = await atlasFixture(t, (executable, args, options) => {
      const lock = JSON.parse(fs.readFileSync(f.lockPath, "utf8"));
      spawned = { executable, args, options, lock };
      child = atlasChild();
      return child;
    });
    const base = `http://127.0.0.1:${f.address.port}`;
    const started = await authenticatedFetch(f, `${base}/restore/run`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archive: ARCHIVE_NAME, target, confirmTarget: target, confirmRestore: atlasPhrase(target) })
    });
    assert.equal(started.status, 202);
    const { restoreId } = await started.json();
    assert.equal(path.basename(spawned.executable).toLowerCase(), "node.exe");
    assert.equal(spawned.args[0], path.join(f.root, "scripts", "restore-atlas.js"));
    assert.deepEqual(spawned.args.slice(1), [ARCHIVE_NAME, ...(target === "fyp_db_restore_drill" ? ["--drill"] : []),
      "--confirm", atlasPhrase(target), "--progress-json"]);
    assert.ok(!spawned.args.join(" ").includes("restore-database.js"));
    assert.deepEqual(spawned.options.stdio, ["ignore", "pipe", "pipe"]);
    assert.equal(spawned.options.env.FYP_RESTORE_HELD_LOCK_ID, restoreId);
    assert.deepEqual([spawned.lock.operation, spawned.lock.runId, spawned.lock.target, spawned.lock.pid], ["restore", restoreId, target, process.pid]);

    const status = async () => (await (await authenticatedFetch(f, `${base}/restore/status`)).json()).restore;
    await settle();
    child.stdout.write("Creating a fresh, verified pre-restore backup of fyp_db...\n");
    child.progress({ stage: target === "fyp_db" ? "pre-restore backup" : "restoring" });
    await settle();
    assert.equal((await status()).stage, target === "fyp_db" ? "pre-restore backup" : "restoring");
    child.progress({ stage: "verifying" });
    child.progress({ verification: { ok: true, rows: [{ collection: "Customers", expected: 18, actual: 18, status: "OK" }], extra: [] } });
    child.stdout.write("@@restore-atlas {not json}\n");
    child.progress({ verification: { ok: true, rows: [{ collection: "$bad", expected: -1, status: "OK" }] } });
    child.finish(0);
    await settle();
    const done = await status();
    assert.equal(done.status, "completed");
    assert.equal(done.target, target);
    assert.equal(done.verification.ok, true, "the malformed second verification was dropped");
    assert.deepEqual(done.verification.rows, [{ collection: "Customers", expected: 18, actual: 18, status: "OK" }]);
    assert.equal(fs.existsSync(f.lockPath), false, "lock released after a recorded outcome");
    const journal = fs.readFileSync(path.join(f.backupDirectory, "restore-history.jsonl"), "utf8");
    assert.match(journal, new RegExp(`"target":"${target}"`));
    assert.match(journal, /"verification":\{"ok":true/);
  });
}

for (const [failedStage, verification, category] of [
  ["pre-restore backup", null, "pre_restore_backup_failed"],
  ["count verification", { ok: false, rows: [{ collection: "Customers", expected: 18, actual: 17, status: "MISMATCH" }], extra: [] }, "restore_verification_failed"],
  ["mongorestore", null, "restore_process_failed"]
]) {
  test(`failed Atlas restore at '${failedStage}' is reported as ${category}`, async (t) => {
    let child;
    const f = await atlasFixture(t, () => { child = atlasChild(); return child; });
    const base = `http://127.0.0.1:${f.address.port}`;
    await authenticatedFetch(f, `${base}/restore/run`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archive: ARCHIVE_NAME, target: "fyp_db", confirmTarget: "fyp_db", confirmRestore: atlasPhrase("fyp_db") })
    });
    await settle();
    if (verification) child.progress({ verification });
    child.progress({ failedStage });
    child.finish(1);
    await settle();
    const done = (await (await authenticatedFetch(f, `${base}/restore/status`)).json()).restore;
    assert.equal(done.status, "failed");
    assert.equal(done.errorCategory, category);
    assert.equal(fs.existsSync(f.lockPath), false);
  });
}
