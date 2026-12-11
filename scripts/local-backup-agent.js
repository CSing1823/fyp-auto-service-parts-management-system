"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { scopedLocalEnabled, requestedLocalScope, buildScopedEnvironment } = require("./scoped-local-credentials");
const { isBackupFilename, validateManifest, validateRestoreTarget } = require("./backup-lib");

const ROOT = path.resolve(__dirname, "..");
const NODE_EXECUTABLE = "D:\\Tools\\NodeJS\\node-v22.23.5-win-x64\\node.exe";
const NODE_DIRECTORY = path.dirname(NODE_EXECUTABLE);
const TOOLS_DIRECTORY = "D:\\Tools\\MongoDB\\DatabaseTools";
const BACKUP_SCRIPT = path.join(ROOT, "scripts", "backup-database.js");
const RESTORE_SCRIPT = path.join(ROOT, "scripts", "restore-database.js");
const BACKUP_DIRECTORY = path.join(ROOT, "backups");
const EXECUTION_LOG = path.join(BACKUP_DIRECTORY, "backup-execution.jsonl");
const EXECUTION_LOCK = path.join(BACKUP_DIRECTORY, "backup-execution.lock");
const DEFAULT_PORT = 4318;
const DEVELOPMENT_MODE_ENV = "FYP_LOCAL_BACKUP_DEVELOPMENT_MODE";
const DEVELOPMENT_FRONTEND_ORIGIN = "http://127.0.0.1:5501";
const DEVELOPMENT_BACKEND_ORIGIN = "http://127.0.0.1:3000";
const PAIRING_REQUEST_TTL_MS = 5 * 60 * 1000;
const PAIRING_REDEEM_TTL_MS = 2 * 60 * 1000;
const DEVICE_CHALLENGE_TTL_MS = 60 * 1000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_PENDING_PAIRINGS = 10;
const MAX_PENDING_DEVICE_CHALLENGES = 50;
const RESTORE_TARGET = "fyp_restore_test";
// Restore destinations. Local uses restore-database.js; drill and production use restore-atlas.js.
const ATLAS_DRILL_TARGET = "fyp_db_restore_drill";
const ATLAS_PRODUCTION_TARGET = "fyp_db";
const RESTORE_TARGETS = new Set([RESTORE_TARGET, ATLAS_DRILL_TARGET, ATLAS_PRODUCTION_TARGET]);
const ATLAS_PROGRESS_PREFIX = "@@restore-atlas ";
const ATLAS_STAGES = new Set(["verifying archive", "pre-restore backup", "restoring", "verifying"]);
const PAIRING_TICKET_CONSUME_PATH = "/api/local-backup/pairing-ticket/consume";
const OPERATION_TICKET_CONSUME_PATH = "/api/privileged-access/operation-ticket/consume";
// Generous: a cold Vercel start connects to Atlas and checks indexes before answering; a timeout
// would turn into a 401 and force the page through a full reconnect with backoff.
const TICKET_VERIFY_TIMEOUT_MS = 15000;
const MAX_REQUEST_BYTES = 1024;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_ELIGIBILITY_LOG_BYTES = 128 * 1024 * 1024;
const MAX_ELIGIBILITY_FILES = 1000;
const MAX_JSONL_LINE_BYTES = 64 * 1024;
const MAX_HISTORY_ITEMS = 50;
const MAX_RESTORE_JOURNAL_BYTES = 16 * 1024 * 1024;
const RESTORE_ERROR_CATEGORIES = new Set([
  "restore_process_start_failed", "restore_process_failed", "restore_termination_uncertain",
  "restore_outcome_uncertain", "restore_lock_release_unconfirmed", "restore_history_unavailable",
  "operation_lock_uncertain", "pre_restore_backup_failed", "restore_verification_failed"
]);
const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARCHIVE_NAME_PATTERN = /^fyp_db_backup_\d{4}-\d{2}-\d{2}_\d{6}\.archive\.gz(?:\.inprogress)?$/;
const SAFE_STAGES = new Set([
  "single-run lock acquisition", "backup setup", "backup path preparation",
  "local validation service readiness", "source credential configuration", "mongodump version check",
  "source database dump", "source credential cleanup", "archive size verification",
  "gzip integrity validation", "archive finalization", "unverified manifest creation",
  "local validation destination check", "mongorestore version check", "local archive restore validation",
  "local validation database cleanup", "verified manifest creation", "retention", "completed", "lock release"
]);
const SAFE_SIGNALS = new Set(["SIGINT", "SIGTERM", "SIGKILL", "SIGABRT", "SIGSEGV", "SIGILL", "SIGFPE", "SIGBUS"]);

function isLoopbackAddress(address) {
  return address === "127.0.0.1" || address === "::ffff:127.0.0.1";
}

function localOrigin(origin, port) {
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

function isLocalBackupDevelopmentMode(environment = process.env) {
  const nodeEnvironment = String(environment.NODE_ENV || "").toLowerCase();
  const vercelEnvironment = String(environment.VERCEL_ENV || "").toLowerCase();
  const vercel = String(environment.VERCEL || "").toLowerCase();
  const hostedRuntime = Boolean(vercel) || Boolean(vercelEnvironment);
  return environment[DEVELOPMENT_MODE_ENV] === "true" && nodeEnvironment !== "production" && !hostedRuntime;
}

function configurationError(code) {
  const error = new Error("Local Backup Agent configuration is invalid.");
  error.code = code;
  return error;
}

function parseAllowedOrigins(value, { developmentMode = false } = {}) {
  const origins = Array.isArray(value) ? value : String(value || "").split(",").map((origin) => origin.trim()).filter(Boolean);
  const result = new Set();
  for (const origin of origins) {
    let parsed;
    try { parsed = new URL(origin); } catch { throw configurationError("AGENT_ORIGIN_CONFIGURATION_INVALID"); }
    const exactHttpsOrigin = parsed.protocol === "https:" && parsed.origin === origin;
    const exactDevelopmentOrigin = developmentMode && origin === DEVELOPMENT_FRONTEND_ORIGIN;
    if ((!exactHttpsOrigin && !exactDevelopmentOrigin) || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      throw configurationError("AGENT_ORIGIN_CONFIGURATION_INVALID");
    }
    result.add(origin);
  }
  return result;
}

function backendOriginForDashboard(origin, developmentMode) {
  if (developmentMode && origin === DEVELOPMENT_FRONTEND_ORIGIN) return DEVELOPMENT_BACKEND_ORIGIN;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === "https:" && parsed.origin === origin && !parsed.username && !parsed.password &&
        parsed.pathname === "/" && !parsed.search && !parsed.hash) return origin;
  } catch { /* Reject invalid or non-HTTPS backend routing input. */ }
  return null;
}

function startupFailureCategory(error) {
  const code = error && error.code;
  if (code === "AGENT_ORIGIN_CONFIGURATION_INVALID") return "origin_configuration_invalid";
  if (["EADDRINUSE", "EACCES", "EADDRNOTAVAIL"].includes(code)) return `listen_${code.toLowerCase()}`;
  return "startup_failed";
}

function canonicalDevicePublicKey(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (Object.keys(value).sort().join(",") !== "crv,kty,x,y" || value.kty !== "EC" || value.crv !== "P-256" ||
      typeof value.x !== "string" || typeof value.y !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(value.x) || !/^[A-Za-z0-9_-]{43}$/.test(value.y)) return null;
  const publicKey = { kty: "EC", crv: "P-256", x: value.x, y: value.y };
  try {
    crypto.createPublicKey({ key: publicKey, format: "jwk" });
    return publicKey;
  } catch { return null; }
}

function canonicalDevicePublicKeyBytes(publicKey) {
  return Buffer.from(JSON.stringify({ kty: publicKey.kty, crv: publicKey.crv, x: publicKey.x, y: publicKey.y }), "utf8");
}

function deviceIdForPublicKey(publicKey) {
  return crypto.createHash("sha256").update(canonicalDevicePublicKeyBytes(publicKey)).digest("hex");
}

function deviceProofMessage(origin, challengeId, nonce) {
  return Buffer.from(`fyp-local-agent-device-v1\n${origin}\n${challengeId}\n${nonce}`, "utf8");
}

function verifyDeviceProof({ origin, challengeId, nonce, signature, deviceId, suppliedPublicKey }, expectedPublicKey) {
  const publicKey = expectedPublicKey || canonicalDevicePublicKey(suppliedPublicKey);
  if (!publicKey || deviceId !== deviceIdForPublicKey(publicKey) ||
      typeof signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try {
    const signatureBytes = Buffer.from(signature, "base64url");
    if (signatureBytes.length !== 64) return false;
    return crypto.verify("sha256", deviceProofMessage(origin, challengeId, nonce),
      { key: crypto.createPublicKey({ key: publicKey, format: "jwk" }), dsaEncoding: "ieee-p1363" }, signatureBytes);
  } catch { return false; }
}

function readDeviceTrustState(filename) {
  let record;
  try {
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return { state: "corrupt", record: null, fingerprint: deviceTrustFingerprint(filename) };
    record = JSON.parse(fs.readFileSync(filename, "utf8"));
  } catch (error) {
    if (error && error.code === "ENOENT") return { state: "missing", record: null };
    return { state: "corrupt", record: null, fingerprint: deviceTrustFingerprint(filename) };
  }
  const publicKey = canonicalDevicePublicKey(record && record.publicKey);
  if (!record || record.version !== 1 || typeof record.origin !== "string" ||
      !/^[a-f0-9]{64}$/.test(String(record.deviceId || "")) || !publicKey ||
      record.deviceId !== deviceIdForPublicKey(publicKey) ||
      typeof record.enrolledAt !== "string" || !Number.isFinite(Date.parse(record.enrolledAt))) {
    return { state: "corrupt", record: null, fingerprint: deviceTrustFingerprint(filename) };
  }
  return { state: "enrolled", record: { version: 1, origin: record.origin, deviceId: record.deviceId, publicKey, enrolledAt: record.enrolledAt } };
}

function deviceTrustFingerprint(filename) {
  try {
    const stat = fs.lstatSync(filename);
    if (stat.isSymbolicLink()) return crypto.createHash("sha256").update(`symlink:${fs.readlinkSync(filename, "utf8")}`).digest("hex");
    if (!stat.isFile() || stat.size > 4096) return null;
    const content = fs.readFileSync(filename);
    return crypto.createHash("sha256").update(content).digest("hex");
  } catch { return null; }
}

function persistDeviceTrustState(filename, record) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const temporaryPath = `${filename}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  let descriptor;
  try {
    descriptor = fs.openSync(temporaryPath, "wx", 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(record)}\n`, "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporaryPath, filename);
  } catch {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* Best effort for the owned temporary file. */ }
    }
    try { fs.unlinkSync(temporaryPath); } catch { /* Only the unique temporary file created above. */ }
    const error = new Error("Local Backup Agent device trust could not be saved.");
    error.code = "AGENT_DEVICE_TRUST_WRITE_FAILED";
    throw error;
  }
}

function isTrustedRequest(req, port, allowedOrigins = new Set()) {
  if (!isLoopbackAddress(req.socket && req.socket.remoteAddress)) return false;
  const host = String(req.headers && req.headers.host || "").toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false;
  const origin = req.headers && req.headers.origin;
  return origin === undefined || allowedOrigins.has(origin) || localOrigin(origin, port);
}

function readJsonlTail(filename, maxBytes = MAX_LOG_BYTES) {
  let descriptor;
  try {
    const stat = fs.statSync(filename);
    if (!stat.isFile() || stat.size === 0) return [];
    const length = Math.min(stat.size, maxBytes);
    const offset = Math.max(0, stat.size - length);
    const buffer = Buffer.alloc(length);
    descriptor = fs.openSync(filename, "r");
    fs.readSync(descriptor, buffer, 0, length, offset);
    let text = buffer.toString("utf8");
    if (offset > 0) {
      const newline = text.indexOf("\n");
      text = newline < 0 ? "" : text.slice(newline + 1);
    }
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line || line.length > 64 * 1024) continue;
      try {
        const row = JSON.parse(line);
        if (row && typeof row.runId === "string" && RUN_ID_PATTERN.test(row.runId)) rows.push(row);
      } catch { /* Ignore an incomplete or malformed JSONL record. */ }
    }
    return rows;
  } catch (error) {
    if (error && error.code === "ENOENT") return [];
    return [];
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* Read-only history is best effort. */ }
    }
  }
}

function latestRunRecords(rows) {
  const latest = new Map();
  for (const row of rows) latest.set(row.runId, row);
  return [...latest.values()].sort((a, b) => {
    const left = Date.parse(a.startTimestampUtc || a.eventTimestampUtc || "") || 0;
    const right = Date.parse(b.startTimestampUtc || b.eventTimestampUtc || "") || 0;
    return right - left;
  });
}

function safeTimestamp(value) {
  if (typeof value !== "string" || value.length > 40) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function safeArchiveName(value) {
  if (typeof value !== "string") return null;
  const basename = path.basename(value.replace(/\\/g, "/"));
  return ARCHIVE_NAME_PATTERN.test(basename) ? basename : null;
}

function restoreConfirmationPhrase(target, archive) {
  return target === RESTORE_TARGET ? `RESTORE ${RESTORE_TARGET}` : `RESTORE ${target} ${archive}`;
}

// Count comparison reported by restore-atlas.js. Anything malformed is dropped, never rendered.
function safeVerification(value) {
  if (!value || typeof value !== "object" || typeof value.ok !== "boolean" || !Array.isArray(value.rows) || value.rows.length > 200) return null;
  const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);
  const rows = [];
  for (const row of value.rows) {
    if (!row || typeof row.collection !== "string" || !/^[^\0$]{1,120}$/.test(row.collection) ||
        count(row.expected) === null || !["OK", "OK (TTL expiry)", "MISMATCH", "MISSING"].includes(row.status)) return null;
    rows.push({ collection: row.collection, expected: row.expected, actual: count(row.actual), status: row.status });
  }
  const names = (list) => (Array.isArray(list) ? list.filter((name) => typeof name === "string" && name.length <= 120).slice(0, 50) : []);
  return { ok: value.ok, rows, extra: names(value.extra), skipped: names(value.skipped) };
}

function publicRestoreRecord({ restoreId = null, status = "idle", archive = null, target = null,
  startedAt = null, completedAt = null, errorCategory = null, stage = null, verification = null, preRestoreBackup = null } = {}) {
  const record = {
    restoreId, status, archive, target, startedAt, completedAt,
    durationMs: startedAt && completedAt ? Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)) : null,
    errorCategory
  };
  // Atlas-only details are added only when present, so Local records keep their existing shape.
  if (ATLAS_STAGES.has(stage)) record.stage = stage;
  const safe = safeVerification(verification);
  if (safe) record.verification = safe;
  if (isBackupFilename(preRestoreBackup)) record.preRestoreBackup = preRestoreBackup;
  return record;
}

function readRestoreJournal(filename) {
  const records = new Map();
  try {
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || !stat.size || stat.size > MAX_RESTORE_JOURNAL_BYTES) throw new Error();
    const text = fs.readFileSync(filename, "utf8");
    if (!text.endsWith("\n")) throw new Error();
    for (const line of text.slice(0, -1).split("\n")) {
      const row = JSON.parse(line);
      const prior = records.get(row.restoreId);
      const startedAt = safeTimestamp(row.startedAt);
      const completedAt = safeTimestamp(row.completedAt);
      if (typeof row.restoreId !== "string" || !RUN_ID_PATTERN.test(row.restoreId) ||
          !isBackupFilename(row.archive) || safeArchiveName(row.archive) !== row.archive ||
          !RESTORE_TARGETS.has(row.target) || !startedAt) throw new Error();
      if (row.status === "starting") {
        if (prior || row.completedAt !== null || row.errorCategory !== null) throw new Error();
      } else if (prior?.status !== "starting" || prior.archive !== row.archive || prior.target !== row.target || prior.startedAt !== startedAt ||
          !completedAt || (row.status === "completed" ? row.errorCategory !== null :
            !["failed", "unknown"].includes(row.status) || !RESTORE_ERROR_CATEGORIES.has(row.errorCategory))) {
        throw new Error();
      }
      records.set(row.restoreId, publicRestoreRecord({ ...row, startedAt, completedAt }));
    }
    return { records, uncertain: false };
  } catch (error) {
    return { records, uncertain: error?.code !== "ENOENT" };
  }
}

function appendRestoreRecord(filename, record, reservedBytes = 0) {
  const descriptor = fs.openSync(filename, "a", 0o600);
  try {
    const data = Buffer.from(`${JSON.stringify(record)}\n`);
    if (fs.fstatSync(descriptor).size + data.length + reservedBytes > MAX_RESTORE_JOURNAL_BYTES) throw new Error();
    if (fs.writeSync(descriptor, data) !== data.length) throw new Error();
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function failureCategory(record) {
  if (!record || record.outcome === "succeeded") return null;
  if (record.outcome === "rejected") return "backup_lock_rejected";
  if (record.stage === "source database dump") return "source_dump_failed";
  if (record.stage === "local validation database cleanup") return "validation_cleanup_failed";
  if (record.stage === "local archive restore validation" || record.stage === "local validation tool availability") return "validation_failed";
  if (record.outcome === "running") return "execution_incomplete";
  return record.outcome === "failed" ? "backup_failed" : null;
}

function toPublicRun(record) {
  if (!record || !RUN_ID_PATTERN.test(String(record.runId || ""))) return null;
  const outcome = ["running", "succeeded", "failed", "rejected"].includes(record.outcome)
    ? record.outcome
    : "unknown";
  return {
    runId: record.runId,
    status: outcome === "running" ? "running" : outcome === "succeeded" ? "succeeded" : outcome === "unknown" ? "unknown" : "failed",
    startedAt: safeTimestamp(record.startTimestampUtc),
    completedAt: safeTimestamp(record.completionTimestampUtc),
    stage: SAFE_STAGES.has(record.stage) ? record.stage : "unknown",
    mongodumpExitCode: Number.isInteger(record.mongodumpExitCode) ? record.mongodumpExitCode : null,
    mongodumpSignal: SAFE_SIGNALS.has(record.mongodumpSignal) ? record.mongodumpSignal : null,
    archive: safeArchiveName(record.archivePath),
    archiveSizeBytes: Number.isSafeInteger(record.archiveSizeBytes) && record.archiveSizeBytes > 0 ? record.archiveSizeBytes : null,
    gzipIntegrity: ["passed", "failed", "not_run"].includes(record.gzipIntegrity) ? record.gzipIntegrity : "not_run",
    verified: false,
    failureCategory: failureCategory(record)
  };
}

function isVerifiedManifest(backupDirectory, record) {
  const archive = safeArchiveName(record && record.archivePath);
  if (!archive || !record || record.outcome !== "succeeded" || record.stage !== "completed" || record.gzipIntegrity !== "passed") return false;
  const archivePath = path.resolve(backupDirectory, archive);
  const manifestPath = path.resolve(backupDirectory, `${archive}.json`);
  if (path.dirname(archivePath) !== path.resolve(backupDirectory) || path.dirname(manifestPath) !== path.resolve(backupDirectory)) return false;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const stat = fs.statSync(archivePath);
    return stat.isFile() && record.archiveSizeBytes === stat.size && validateManifest(manifest, archive, stat.size);
  } catch { return false; }
}

function readVerifiedArchiveRecords(backupDirectory, executionLogPath) {
  let descriptor;
  try {
    const backupRoot = path.resolve(backupDirectory);
    const candidates = new Map();
    const entries = fs.readdirSync(backupRoot, { withFileTypes: true });
    if (entries.length > MAX_ELIGIBILITY_FILES) return [];
    for (const entry of entries) {
      if (!entry.isFile() || !ARCHIVE_NAME_PATTERN.test(entry.name) || entry.name.endsWith(".inprogress")) continue;
      const archivePath = path.resolve(backupRoot, entry.name);
      const manifestPath = path.resolve(backupRoot, `${entry.name}.json`);
      if (path.dirname(archivePath) !== backupRoot || path.dirname(manifestPath) !== backupRoot) continue;
      try {
        const stat = fs.statSync(archivePath);
        if (!stat.isFile()) continue;
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        if (validateManifest(manifest, entry.name, stat.size)) candidates.set(entry.name, { archivePath, archiveSizeBytes: stat.size });
      } catch { /* Missing, malformed, or mismatched manifests are ineligible. */ }
    }
    if (!candidates.size) return [];

    const logStat = fs.statSync(executionLogPath);
    if (!logStat.isFile() || logStat.size > MAX_ELIGIBILITY_LOG_BYTES) return [];
    descriptor = fs.openSync(executionLogPath, "r");
    const chunk = Buffer.alloc(64 * 1024);
    let offset = 0;
    let pending = Buffer.alloc(0);
    const latestByArchive = new Map();
    let corruptEvidence = false;
    while (offset < logStat.size) {
      const read = fs.readSync(descriptor, chunk, 0, Math.min(chunk.length, logStat.size - offset), offset);
      if (read <= 0) { corruptEvidence = true; break; }
      offset += read;
      const data = pending.length ? Buffer.concat([pending, chunk.subarray(0, read)]) : chunk.subarray(0, read);
      let start = 0;
      for (let index = 0; index < data.length; index += 1) {
        if (data[index] !== 0x0a) continue;
        const line = data.subarray(start, index);
        start = index + 1;
        if (line.length > MAX_JSONL_LINE_BYTES) { corruptEvidence = true; break; }
        if (!line.length) continue;
        let record;
        try { record = JSON.parse(line.toString("utf8")); }
        catch { corruptEvidence = true; break; }
        if (!record || typeof record.runId !== "string" || !RUN_ID_PATTERN.test(record.runId)) { corruptEvidence = true; break; }
        const archive = safeArchiveName(record.archivePath);
        const candidate = archive && candidates.get(archive);
        if (candidate) {
          let recordedPath;
          try { recordedPath = path.resolve(record.archivePath); }
          catch { recordedPath = null; }
          if (recordedPath === candidate.archivePath) latestByArchive.set(archive, record);
        }
      }
      if (corruptEvidence) break;
      pending = Buffer.from(data.subarray(start));
      if (pending.length > MAX_JSONL_LINE_BYTES) { corruptEvidence = true; break; }
    }
    if (pending.length) corruptEvidence = true;
    if (corruptEvidence) return [];
    return [...candidates].flatMap(([archive, file]) => {
      const record = latestByArchive.get(archive);
      return record && record.archiveSizeBytes === file.archiveSizeBytes && isVerifiedManifest(backupRoot, record)
        ? [record]
        : [];
    });
  } catch {
    return [];
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* Eligibility remains fail-closed. */ }
    }
  }
}

async function verifyDashboardPairingTicket({ ticket, origin }, fetchImpl = fetch, timeoutSignal = (milliseconds) => AbortSignal.timeout(milliseconds), options = {}) {
  try {
    const backendOrigin = backendOriginForDashboard(origin, options.developmentMode === true);
    if (!backendOrigin) return false;
    const response = await fetchImpl(`${backendOrigin}${PAIRING_TICKET_CONSUME_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket, origin }),
      signal: timeoutSignal(TICKET_VERIFY_TIMEOUT_MS)
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result && result.authorized === true;
  } catch {
    return false;
  }
}

async function verifyDashboardOperationTicket({ ticket, method, path: requestPath, origin }, fetchImpl = fetch, timeoutSignal = (milliseconds) => AbortSignal.timeout(milliseconds), options = {}) {
  try {
    const backendOrigin = backendOriginForDashboard(origin, options.developmentMode === true);
    if (!backendOrigin) return false;
    const response = await fetchImpl(`${backendOrigin}${OPERATION_TICKET_CONSUME_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket, method, path: requestPath, origin }),
      signal: timeoutSignal(TICKET_VERIFY_TIMEOUT_MS)
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result && result.authorized === true;
  } catch {
    return false;
  }
}

function requiresOperationTicket(method, pathname) {
  if (method === "GET" && ["/backup/status", "/backup/history", "/restore/eligible", "/restore/status"].includes(pathname)) return true;
  if (method === "POST" && ["/backup/run", "/restore/run", "/pairing/request", "/pairing/revoke"].includes(pathname)) return true;
  return method === "GET" && /^\/pairing\/request\/[0-9a-f-]{36}$/i.test(pathname);
}

function readLock(lockPath) {
  try {
    const record = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    return {
      present: true,
      runId: typeof record.runId === "string" && RUN_ID_PATTERN.test(record.runId) ? record.runId : null,
      operation: record.operation === "restore" ? "restore" : "backup",
      archive: safeArchiveName(record.archive),
      target: RESTORE_TARGETS.has(record.target) ? record.target : null,
      startedAt: safeTimestamp(record.acquiredAtUtc)
    };
  } catch (error) {
    if (error && error.code === "ENOENT") return { present: false, runId: null, operation: null, archive: null, target: null };
    return { present: true, runId: null, operation: null, archive: null, target: null };
  }
}

async function readRequestBody(req, allowedKeys = []) {
  const declared = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
    const error = new Error("Request body is too large.");
    error.statusCode = 413;
    throw error;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_REQUEST_BYTES) {
      const error = new Error("Request body is too large.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (total === 0) return {};
  if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] || ""))) {
    const error = new Error("Content-Type must be application/json.");
    error.statusCode = 415;
    throw error;
  }
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch {
    const error = new Error("Request body must be valid JSON.");
    error.statusCode = 400;
    throw error;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).some((key) => !allowedKeys.includes(key))) {
    const error = new Error(allowedKeys.length ? "Request body contains unsupported fields." : "Backup requests accept an empty JSON object only.");
    error.statusCode = 400;
    throw error;
  }
  return parsed;
}

function createLocalBackupAgent(options = {}) {
  const root = path.resolve(options.root || ROOT);
  const backupDirectory = path.resolve(options.backupDirectory || path.join(root, "backups"));
  const executionLogPath = path.resolve(options.executionLogPath || path.join(backupDirectory, "backup-execution.jsonl"));
  const lockPath = path.resolve(options.lockPath || path.join(backupDirectory, "backup-execution.lock"));
  const restoreJournalPath = path.join(backupDirectory, "restore-history.jsonl");
  const backupScript = path.resolve(options.backupScript || path.join(root, "scripts", "backup-database.js"));
  const restoreScript = path.resolve(options.restoreScript || path.join(root, "scripts", "restore-database.js"));
  const atlasRestoreScript = path.resolve(options.atlasRestoreScript || path.join(root, "scripts", "restore-atlas.js"));
  // What a production restore of an archive would replace and skip (skip list lives in restore-atlas.js).
  const readArchivePlan = options.readArchivePlan || ((archivePath) => {
    const atlas = require("./restore-atlas");
    const inventory = atlas.readArchiveInventory(archivePath);
    const plan = atlas.productionRestorePlan(inventory);
    return { collectionCount: inventory.length, replace: plan.replace.map((e) => e.name), skip: plan.skip.map((e) => e.name) };
  });
  const archivePlanCache = new Map();
  const deviceTrustPath = path.resolve(options.deviceTrustPath || path.join(backupDirectory, "agent-device-trust.json"));
  const nodeExecutable = options.nodeExecutable || NODE_EXECUTABLE;
  const nodeDirectory = path.dirname(nodeExecutable);
  const toolsDirectory = options.toolsDirectory || TOOLS_DIRECTORY;
  const version = options.version || require(path.join(root, "package.json")).version || "unknown";
  const environment = options.environment || process.env;
  const scoped = scopedLocalEnabled(environment) || options.scoped === true;
  const developmentMode = isLocalBackupDevelopmentMode(environment);
  const allowedOrigins = parseAllowedOrigins(options.allowedOrigins === undefined
    ? environment.FYP_LOCAL_BACKUP_ALLOWED_ORIGINS
    : options.allowedOrigins, { developmentMode });
  const operatorNonce = options.operatorNonce || crypto.randomBytes(32).toString("hex");
  const now = options.now || Date.now;
  const verifyPairingTicket = options.verifyPairingTicket || ((request) => verifyDashboardPairingTicket(request, fetch, undefined, { developmentMode }));
  const verifyOperationTicket = options.verifyOperationTicket || ((request) => verifyDashboardOperationTicket(request, fetch, undefined, { developmentMode }));
  const requestedPort = Number.isInteger(options.port) && options.port >= 0 ? options.port : DEFAULT_PORT;
  const spawnProcess = options.spawnProcess || spawn;
  const runIdWaitMs = Number.isInteger(options.runIdWaitMs) ? options.runIdWaitMs : 1200;

  let server;
  let actualPort = requestedPort;
  let activeRun = null;
  let lastRun = null;
  let activeRestore = null;
  let restorePersistenceFailure = null;
  let stopping = false;
  let closePromise = null;
  const pairingRequests = new Map();
  const deviceChallenges = new Map();
  let session = null;

  function operationChildEnvironment(restore = false) {
    const env = scoped ? buildScopedEnvironment(environment, { agent: true, restore }) : { ...environment };
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") || "Path";
    env[pathKey] = [nodeDirectory, toolsDirectory, env[pathKey]].filter(Boolean).join(path.delimiter);
    return env;
  }

  function rows() { return readJsonlTail(executionLogPath); }
  function publicRun(record) {
    const result = toPublicRun(record);
    if (result) result.verified = isVerifiedManifest(backupDirectory, record);
    // A completed run whose archive and manifest are both gone was pruned by the 7-Verified retention policy.
    if (result && !result.verified && result.archive && record.outcome === "succeeded" && record.stage === "completed") {
      result.removedByRetention = !fs.existsSync(path.join(backupDirectory, result.archive)) &&
        !fs.existsSync(path.join(backupDirectory, `${result.archive}.json`));
    }
    return result;
  }

  function runHistory() { return latestRunRecords(rows()).map(publicRun).filter(Boolean).slice(0, MAX_HISTORY_ITEMS); }

  // Collections a production restore would replace and skip, shown in the confirmation dialog.
  function archivePlan(archivePath, size) {
    const archive = safeArchiveName(archivePath);
    const unknown = { collectionCount: null, productionReplace: null, productionSkipped: null };
    if (!archive) return unknown;
    const key = `${archive}:${size}`;
    if (!archivePlanCache.has(key)) {
      let result = unknown;
      try {
        const plan = readArchivePlan(path.join(backupDirectory, archive));
        const names = (list) => (Array.isArray(list) && list.length <= 200 && list.every((name) => typeof name === "string" && name.length <= 120) ? list : null);
        if (Number.isSafeInteger(plan.collectionCount) && plan.collectionCount > 0 && names(plan.replace) && names(plan.skip)) {
          result = { collectionCount: plan.collectionCount, productionReplace: plan.replace, productionSkipped: plan.skip };
        }
      } catch { /* unknown */ }
      archivePlanCache.set(key, result);
    }
    return archivePlanCache.get(key);
  }

  function verifiedBackups() {
    return readVerifiedArchiveRecords(backupDirectory, executionLogPath)
      .map((record) => ({
        runId: record.runId,
        archive: safeArchiveName(record.archivePath),
        startedAt: safeTimestamp(record.startTimestampUtc),
        completedAt: safeTimestamp(record.completionTimestampUtc),
        archiveSizeBytes: record.archiveSizeBytes,
        ...archivePlan(record.archivePath, record.archiveSizeBytes),
        verified: true,
        validationStatus: "passed"
      }))
      .sort((left, right) => (Date.parse(right.completedAt || "") || 0) - (Date.parse(left.completedAt || "") || 0));
  }

  function latestPublicRun() {
    const history = runHistory();
    return history[0] || null;
  }

  function unresolvedRun() {
    return latestRunRecords(rows()).find((record) => record.outcome === "running") || null;
  }

  function refreshActiveRun(run) {
    if (!run) return;
    const lock = readLock(lockPath);
    if (lock.present && lock.runId && (!run.child || !Number.isInteger(run.child.pid) || readLockOwnerPid(lockPath) === run.child.pid)) {
      run.runId = lock.runId;
    }
    if (!run.runId) {
      const baseline = run.baselineIds;
      const candidate = latestRunRecords(rows()).find((record) => !baseline.has(record.runId) && Date.parse(record.startTimestampUtc || "") >= run.startedMs);
      if (candidate) run.runId = candidate.runId;
    }
    if (run.runId) {
      const latest = latestRunRecords(rows()).find((record) => record.runId === run.runId);
      if (latest) {
        run.publicRecord = publicRun(latest);
        if (latest.outcome === "succeeded") run.status = "succeeded";
        else if (latest.outcome === "failed" || latest.outcome === "rejected") run.status = "failed";
        else run.status = "running";
      }
    }
  }

  function readLockOwnerPid(filename) {
    try {
      const record = JSON.parse(fs.readFileSync(filename, "utf8"));
      return Number.isInteger(record.pid) ? record.pid : null;
    } catch { return null; }
  }

  function currentStatus() {
    let execution;
    if (activeRun) {
      refreshActiveRun(activeRun);
      execution = activeRun.publicRecord
        ? { ...activeRun.publicRecord, status: activeRun.status, requestId: activeRun.requestId }
        : { runId: activeRun.runId, requestId: activeRun.requestId, status: activeRun.status, stage: activeRun.status === "starting" ? "process_starting" : "run_id_pending" };
    } else {
      const lock = readLock(lockPath);
      if (lock.present || unresolvedRun() || uncertainRestore(readRestoreJournal(restoreJournalPath))) {
      const run = lock.runId ? runHistory().find((entry) => entry.runId === lock.runId) : null;
        execution = run ? { ...run, status: "unknown" } : { runId: lock.runId, status: "unknown", stage: "existing_lock_or_unresolved_run" };
      } else {
        execution = lastRun || latestPublicRun() || { runId: null, status: "idle" };
      }
    }
    const backups = verifiedBackups();
    return {
      agent: stopping ? "stopping" : "online",
      execution,
      retainedVerifiedCount: backups.length,
      verifiedBackups: backups
    };
  }

  function uncertainRestore(journal) {
    if (restorePersistenceFailure) return restorePersistenceFailure;
    if (journal.uncertain) return publicRestoreRecord({ status: "unknown", errorCategory: "restore_history_unavailable" });
    const unresolved = [...journal.records.values()].find((record) => ["starting", "unknown"].includes(record.status));
    if (!unresolved) return null;
    if (unresolved.status === "unknown") return unresolved;
    return publicRestoreRecord({ ...unresolved, status: "unknown", errorCategory: "restore_outcome_uncertain" });
  }

  function currentRestoreStatus() {
    const journal = readRestoreJournal(restoreJournalPath);
    const history = [...journal.records.values()].filter((record) => record.status !== "starting").reverse();
    const lock = readLock(lockPath);
    const uncertain = activeRestore ? null : uncertainRestore(journal);
    let restore = activeRestore?.publicRecord || uncertain;
    if (!restore?.restoreId && !activeRestore && lock.present && lock.operation !== "backup") {
      restore = publicRestoreRecord({
        restoreId: lock.runId, status: "unknown", archive: lock.archive, target: lock.target,
        startedAt: lock.startedAt,
        errorCategory: uncertain?.errorCategory || (lock.operation ? "restore_outcome_uncertain" : "operation_lock_uncertain")
      });
    }
    // An uncertain observation must not display the same attempt as a successful one.
    if (restore?.status === "unknown" && restore.restoreId) {
      return { restore, history: [restore, ...history.filter((entry) => entry.restoreId !== restore.restoreId)].slice(0, MAX_HISTORY_ITEMS) };
    }
    return { restore: restore || history[0] || publicRestoreRecord(), history: history.slice(0, MAX_HISTORY_ITEMS) };
  }

  function sendJson(res, statusCode, body, origin, corsAllowed = false) {
    const payload = Buffer.from(JSON.stringify(body));
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": payload.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...(origin && corsAllowed ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {})
    });
    res.end(payload);
  }

  function isAllowedOrigin(origin) { return typeof origin === "string" && allowedOrigins.has(origin); }

  function localPageRequest(req) {
    const origin = req.headers.origin;
    return origin === undefined || localOrigin(origin, actualPort);
  }

  function currentSession() {
    if (session && session.expiresAt <= now()) session = null;
    return session;
  }

  function issueSession(origin) {
    const token = crypto.randomBytes(32).toString("base64url");
    const expiresAt = now() + SESSION_TTL_MS;
    session = { origin, tokenHash: crypto.createHash("sha256").update(token).digest(), expiresAt };
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }

  function bearerSession(req) {
    const current = currentSession();
    const match = /^Bearer ([A-Za-z0-9_-]{40,100})$/.exec(String(req.headers.authorization || ""));
    if (!current || !match || req.headers.origin !== current.origin) return null;
    const candidate = crypto.createHash("sha256").update(match[1]).digest();
    return crypto.timingSafeEqual(candidate, current.tokenHash) ? current : null;
  }

  function purgePairingRequests() {
    const timestamp = now();
    for (const [id, request] of pairingRequests) {
      if (request.expiresAt <= timestamp || (request.status === "approved" && request.redeemBy <= timestamp)) pairingRequests.delete(id);
    }
  }

  function purgeDeviceChallenges() {
    const timestamp = now();
    for (const [id, challenge] of deviceChallenges) if (challenge.expiresAt <= timestamp) deviceChallenges.delete(id);
  }

  function issueDeviceChallenge(origin) {
    purgeDeviceChallenges();
    if (deviceChallenges.size >= MAX_PENDING_DEVICE_CHALLENGES) return null;
    const challengeId = crypto.randomUUID();
    const nonce = crypto.randomBytes(32).toString("base64url");
    const expiresAt = now() + DEVICE_CHALLENGE_TTL_MS;
    deviceChallenges.set(challengeId, { origin, nonce, expiresAt });
    return { challengeId, nonce, expiresAt: new Date(expiresAt).toISOString() };
  }

  function consumeDeviceChallenge({ origin, challengeId, nonce }) {
    purgeDeviceChallenges();
    const challenge = deviceChallenges.get(challengeId);
    if (challenge) deviceChallenges.delete(challengeId);
    if (!challenge || challenge.origin !== origin || challenge.nonce !== nonce || challenge.expiresAt <= now()) return null;
    return challenge;
  }

  function safePairingStatus(request) {
    if (!request || request.expiresAt <= now()) return "expired";
    return request.status;
  }

  function safeOperatorNonce(candidate) {
    if (typeof candidate !== "string" || !/^[a-f0-9]{64}$/i.test(candidate)) return false;
    const actual = Buffer.from(candidate, "hex");
    const expected = Buffer.from(operatorNonce, "hex");
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  function protectedRoute(req, res, origin) {
    if (!isAllowedOrigin(origin)) {
      sendJson(res, 403, { error: "Dashboard origin is not authorized." });
      return null;
    }
    const current = bearerSession(req);
    if (!current) {
      sendJson(res, 401, { error: "Agent session is missing, expired, or revoked." }, origin, true);
      return null;
    }
    return current;
  }

  async function requireOperationTicket(req, res, origin) {
    if (!isAllowedOrigin(origin)) {
      sendJson(res, 403, { error: "Dashboard origin is not authorized." });
      return false;
    }
    const ticket = String(req.headers["x-fyp-privileged-ticket"] || "");
    let authorized = false;
    try {
      authorized = await verifyOperationTicket({ ticket, method: req.method, path: req.url, origin });
    } catch { authorized = false; }
    if (!authorized) {
      sendJson(res, 401, { error: "A valid privileged operation authorization is required." }, origin, true);
      return false;
    }
    return true;
  }

  function conflictForExistingLock() {
    const lock = readLock(lockPath);
    if (lock.present) {
      return { runId: lock.runId, reason: "backup_lock_present_or_uncertain" };
    }
    const uncertain = unresolvedRun();
    if (uncertain) return { runId: uncertain.runId, reason: "previous_run_outcome_uncertain" };
    const uncertainLocalRestore = uncertainRestore(readRestoreJournal(restoreJournalPath));
    if (uncertainLocalRestore) return { runId: uncertainLocalRestore.restoreId, reason: "restore_outcome_uncertain" };
    return null;
  }

  function acquireRestoreLock(restoreId, archive, target) {
    const lockRecord = {
      runId: restoreId,
      pid: process.pid,
      acquiredAtUtc: new Date(now()).toISOString(),
      operation: "restore",
      archive,
      target
    };
    let descriptor;
    try {
      descriptor = fs.openSync(lockPath, "wx", 0o600);
    } catch (error) {
      if (error && error.code === "EEXIST") return null;
      throw new Error("Restore operation lock could not be created.");
    }
    try {
      fs.writeSync(descriptor, `${JSON.stringify(lockRecord)}\n`, null, "utf8");
      fs.fsyncSync(descriptor);
      return lockRecord;
    } catch {
      // Keep an incomplete lock as an uncertain operation; never remove it automatically.
      throw new Error("Restore operation lock is incomplete and requires manual review.");
    } finally {
      fs.closeSync(descriptor);
    }
  }

  function releaseRestoreLock(restoreId) {
    let current;
    try { current = JSON.parse(fs.readFileSync(lockPath, "utf8")); }
    catch { return false; }
    if (!current || current.operation !== "restore" || current.runId !== restoreId || current.pid !== process.pid) return false;
    try { fs.unlinkSync(lockPath); return true; }
    catch { return false; }
  }

  function startRestore(archive, archivePath, restoreId = crypto.randomUUID(), target = RESTORE_TARGET) {
    const startedAt = new Date(now()).toISOString();
    const atlas = target !== RESTORE_TARGET;
    const restore = {
      restoreId,
      status: "starting",
      publicRecord: publicRestoreRecord({ restoreId, status: "starting", archive, target, startedAt }),
      child: null,
      completion: null,
      resolveCompletion: null,
      failedStage: null
    };
    restore.completion = new Promise((resolve) => { restore.resolveCompletion = resolve; });
    const lock = acquireRestoreLock(restoreId, archive, target);
    if (!lock) return { restore, conflict: true };
    const journal = readRestoreJournal(restoreJournalPath);
    if (uncertainRestore(journal)) throw new Error("Restore history requires review.");
    if (journal.records.has(restoreId)) {
      if (!releaseRestoreLock(restoreId)) throw new Error("Restore lock release could not be confirmed.");
      return { restore, duplicate: true };
    }
    try {
      appendRestoreRecord(restoreJournalPath, restore.publicRecord, 8192);
    } catch {
      restorePersistenceFailure = publicRestoreRecord({
        ...restore.publicRecord, status: "unknown", errorCategory: "restore_history_unavailable"
      });
      throw new Error("Restore attempt could not be recorded.");
    }
    activeRestore = restore;
    let settled = false;
    const finish = (status, errorCategory, releaseLock) => {
      if (settled) return;
      settled = true;
      const completedAt = new Date(now()).toISOString();
      let record = publicRestoreRecord({ ...restore.publicRecord, status, completedAt, errorCategory });
      try {
        // Record the outcome before releasing the lock. If the write fails, leave the lock in place.
        const journal = readRestoreJournal(restoreJournalPath);
        const accepted = journal.records.get(restoreId);
        if (journal.uncertain || accepted?.status !== "starting" || accepted.target !== record.target ||
            accepted.archive !== record.archive || accepted.startedAt !== record.startedAt) throw new Error();
        appendRestoreRecord(restoreJournalPath, record);
        if (releaseLock && !releaseRestoreLock(restoreId)) {
          restorePersistenceFailure = publicRestoreRecord({
            ...record, status: "unknown", errorCategory: "restore_lock_release_unconfirmed"
          });
        }
      } catch {
        restorePersistenceFailure = publicRestoreRecord({
          ...record, status: "unknown", errorCategory: "restore_history_unavailable"
        });
      }
      record = restorePersistenceFailure || record;
      restore.status = record.status;
      restore.publicRecord = record;
      activeRestore = null;
      restore.resolveCompletion();
    };

    try {
      if (atlas) {
        // restore-atlas.js receives the phrase the Agent already validated, and runs its
        // production pre-restore backup under this restore's shared lock.
        restore.child = spawnProcess(nodeExecutable, [atlasRestoreScript, archive,
          ...(target === ATLAS_DRILL_TARGET ? ["--drill"] : []),
          "--confirm", restoreConfirmationPhrase(target, archive),
          "--progress-json"
        ], {
          cwd: root,
          env: { ...operationChildEnvironment(true), FYP_RESTORE_HELD_LOCK_ID: restoreId },
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"]
        });
        watchAtlasProgress(restore);
      } else {
        restore.child = spawnProcess(nodeExecutable, [restoreScript,
          "--archive", archivePath,
          "--target", RESTORE_TARGET,
          "--confirm-target", RESTORE_TARGET,
          "--confirm-restore", `RESTORE ${RESTORE_TARGET}`
        ], { cwd: root, env: operationChildEnvironment(true), windowsHide: true, stdio: "ignore" });
      }
    } catch {
      finish("failed", "restore_process_start_failed", true);
      return { restore, startError: true };
    }
    restore.child.once("spawn", () => {
      restore.status = "running";
      restore.publicRecord = { ...restore.publicRecord, status: "running" };
    });
    restore.child.once("error", () => {
      if (restore.status === "running") finish("unknown", "restore_termination_uncertain", false);
      else finish("failed", "restore_process_start_failed", true);
    });
    restore.child.once("close", (code, signal) => {
      if (signal || !Number.isInteger(code)) {
        // A signalled restore may have applied only some collections. Preserve the lock.
        finish("unknown", "restore_termination_uncertain", false);
      } else if (code === 0) {
        finish("completed", null, true);
      } else {
        finish("failed", atlasFailureCategory(restore), true);
      }
    });
    return { restore, startError: false };
  }

  function atlasFailureCategory(restore) {
    if (restore.failedStage === "pre-restore backup") return "pre_restore_backup_failed";
    if (restore.failedStage === "count verification" || restore.publicRecord.verification?.ok === false) return "restore_verification_failed";
    return "restore_process_failed";
  }

  // Reads only "@@restore-atlas {json}" lines from restore-atlas.js stdout; all other output is discarded.
  function watchAtlasProgress(restore) {
    const { stdout, stderr } = restore.child;
    if (stderr && typeof stderr.resume === "function") stderr.resume();
    if (!stdout || typeof stdout.on !== "function") return;
    let buffer = "";
    stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > MAX_JSONL_LINE_BYTES && !buffer.includes("\n")) buffer = "";
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line.startsWith(ATLAS_PROGRESS_PREFIX) || line.length > MAX_JSONL_LINE_BYTES) continue;
        let event;
        try { event = JSON.parse(line.slice(ATLAS_PROGRESS_PREFIX.length)); } catch { continue; }
        if (!event || typeof event !== "object") continue;
        if (typeof event.failedStage === "string") restore.failedStage = event.failedStage.slice(0, 64);
        const update = {};
        if (ATLAS_STAGES.has(event.stage)) update.stage = event.stage;
        const verification = safeVerification(event.verification);
        if (verification) update.verification = verification;
        if (isBackupFilename(event.preRestoreBackup)) update.preRestoreBackup = event.preRestoreBackup;
        if (Object.keys(update).length && activeRestore === restore) {
          restore.publicRecord = publicRestoreRecord({ ...restore.publicRecord, ...update });
        }
      }
    });
  }

  function startBackup() {
    const baselineIds = new Set(latestRunRecords(rows()).map((record) => record.runId));
    const run = {
      requestId: crypto.randomUUID(),
      runId: null,
      status: "starting",
      publicRecord: null,
      startedMs: Date.now(),
      baselineIds,
      child: null,
      completion: null,
      resolveCompletion: null
    };
    run.completion = new Promise((resolve) => { run.resolveCompletion = resolve; });
    activeRun = run;
    lastRun = { requestId: run.requestId, runId: null, status: "starting", stage: "process_starting" };

    try {
      run.child = spawnProcess(nodeExecutable, scoped ? [backupScript, "--scoped"] : [backupScript], {
        cwd: root,
        env: operationChildEnvironment(),
        windowsHide: true,
        stdio: "ignore"
      });
    } catch {
      run.status = "failed";
      lastRun = { requestId: run.requestId, runId: null, status: "failed", failureCategory: "process_start_failed" };
      run.resolveCompletion();
      activeRun = null;
      return { run, startError: true };
    }

    run.child.once("spawn", () => {
      if (run.status === "starting") run.status = "running";
      refreshActiveRun(run);
    });
    run.child.once("error", () => {
      run.spawnError = true;
    });
    run.child.once("close", (code, signal) => {
      refreshActiveRun(run);
      if (run.status !== "succeeded" && run.status !== "failed") {
        run.status = run.runId ? "unknown" : "failed";
      }
      const record = run.publicRecord;
      lastRun = record
        ? { ...record, requestId: run.requestId, status: run.status }
        : {
          runId: null,
          requestId: run.requestId,
          status: run.status,
          failureCategory: run.spawnError ? "process_start_failed" : code === 0 ? "completion_unconfirmed" : "backup_process_failed",
          processExitCode: Number.isInteger(code) ? code : null,
          processSignal: typeof signal === "string" ? signal : null
        };
      run.resolveCompletion();
      activeRun = null;
    });
    return { run, startError: false };
  }

  async function waitForRunId(run) {
    const started = Date.now();
    while (!run.runId && run.status !== "failed" && Date.now() - started < runIdWaitMs) {
      refreshActiveRun(run);
      if (run.runId || run.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    refreshActiveRun(run);
  }

  async function handle(req, res) {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!isTrustedRequest(req, actualPort, allowedOrigins)) {
      sendJson(res, 403, { error: "Loopback access only." });
      return;
    }
    let pathname;
    try { pathname = new URL(req.url, `http://127.0.0.1:${actualPort}`).pathname; }
    catch { sendJson(res, 400, { error: "Invalid request path." }); return; }

    if (req.method === "OPTIONS") {
      if (!isAllowedOrigin(origin)) { sendJson(res, 403, { error: "Origin is not permitted." }); return; }
      const requestedMethod = String(req.headers["access-control-request-method"] || "").toUpperCase();
      const requestedHeaders = String(req.headers["access-control-request-headers"] || "").split(",").map((header) => header.trim().toLowerCase()).filter(Boolean);
      if (!["GET", "POST", "DELETE"].includes(requestedMethod) || requestedHeaders.some((header) => !["authorization", "content-type", "x-fyp-privileged-ticket"].includes(header))) {
        sendJson(res, 403, { error: "Preflight request is not permitted." }); return;
      }
      const allowPrivateNetwork = String(req.headers["access-control-request-private-network"] || "").toLowerCase() === "true";
      res.writeHead(204, {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, X-FYP-Privileged-Ticket",
        "Access-Control-Max-Age": "600",
        ...(allowPrivateNetwork ? { "Access-Control-Allow-Private-Network": "true" } : {}),
        Vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network"
      });
      res.end(); return;
    }

    if (requiresOperationTicket(req.method, pathname) && !(await requireOperationTicket(req, res, origin))) return;

    if (req.method === "GET" && pathname === "/pairing/operator") {
      if (!localPageRequest(req)) { sendJson(res, 403, { error: "Operator approval is available only from loopback." }); return; }
      const nonce = crypto.randomBytes(18).toString("base64");
      const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Local Backup Agent pairing</title><main><h1>Dashboard device authorization</h1><p>Approve only a dashboard origin you recognize. Replacing a designated device or recovering damaged trust state requires explicit local approval.</p><div id="requests">Loading…</div></main><script nonce="${nonce}">const csrf="${operatorNonce}";async function refresh(){const box=document.getElementById('requests');try{const r=await fetch('/pairing/pending',{cache:'no-store'});if(!r.ok)throw Error();const d=await r.json();box.replaceChildren();if(!d.items.length){box.textContent='No pending device authorization requests.';return}for(const q of d.items){const article=document.createElement('article');const title=document.createElement('p');title.textContent=(q.recovery?'Recover designated device for ':q.reEnrollment?'Replace designated device for ':'Enroll designated device for ')+q.origin+' \u2014 Challenge: '+q.challenge;article.append(title);for(const action of ['approve','deny']){const b=document.createElement('button');b.textContent=action==='approve'?(q.recovery?'Approve trust recovery':q.reEnrollment?'Approve device replacement':'Approve device enrollment'):'Deny';b.onclick=async()=>{const prompt=(q.recovery?'Recover damaged device authorization for ':q.reEnrollment?'Replace the existing authorized device for ':'Authorize a device for ')+q.origin+' with challenge '+q.challenge+'?';if(action==='approve'&&!confirm(prompt))return;await fetch('/pairing/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({requestId:q.requestId,challenge:q.challenge,operatorNonce:csrf})});refresh()};article.append(b)}box.append(article)}}catch{box.textContent='Could not read local device authorization requests.'}}refresh();setInterval(refresh,3000)</script></html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`, "Referrer-Policy": "no-referrer" });
      res.end(html); return;
    }
    if (req.method === "GET" && pathname === "/pairing/pending") {
      if (!localPageRequest(req)) { sendJson(res, 403, { error: "Operator approval is available only from loopback." }); return; }
      purgePairingRequests();
      const items = [...pairingRequests.values()].filter((item) => item.status === "pending")
        .map((item) => ({ requestId: item.requestId, origin: item.origin, challenge: item.challenge, reEnrollment: item.reEnrollment === true, recovery: item.recovery === true, expiresAt: new Date(item.expiresAt).toISOString() }));
      sendJson(res, 200, { items }); return;
    }
    if (req.method === "POST" && (pathname === "/pairing/approve" || pathname === "/pairing/deny")) {
      if (!origin || !localOrigin(origin, actualPort)) { sendJson(res, 403, { error: "Operator approval requires a local browser action." }); return; }
      let body;
      try { body = await readRequestBody(req, ["requestId", "challenge", "operatorNonce"]); } catch (error) { sendJson(res, error.statusCode || 400, { error: error.message }); return; }
      purgePairingRequests();
      const item = pairingRequests.get(body.requestId);
      if (!item || item.status !== "pending" || item.challenge !== body.challenge || !safeOperatorNonce(body.operatorNonce)) {
        sendJson(res, 400, { error: "Pairing request or operator approval is invalid or expired." }); return;
      }
      if (pathname.endsWith("/deny")) { item.status = "denied"; sendJson(res, 200, { status: "denied" }); return; }
      if (currentSession() && !item.reEnrollment && !item.recovery) { sendJson(res, 409, { error: "An active dashboard session must be revoked or expire before initial enrollment." }); return; }
      const trustState = readDeviceTrustState(deviceTrustPath);
      if ((item.recovery && (trustState.state !== "corrupt" || !trustState.fingerprint || trustState.fingerprint !== item.previousTrustFingerprint)) ||
          (!item.recovery && trustState.state === "corrupt") ||
          (item.reEnrollment && (trustState.state !== "enrolled" || trustState.record.deviceId !== item.previousDeviceId || trustState.record.origin !== item.previousOrigin)) ||
          (!item.reEnrollment && !item.recovery && trustState.state !== "missing")) {
        sendJson(res, 409, { error: "The designated device state changed. Review the Local Backup Agent before retrying.", code: "DEVICE_TRUST_STATE_UNAVAILABLE" }); return;
      }
      try {
        persistDeviceTrustState(deviceTrustPath, {
          version: 1,
          origin: item.origin,
          deviceId: item.deviceId,
          publicKey: item.publicKey,
          enrolledAt: new Date(now()).toISOString()
        });
      } catch {
        sendJson(res, 503, { error: "The designated device could not be saved. No new session was issued.", code: "DEVICE_TRUST_STATE_UNAVAILABLE" }); return;
      }
      if (item.reEnrollment || item.recovery) session = null;
      const token = crypto.randomBytes(32).toString("base64url");
      item.status = "approved"; item.token = token; item.redeemBy = now() + PAIRING_REDEEM_TTL_MS;
      sendJson(res, 200, { status: "approved" }); return;
    }
    if (req.method === "GET" && pathname === "/pairing/device-challenge") {
      if (!isAllowedOrigin(origin)) { sendJson(res, 403, { error: "Dashboard origin is not configured for device authorization." }); return; }
      const challenge = issueDeviceChallenge(origin);
      if (!challenge) { sendJson(res, 429, { error: "Too many pending device challenges." }, origin, true); return; }
      sendJson(res, 200, challenge, origin, true); return;
    }
    if (req.method === "POST" && pathname === "/pairing/request") {
      if (!isAllowedOrigin(origin)) { sendJson(res, 403, { error: "Dashboard origin is not configured for pairing." }); return; }
      let body;
      try { body = await readRequestBody(req, ["ticket", "challengeId", "nonce", "deviceId", "publicKey", "signature"]); } catch (error) { sendJson(res, error.statusCode || 400, { error: error.message }, origin, true); return; }
      if (typeof body.ticket !== "string" || !/^[A-Za-z0-9_-]{40,100}$/.test(body.ticket) ||
          typeof body.challengeId !== "string" || !RUN_ID_PATTERN.test(body.challengeId) ||
          typeof body.nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.nonce)) {
        sendJson(res, 401, { error: "Administrator pairing authorization is required." }, origin, true); return;
      }
      const deviceChallenge = consumeDeviceChallenge({ origin, challengeId: body.challengeId, nonce: body.nonce });
      if (!deviceChallenge) { sendJson(res, 401, { error: "Device authorization challenge is invalid, expired, or already used.", code: "DEVICE_CHALLENGE_INVALID" }, origin, true); return; }
      const trustState = readDeviceTrustState(deviceTrustPath);
      if (trustState.state === "corrupt" && !trustState.fingerprint) {
        sendJson(res, 503, { error: "The saved device authorization state cannot be safely replaced. Local review is required.", code: "DEVICE_TRUST_STATE_UNAVAILABLE" }, origin, true); return;
      }
      const suppliedPublicKey = canonicalDevicePublicKey(body.publicKey);
      const deviceId = suppliedPublicKey && deviceIdForPublicKey(suppliedPublicKey);
      if (!suppliedPublicKey || body.deviceId !== deviceId) {
        sendJson(res, 400, { error: "Device public key is invalid.", code: "DEVICE_PROOF_INVALID" }, origin, true); return;
      }
      const sameDevice = trustState.state === "enrolled" && trustState.record.origin === origin && trustState.record.deviceId === deviceId;
      const proofValid = verifyDeviceProof({
        origin, challengeId: body.challengeId, nonce: body.nonce, signature: body.signature,
        deviceId, suppliedPublicKey
      }, sameDevice ? trustState.record.publicKey : undefined);
      if (!proofValid) { sendJson(res, 401, { error: "Device proof is invalid.", code: "DEVICE_PROOF_INVALID" }, origin, true); return; }
      purgePairingRequests();
      if (sameDevice) {
        let ticketAuthorized = false;
        try { ticketAuthorized = await verifyPairingTicket({ ticket: body.ticket, origin }); } catch { ticketAuthorized = false; }
        if (!ticketAuthorized) { sendJson(res, 401, { error: "Administrator pairing authorization is invalid or expired." }, origin, true); return; }
        const issued = issueSession(origin);
        sendJson(res, 200, { status: "approved", code: "DEVICE_RECONNECTED", token: issued.token, expiresAt: issued.expiresAt, autoReconnected: true }, origin, true); return;
      }
      if (trustState.state === "missing" && currentSession()) { sendJson(res, 409, { error: "An active dashboard session prevents initial device enrollment." }, origin, true); return; }
      if ([...pairingRequests.values()].filter((item) => item.status === "pending").length >= MAX_PENDING_PAIRINGS) {
        sendJson(res, 429, { error: "Too many pending pairing requests." }, origin, true); return;
      }
      let ticketAuthorized = false;
      try { ticketAuthorized = await verifyPairingTicket({ ticket: body.ticket, origin }); } catch { ticketAuthorized = false; }
      if (!ticketAuthorized) { sendJson(res, 401, { error: "Administrator pairing authorization is invalid or expired." }, origin, true); return; }
      const requestId = crypto.randomUUID();
      const challenge = crypto.randomBytes(3).toString("hex").toUpperCase();
      const expiresAt = now() + PAIRING_REQUEST_TTL_MS;
      const reEnrollment = trustState.state === "enrolled";
      const recovery = trustState.state === "corrupt";
      pairingRequests.set(requestId, {
        requestId, origin, challenge, expiresAt, status: "pending", token: null, redeemed: false,
        deviceId, publicKey: suppliedPublicKey, reEnrollment, recovery,
        previousDeviceId: reEnrollment ? trustState.record.deviceId : null,
        previousOrigin: reEnrollment ? trustState.record.origin : null,
        previousTrustFingerprint: recovery ? trustState.fingerprint : null
      });
      sendJson(res, 202, {
        requestId, challenge, status: "pending", expiresAt: new Date(expiresAt).toISOString(), reEnrollment,
        recovery,
        code: recovery ? "DEVICE_TRUST_RECOVERY_APPROVAL_REQUIRED" : reEnrollment ? "DEVICE_REENROLLMENT_APPROVAL_REQUIRED" : "DEVICE_ENROLLMENT_APPROVAL_REQUIRED"
      }, origin, true); return;
    }
    const pairingPoll = req.method === "GET" && /^\/pairing\/request\/[0-9a-f-]{36}$/i.test(pathname);
    if (pairingPoll) {
      const requestId = pathname.split("/").pop();
      const item = pairingRequests.get(requestId);
      if (!item || origin !== item.origin || !isAllowedOrigin(origin)) { sendJson(res, 404, { error: "Pairing request not found." }, origin, isAllowedOrigin(origin)); return; }
      if (item.expiresAt <= now() || (item.status === "approved" && item.redeemBy <= now())) {
        pairingRequests.delete(requestId); sendJson(res, 410, { status: "expired" }, origin, true); return;
      }
      if (item.status === "approved" && item.token && !item.redeemed) {
        if (currentSession()) { sendJson(res, 409, { error: "An active dashboard session already exists." }, origin, true); return; }
        item.redeemed = true; const token = item.token; item.token = null;
        const expiresAt = now() + SESSION_TTL_MS;
        session = { origin: item.origin, tokenHash: crypto.createHash("sha256").update(token).digest(), expiresAt };
        sendJson(res, 200, { status: "approved", token, expiresAt: new Date(expiresAt).toISOString() }, origin, true); return;
      }
      sendJson(res, 200, { status: item.status }, origin, true); return;
    }

    if (req.method === "GET" && pathname === "/health") {
      if (origin && !isAllowedOrigin(origin)) { sendJson(res, 403, { error: "Dashboard origin is not authorized." }); return; }
      sendJson(res, 200, { status: "online", version }, origin, isAllowedOrigin(origin)); return;
    }
    if (req.method === "POST" && pathname === "/pairing/revoke") {
      if (!protectedRoute(req, res, origin)) return;
      session = null; pairingRequests.clear();
      sendJson(res, 200, { status: "revoked" }, origin, true); return;
    }
    if (["/backup/status", "/backup/history", "/backup/run", "/restore/eligible", "/restore/status", "/restore/run"].includes(pathname) && !protectedRoute(req, res, origin)) return;
    if (req.method === "GET" && pathname === "/backup/status") { sendJson(res, 200, currentStatus(), origin, true); return; }
    if (req.method === "GET" && pathname === "/backup/history") {
      let limit = 20;
      try {
        const url = new URL(req.url, `http://127.0.0.1:${actualPort}`);
        if (url.searchParams.has("limit")) { const value = url.searchParams.get("limit"); if (!/^\d{1,2}$/.test(value || "")) throw new Error(); limit = Number(value); if (limit < 1 || limit > MAX_HISTORY_ITEMS) throw new Error(); }
      } catch { sendJson(res, 400, { error: "History limit must be between 1 and 50." }, origin, true); return; }
      sendJson(res, 200, { items: runHistory().slice(0, limit) }, origin, true); return;
    }
    if (req.method === "GET" && pathname === "/restore/eligible") {
      const items = verifiedBackups();
      sendJson(res, 200, { items }, origin, true); return;
    }
    if (req.method === "GET" && pathname === "/restore/status") {
      sendJson(res, 200, { agent: stopping ? "stopping" : "online", ...currentRestoreStatus() }, origin, true); return;
    }
    if (req.method === "POST" && pathname === "/restore/run") {
      let body;
      try { body = await readRequestBody(req, ["archive", "target", "confirmTarget", "confirmRestore", "clientRequestId"]); }
      catch (error) { sendJson(res, error.statusCode || 400, { error: error.message }, origin, true); return; }
      if (stopping) { sendJson(res, 503, { error: "Agent is shutting down." }, origin, true); return; }
      if (activeRestore || (activeRun && ["starting", "running"].includes(activeRun.status))) {
        sendJson(res, 409, { error: "Another backup or restore operation is already running." }, origin, true); return;
      }
      const conflict = conflictForExistingLock();
      if (conflict) { sendJson(res, 409, { error: "An existing or uncertain backup/restore lock blocks a new operation." }, origin, true); return; }
      const target = body.target;
      if (typeof target !== "string" || !RESTORE_TARGETS.has(target)) {
        sendJson(res, 400, { error: "Restore target is not permitted." }, origin, true); return;
      }
      if (body.confirmTarget !== target || typeof body.archive !== "string" ||
          body.confirmRestore !== restoreConfirmationPhrase(target, body.archive)) {
        sendJson(res, 400, { error: `Restore requires target and confirmations to exactly match: ${restoreConfirmationPhrase(target, safeArchiveName(body.archive) || "<archive>")}.` }, origin, true); return;
      }
      if (target === RESTORE_TARGET) {
        try { validateRestoreTarget(target); }
        catch { sendJson(res, 400, { error: "Restore target is not permitted." }, origin, true); return; }
      } else if (scoped) {
        sendJson(res, 503, { error: "Atlas restore is not available in Scoped Local mode." }, origin, true); return;
      }
      if (body.clientRequestId !== undefined &&
          (typeof body.clientRequestId !== "string" || !RUN_ID_PATTERN.test(body.clientRequestId))) {
        sendJson(res, 400, { error: "Restore request identifier must be a UUID." }, origin, true); return;
      }
      const archive = safeArchiveName(body.archive);
      if (!archive || archive !== body.archive) { sendJson(res, 400, { error: "Select an eligible verified archive by filename." }, origin, true); return; }
      const eligible = verifiedBackups().find((item) => item.archive === archive);
      if (!eligible) { sendJson(res, 409, { error: "Selected archive is no longer verified or eligible for restore." }, origin, true); return; }
      if (!fs.existsSync(nodeExecutable) || !fs.existsSync(target === RESTORE_TARGET ? restoreScript : atlasRestoreScript)) {
        sendJson(res, 503, { error: "Configured Node.js runtime or restore entry point is unavailable." }, origin, true); return;
      }
      const archivePath = path.resolve(backupDirectory, archive);
      if (path.dirname(archivePath) !== backupDirectory) { sendJson(res, 400, { error: "Archive path is not permitted." }, origin, true); return; }
      let started;
      try { started = startRestore(archive, archivePath, body.clientRequestId?.toLowerCase(), target); }
      catch { sendJson(res, 503, { error: "Restore operation lock or history could not be safely established." }, origin, true); return; }
      if (started.duplicate) { sendJson(res, 409, { error: "Restore request was already recorded.", restoreId: started.restore.restoreId }, origin, true); return; }
      if (started.conflict) { sendJson(res, 409, { error: "Another or uncertain operation holds the shared execution lock." }, origin, true); return; }
      if (started.startError) { sendJson(res, 503, { error: "Restore process could not be started." }, origin, true); return; }
      sendJson(res, 202, { restoreId: started.restore.restoreId, status: started.restore.status, archive, target }, origin, true); return;
    }
    if (req.method === "POST" && pathname === "/backup/run") {
      try { await readRequestBody(req); } catch (error) { sendJson(res, error.statusCode || 400, { error: error.message }, origin, true); return; }
      if (stopping) { sendJson(res, 503, { error: "Agent is shutting down." }, origin, true); return; }
      if (activeRun && ["starting", "running"].includes(activeRun.status)) {
        refreshActiveRun(activeRun); sendJson(res, 409, { error: "A backup is already running.", runId: activeRun.runId, status: activeRun.status }, origin, true); return;
      }
      const conflict = conflictForExistingLock();
      if (conflict) { sendJson(res, 409, { error: "An existing or uncertain backup execution blocks a new run.", runId: conflict.runId, status: "unknown" }, origin, true); return; }
      if (!fs.existsSync(nodeExecutable) || !fs.existsSync(backupScript)) { sendJson(res, 503, { error: "Configured Node.js runtime or backup entry point is unavailable." }, origin, true); return; }
      const started = startBackup();
      if (started.startError) { sendJson(res, 503, { error: "Backup process could not be started.", requestId: started.run.requestId, status: "failed" }, origin, true); return; }
      await waitForRunId(started.run);
      sendJson(res, 202, { requestId: started.run.requestId, runId: started.run.runId, status: started.run.status }, origin, true); return;
    }
    sendJson(res, 404, { error: "Endpoint not found." }, origin, isAllowedOrigin(origin));
  }

  function listen() {
    if (server) return Promise.reject(new Error("Agent server has already been initialized."));
    server = http.createServer((req, res) => {
      handle(req, res).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { error: "Agent request failed." });
        else res.destroy();
      });
    });
    return new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        const address = server.address();
        actualPort = address.port;
        resolve({ host: "127.0.0.1", port: actualPort });
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(requestedPort, "127.0.0.1");
    });
  }

  function close() {
    if (closePromise) return closePromise;
    stopping = true;
    const serverClosed = new Promise((resolve) => {
      if (!server || !server.listening) { resolve(); return; }
      server.close(() => resolve());
    });
    const childCompletions = [activeRun && activeRun.completion, activeRestore && activeRestore.completion].filter(Boolean);
    closePromise = Promise.all([serverClosed, ...childCompletions]).then(() => undefined);
    return closePromise;
  }

  return {
    listen,
    close,
    get port() { return actualPort; },
    get status() { return currentStatus(); }
  };
}

async function main(args = process.argv.slice(2)) {
  const agent = createLocalBackupAgent({ scoped: requestedLocalScope(args) });
  const address = await agent.listen();
  console.log(`Local Backup Agent listening on http://${address.host}:${address.port}`);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    agent.close().then(() => { process.exitCode = 0; }).catch(() => { process.exitCode = 1; });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Local Backup Agent could not start (${startupFailureCategory(error)}).`);
    process.exitCode = 1;
  });
}

module.exports = {
  createLocalBackupAgent,
  isLocalBackupDevelopmentMode,
  startupFailureCategory,
  isLoopbackAddress,
  isTrustedRequest,
  readJsonlTail,
  latestRunRecords,
  toPublicRun,
  readLock,
  verifyDashboardPairingTicket,
  verifyDashboardOperationTicket,
  requiresOperationTicket,
  DEFAULT_PORT,
  NODE_EXECUTABLE,
  TOOLS_DIRECTORY
};
