"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const mongoose = require("mongoose");
const { MongoClient } = mongoose.mongo;
const { maintenanceEnabled, createMaintenanceRuntime } = require("./maintenance-runtime");
const {
  SCOPED_RUNTIME_USER, SCOPED_BACKUP_USER, SCOPED_RESTORE_URI, requestedLocalScope,
  isScopedMongoIdentity, loadScopedMongoUri, buildScopedEnvironment
} = require("./scoped-local-credentials");
const {
  DATABASE_NAME, createBackupNames, createManifest, validateManifest, validateGzipFile,
  selectRetention, cleanupStaleCredentialDirs, resolveRestoreUri,
  createValidationDatabaseName, isValidationDatabaseName, buildValidationRestoreArgs,
  validateLocalRestoreUri
} = require("./backup-lib");

const ROOT = path.resolve(__dirname, "..");
const BACKUP_DIR = path.join(ROOT, "backups");
const EXECUTION_LOG_NAME = "backup-execution.jsonl";
const EXECUTION_LOCK_NAME = "backup-execution.lock";
const VALIDATION_SERVICE_NAME = "FYPMongoValidationV2";
const VALIDATION_READY_TIMEOUT_MS = 15000;
const MAX_CAPTURED_TOOL_OUTPUT_BYTES = 256 * 1024;
const MAX_FAILURE_DIAGNOSTIC_CHARS = 1000;
const SCOPED_DATABASE_TOOLS = "D:\\Tools\\MongoDB\\DatabaseTools";

class ToolExecutionError extends Error {
  constructor(message, metadata, stderrText = "") {
    super(message);
    this.name = "ToolExecutionError";
    Object.assign(this, metadata);
    Object.defineProperty(this, "stderrText", {
      value: String(stderrText || ""),
      enumerable: false,
      configurable: false,
      writable: false
    });
  }
}

function loadMongoUriFromEnvFile(environment) {
  loadMongoUriVariableFromEnvFile("MONGODB_URI", environment);
  loadMongoUriVariableFromEnvFile("MONGODB_RESTORE_URI", environment);
  loadMongoUriVariableFromEnvFile("FYP_MAINTENANCE_ENABLED", environment);
}

function loadMongoUriVariableFromEnvFile(variableName, environment) {
  if (environment[variableName] ||
      (variableName === "FYP_MAINTENANCE_ENABLED" && environment[variableName] !== undefined)) return;
  const envPath = path.join(ROOT, ".env");
  if (!fs.existsSync(envPath)) return;
  const pattern = new RegExp(`^\\s*${variableName}\\s*=`);
  const line = fs.readFileSync(envPath, "utf8").split(/\r?\n/).find((row) => pattern.test(row));
  if (!line) return;
  let value = line.slice(line.indexOf("=") + 1).trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
  environment[variableName] = value;
}

function runSync(executable, args, options = {}) {
  const result = spawnSync(executable, args, { encoding: "utf8", windowsHide: true, ...options });
  if (result.error) throw new Error(`${path.basename(executable)} could not be started (${result.error.code || "process error"}).`);
  if (result.status !== 0) throw new Error(`${path.basename(executable)} failed with exit code ${result.status}.`);
  return `${result.stdout || ""}${result.stderr || ""}`.trim();
}

function run(executable, args, { onProcess, timeoutMs = 0, spawnProcess = spawn, environment } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let spawnError;
    let callbackError;
    let timedOut = false;
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const capture = (target, streamName) => (chunk) => {
      const buffer = Buffer.from(chunk);
      const capturedBytes = streamName === "stderr" ? stderrBytes : stdoutBytes;
      if (capturedBytes >= MAX_CAPTURED_TOOL_OUTPUT_BYTES) return;
      const allowed = Math.min(buffer.length, MAX_CAPTURED_TOOL_OUTPUT_BYTES - capturedBytes);
      target.push(buffer.subarray(0, allowed));
      if (streamName === "stderr") stderrBytes += allowed;
      else stdoutBytes += allowed;
    };
    const report = (metadata) => {
      if (typeof onProcess !== "function") return;
      try { onProcess(metadata); }
      catch (error) {
        if (child && child.exitCode === null && !child.killed) child.kill();
        throw error;
      }
    };
    const finishError = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    try {
      child = spawnProcess(executable, args, {
        windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...(environment && { env: environment })
      });
    } catch (error) {
      try { report({ phase: "spawn", processCreated: false, spawnErrorCode: error.code || "SPAWN_ERROR" }); }
      catch (reportError) { error = reportError; }
      finishError(new ToolExecutionError(
        `${path.basename(executable)} could not be started (${error.code || "process error"}).`,
        { executableName: path.basename(executable), processCreated: false, spawnErrorCode: error.code || "SPAWN_ERROR" }
      ));
      return;
    }
    child.stdout.on("data", capture(stdout, "stdout"));
    child.stderr.on("data", capture(stderr, "stderr"));
    child.once("spawn", () => {
      try { report({ phase: "started", processCreated: true, pid: child.pid || null }); }
      catch (error) { callbackError = error; }
    });
    child.once("error", (error) => {
      spawnError = error;
      try { report({ phase: "spawn", processCreated: false, pid: child.pid || null, spawnErrorCode: error.code || "SPAWN_ERROR" }); }
      catch (reportError) { callbackError = reportError; }
    });
    let timeout;
    if (timeoutMs > 0) {
      timeout = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, timeoutMs);
    }
    child.once("close", (exitCode, signal) => {
      if (timeout) clearTimeout(timeout);
      const metadata = {
        phase: "exit",
        processCreated: Boolean(child.pid),
        pid: child.pid || null,
        exitCode,
        signal: signal || null,
        spawnErrorCode: spawnError ? spawnError.code || "SPAWN_ERROR" : null,
        timedOut
      };
      try { report(metadata); }
      catch (error) { finishError(error); return; }
      if (settled) return;
      if (callbackError) { finishError(callbackError); return; }
      if (timedOut) {
        finishError(new ToolExecutionError(`${path.basename(executable)} timed out and was stopped.`, metadata,
          Buffer.concat(stderr).toString("utf8")));
        return;
      }
      if (spawnError) {
        finishError(new ToolExecutionError(
          `${path.basename(executable)} could not be started (${spawnError.code || "process error"}).`,
          metadata,
          Buffer.concat(stderr).toString("utf8")
        ));
        return;
      }
      if (exitCode !== 0) {
        finishError(new ToolExecutionError(
          signal
            ? `${path.basename(executable)} terminated by signal ${signal}.`
            : `${path.basename(executable)} failed with exit code ${exitCode}.`,
          metadata,
          Buffer.concat(stderr).toString("utf8")
        ));
        return;
      }
      const output = Buffer.concat([...stdout, ...stderr]).toString("utf8").trim();
      if (args.includes("--version")) {
        const toolName = path.basename(executable, path.extname(executable));
        const match = output.match(new RegExp(`^\\s*${toolName}\\s+version:\\s*([0-9][A-Za-z0-9.+-]*)\\s*$`, "im"));
        if (!match) {
          finishError(new Error(`${toolName} version output could not be safely identified.`));
          return;
        }
        resolve(`${toolName} version: ${match[1]}`);
        return;
      }
      resolve(output);
    });
  });
}

function appendExecutionRecord(logPath, record) {
  const descriptor = fs.openSync(logPath, "a", 0o600);
  try {
    fs.writeSync(descriptor, `${JSON.stringify(record)}\n`, null, "utf8");
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function acquireExecutionLock(lockPath, runId, now = new Date()) {
  const lockRecord = { runId, pid: process.pid, acquiredAtUtc: now.toISOString() };
  let descriptor;
  try {
    descriptor = fs.openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`Another or uncertain backup execution holds '${path.resolve(lockPath)}'. Do not remove the lock automatically. Verify no backup process is active and review the execution log and partial archive before manually clearing this lock.`);
  }
  try {
    fs.writeSync(descriptor, `${JSON.stringify(lockRecord)}\n`, null, "utf8");
    fs.fsyncSync(descriptor);
    return lockRecord;
  } catch (error) {
    throw new Error(`Backup lock creation at '${path.resolve(lockPath)}' was incomplete; the lock was preserved. Confirm no backup process is active and review it before manual recovery. (${error.code || "write error"})`);
  } finally {
    fs.closeSync(descriptor);
  }
}

function releaseExecutionLock(lockPath, runId) {
  let current;
  try { current = JSON.parse(fs.readFileSync(lockPath, "utf8")); }
  catch (error) {
    throw new Error(`Backup lock '${path.resolve(lockPath)}' could not be verified for release; it was preserved. Review it manually. (${error.code || "invalid lock"})`);
  }
  if (!current || current.runId !== runId || current.pid !== process.pid) {
    throw new Error(`Backup lock '${path.resolve(lockPath)}' is not owned by this run; it was preserved.`);
  }
  fs.unlinkSync(lockPath);
}

function verifyHeldRestoreLock(lockPath, heldLockId) {
  let current;
  try { current = JSON.parse(fs.readFileSync(lockPath, "utf8")); }
  catch { throw new Error("The restore operation lock could not be verified for the pre-restore backup."); }
  if (!current || current.operation !== "restore" || typeof heldLockId !== "string" || current.runId !== heldLockId) {
    throw new Error("The shared operation lock is not held by this restore; the pre-restore backup was not started.");
  }
  return current;
}

function sanitizeDiagnostic(message, uris = []) {
  let safe = redactToolText(message);
  for (const uri of uris) {
    if (!uri) continue;
    safe = safe.split(String(uri)).join("[REDACTED_MONGODB_URI]");
    const password = /^mongodb(?:\+srv)?:\/\/[^:@/]+:([^@/]+)@/i.exec(String(uri))?.[1];
    if (password?.length >= 8) {
      safe = safe.split(password).join("[REDACTED]");
      try {
        const decoded = decodeURIComponent(password);
        if (decoded !== password) safe = safe.split(decoded).join("[REDACTED]");
      } catch { /* The URI's encoded password was already redacted. */ }
    }
  }
  safe = safe.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@?#]+@/gi, "$1[REDACTED]@");
  safe = safe.replace(/\b[A-Za-z0-9._~%+-]+:[A-Za-z0-9._~%+-]+@/g, "[REDACTED]@");
  safe = safe.replace(
    /(["']?(?:username|user|userid|login|password|passwd|pwd|token|secret|credential|credentials|api[-_]?key|access[-_]?key|client[-_]?secret|authorization|auth[a-z0-9_-]*)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/gi,
    "$1[REDACTED]"
  );
  safe = safe.replace(
    /(--?(?:username|user|userid|login|password|passwd|pwd|token|secret|credential|credentials|api[-_]?key|access[-_]?key|client[-_]?secret|authorization|auth[a-z0-9_-]*)\s+)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    "$1[REDACTED]"
  );
  safe = safe.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1 [REDACTED]");
  return safe.slice(0, 2000);
}

function sanitizeFailureDiagnostic(stderrText, uris = []) {
  return sanitizeDiagnostic(stderrText, uris).slice(0, MAX_FAILURE_DIAGNOSTIC_CHARS);
}

function getFailureDiagnostic(error, uris = []) {
  if (error instanceof ToolExecutionError) {
    return sanitizeFailureDiagnostic(error.stderrText, uris);
  }
  if (error && typeof error.failureDiagnostic === "string") {
    return sanitizeFailureDiagnostic(error.failureDiagnostic, uris);
  }
  return "";
}

function queryValidationService(serviceName = VALIDATION_SERVICE_NAME, spawn = spawnSync) {
  const result = spawn("sc.exe", ["query", serviceName], {
    encoding: "utf8", windowsHide: true, timeout: 5000
  });
  if (result.error || result.status !== 0) {
    throw new Error("MongoDB validation Windows service status could not be confirmed.");
  }
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  if (!/STATE\s*:\s*4\s+RUNNING\b/i.test(output)) {
    throw new Error("MongoDB validation Windows service is not running.");
  }
}

async function pingLocalValidationMongo(uri, timeoutMs = VALIDATION_READY_TIMEOUT_MS) {
  const connection = mongoose.createConnection(uri, {
    serverSelectionTimeoutMS: timeoutMs,
    connectTimeoutMS: Math.min(timeoutMs, 5000),
    socketTimeoutMS: timeoutMs
  });
  try {
    await connection.asPromise();
    const result = await connection.db.admin().command({ ping: 1 });
    if (!result || result.ok !== 1) throw new Error("MongoDB validation readiness ping was not acknowledged.");
  } finally {
    await connection.close();
  }
}

async function checkValidationReadiness(uri, {
  queryService = queryValidationService,
  ping = pingLocalValidationMongo,
  timeoutMs = VALIDATION_READY_TIMEOUT_MS
} = {}) {
  validateLocalRestoreUri(uri);
  queryService(VALIDATION_SERVICE_NAME);
  await ping(uri, timeoutMs);
}

function makeSecureConfig(uri, environment) {
  const directory = fs.mkdtempSync(path.join(BACKUP_DIR, ".mongo-tools-"));
  const configPath = path.join(directory, "mongotools.yml");
  try {
    if (process.platform === "win32") {
      const spawnOptions = environment ? { env: environment } : {};
      const identity = runSync("whoami", [], spawnOptions);
      const acl = spawnSync("icacls", [directory, "/inheritance:r", "/grant:r", `${identity}:(OI)(CI)F`], {
        encoding: "utf8", windowsHide: true, ...spawnOptions
      });
      if (acl.error || acl.status !== 0) throw new Error("Could not restrict temporary MongoDB credential file permissions.");
    }
    fs.writeFileSync(configPath, `uri: ${JSON.stringify(uri)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return { directory, configPath };
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

async function verifyValidationDatabaseAbsent(uri, databaseName, {
  createConnection = (...args) => mongoose.createConnection(...args),
  timeoutMs = 5000
} = {}) {
  if (!isValidationDatabaseName(databaseName)) {
    throw new Error("Refusing to verify a database outside the generated validation namespace.");
  }
  validateLocalRestoreUri(uri);
  let connection;
  try {
    connection = createConnection(uri, {
      serverSelectionTimeoutMS: timeoutMs,
      connectTimeoutMS: Math.min(timeoutMs, 5000),
      socketTimeoutMS: timeoutMs
    });
    await connection.asPromise();
    if (!connection.db) throw new Error("Local validation database listing is unavailable.");
    const result = await connection.db.admin().command({
      listDatabases: 1,
      nameOnly: true,
      filter: { name: databaseName }
    });
    if (!result || result.ok !== 1 || !Array.isArray(result.databases)) {
      throw new Error("Local validation database absence could not be confirmed.");
    }
    if (result.databases.some((database) => database && database.name === databaseName)) {
      throw new Error("Generated validation database is still present.");
    }
    return true;
  } catch {
    throw new Error("Could not confirm that the generated validation database is absent through the local V2 endpoint.");
  } finally {
    if (connection) {
      try { await connection.close(); } catch { /* The read-only absence result remains authoritative. */ }
    }
  }
}

async function cleanupValidationDatabase(uri, databaseName, {
  createConnection = (...args) => mongoose.createConnection(...args)
} = {}) {
  if (!isValidationDatabaseName(databaseName)) {
    throw new Error("Refusing to clean up a database outside the generated validation namespace.");
  }
  validateLocalRestoreUri(uri);
  let connection;
  let targetMismatch = false;
  try {
    connection = createConnection(uri, {
      dbName: databaseName,
      serverSelectionTimeoutMS: 15000,
      connectTimeoutMS: 10000
    });
    await connection.asPromise();
    if (!connection.db || connection.db.databaseName !== databaseName) {
      targetMismatch = true;
    } else {
      // Always confirm absence on a separate V2 connection, even when dropDatabase
      // acknowledges success. A socket reset can otherwise obscure the server result.
      await connection.db.dropDatabase();
    }
  } catch {
    // The server may have completed the drop before the client lost its response.
    // A fresh read-only check below distinguishes that case from a failed deletion.
  } finally {
    if (connection) {
      try { await connection.close(); } catch { /* Fresh verification determines cleanup success. */ }
    }
  }
  if (targetMismatch) throw new Error("Validation database target could not be verified; refusing cleanup.");
  await verifyValidationDatabaseAbsent(uri, databaseName, { createConnection });
  return { ok: 1, confirmedAbsent: true };
}

function redactToolText(text) {
  return String(text || "").replace(/mongodb(?:\+srv)?:\/\/[^\s"']+/gi, "[REDACTED_MONGODB_URI]");
}

async function listValidBackups(directory) {
  const entries = [];
  for (const filename of fs.readdirSync(directory)) {
    if (!filename.endsWith(".archive.gz") || filename.endsWith(".inprogress")) continue;
    const archivePath = path.join(directory, filename);
    const manifestPath = `${archivePath}.json`;
    try {
      const stat = fs.statSync(archivePath);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (!validateManifest(manifest, filename, stat.size)) continue;
      await validateGzipFile(archivePath);
      entries.push({ filename, archivePath, manifestPath, valid: true });
    } catch {
      // Unrecognized or malformed backups are preserved and excluded from retention.
    }
  }
  return entries;
}

async function applyRetention(directory, keep = 7) {
  const selected = selectRetention(await listValidBackups(directory), keep);
  for (const backup of selected.remove) {
    fs.rmSync(backup.archivePath);
    fs.rmSync(backup.manifestPath);
  }
  return selected.remove.length;
}

async function performBackup(options = {}) {
  const backupDir = options.backupDir || BACKUP_DIR;
  const uri = options.uri === undefined ? process.env.MONGODB_URI : options.uri;
  const restoreUri = options.restoreUri === undefined ? process.env.MONGODB_RESTORE_URI : options.restoreUri;
  fs.mkdirSync(backupDir, { recursive: true });
  const runId = crypto.randomUUID();
  const startedAtUtc = new Date().toISOString();
  const logPath = path.join(backupDir, EXECUTION_LOG_NAME);
  const lockPath = path.join(backupDir, EXECUTION_LOCK_NAME);
  const state = {
    runId,
    startTimestampUtc: startedAtUtc,
    completionTimestampUtc: null,
    stage: "single-run lock acquisition",
    mongodumpProcessCreated: null,
    mongodumpPid: null,
    mongodumpExitCode: null,
    mongodumpSignal: null,
    mongodumpSpawnError: null,
    archivePath: null,
    archiveSizeBytes: null,
    gzipIntegrity: "not_run",
    outcome: "running",
    failureDetails: null,
    failureDiagnostic: null
  };
  const record = (event, updates = {}) => {
    Object.assign(state, updates);
    appendExecutionRecord(logPath, { ...state, event, eventTimestampUtc: new Date().toISOString() });
  };
  let lock;
  // heldLock: the Local Backup Agent already holds the shared lock for a restore and runs the
  // pre-restore backup under it. Verify ownership instead of acquiring, and never release it here.
  const heldLock = options.heldLock;
  try {
    lock = heldLock ? verifyHeldRestoreLock(lockPath, heldLock) : acquireExecutionLock(lockPath, runId);
  } catch (error) {
    const diagnostic = sanitizeDiagnostic(error.message, [uri, restoreUri]);
    try {
      record("lock_rejected", {
        completionTimestampUtc: new Date().toISOString(),
        outcome: "rejected",
        failureDetails: diagnostic
      });
    } catch { /* Lock rejection remains safe even if diagnostic storage is unavailable. */ }
    throw new Error(diagnostic);
  }

  let terminalRecordWritten = false;
  let result;
  let failure;
  try {
    record("started");
    result = await performBackupUnlocked({ ...options, backupDir, uri, restoreUri, runId, execution: { record } });
    record("completed", {
      stage: "completed",
      completionTimestampUtc: new Date().toISOString(),
      outcome: "succeeded"
    });
    terminalRecordWritten = true;
  } catch (error) {
    const diagnostic = sanitizeDiagnostic(error && error.message ? error.message : "Unknown backup failure.", [uri, restoreUri]);
    const failureDiagnostic = getFailureDiagnostic(error, [uri, restoreUri]);
    try {
      record("failed", {
        completionTimestampUtc: new Date().toISOString(),
        outcome: "failed",
        failureDetails: diagnostic,
        failureDiagnostic: failureDiagnostic || null
      });
      terminalRecordWritten = true;
    } catch (logError) {
      failure = new Error(`${diagnostic} Execution failure could not be durably logged; lock '${path.resolve(lockPath)}' was preserved. Review the log and archive before manual recovery.`);
    }
    if (!failure) failure = new Error(diagnostic);
  }

  if (terminalRecordWritten && !heldLock) {
    try {
      releaseExecutionLock(lockPath, runId);
    } catch (error) {
      const diagnostic = sanitizeDiagnostic(error.message, [uri, restoreUri]);
      try {
        record("lock_release_failed", {
          stage: "lock release",
          outcome: failure ? "failed_lock_preserved" : "succeeded_lock_preserved",
          failureDetails: failure ? `${state.failureDetails} ${diagnostic}` : diagnostic
        });
      } catch { /* Preserve the lock if its release cannot be safely recorded. */ }
      if (!failure) failure = new Error(diagnostic);
      else failure = new Error(`${failure.message} ${diagnostic}`);
    }
  }
  if (failure) throw failure;
  return result;
}

async function performBackupUnlocked({ backupDir = BACKUP_DIR, uri = process.env.MONGODB_URI, restoreUri = process.env.MONGODB_RESTORE_URI, now = new Date(), runTool = run, makeConfig = makeSecureConfig, removeConfig = (directory) => fs.rmSync(directory, { recursive: true, force: true }), cleanupDatabase = cleanupValidationDatabase, retention = applyRetention, ensureValidationReady = checkValidationReadiness, logger = console.log, execution } = {}) {
  let stage = "backup setup";
  let names;
  let archiveFinalPath;
  let archiveTempPath;
  let manifestPath;
  let manifestTempPath;
  let config;
  let isolatedUri;
  const setStage = (nextStage) => {
    stage = nextStage;
    if (execution) execution.record("stage", { stage });
  };
  try {
    setStage("backup setup");
    fs.mkdirSync(backupDir, { recursive: true });
    if (!uri) throw new Error("MONGODB_URI is required in the local environment or ignored .env file.");
    // Only abandoned credential directories are eligible for age-based cleanup.
    // Partial archives and manifest diagnostics are retained for manual review.
    cleanupStaleCredentialDirs(backupDir);
    setStage("backup path preparation");
    names = createBackupNames(now);
    archiveFinalPath = path.join(backupDir, names.filename);
    archiveTempPath = path.join(backupDir, names.temporaryFilename);
    manifestPath = `${archiveFinalPath}.json`;
    manifestTempPath = `${manifestPath}.tmp`;
    if (execution) execution.record("archive_selected", { archivePath: path.resolve(archiveTempPath) });
    if ([archiveFinalPath, archiveTempPath, manifestPath, manifestTempPath].some((candidate) => fs.existsSync(candidate))) {
      throw new Error("Backup filename collision; refusing to overwrite existing files.");
    }

    setStage("local validation service readiness");
    isolatedUri = resolveRestoreUri({ MONGODB_URI: uri, MONGODB_RESTORE_URI: restoreUri });
    await ensureValidationReady(isolatedUri);

    setStage("source credential configuration");
    config = makeConfig(uri);
    setStage("mongodump version check");
    const version = await runTool("mongodump", ["--version"]);
    setStage("source database dump");
    await runTool("mongodump", ["--config", config.configPath, `--db=${DATABASE_NAME}`, `--archive=${archiveTempPath}`, "--gzip"], {
      onProcess: (metadata) => {
        if (!execution) return;
        const update = {};
        if (metadata.phase === "started") {
          update.mongodumpProcessCreated = true;
          update.mongodumpPid = metadata.pid;
        } else if (metadata.phase === "spawn") {
          update.mongodumpProcessCreated = false;
          update.mongodumpSpawnError = metadata.spawnErrorCode || "SPAWN_ERROR";
        } else if (metadata.phase === "exit") {
          update.mongodumpProcessCreated = Boolean(metadata.processCreated);
          update.mongodumpPid = metadata.pid;
          update.mongodumpExitCode = metadata.exitCode;
          update.mongodumpSignal = metadata.signal;
          update.mongodumpSpawnError = metadata.spawnErrorCode;
        }
        execution.record(`mongodump_${metadata.phase}`, update);
      }
    });
    setStage("source credential cleanup");
    removeConfig(config.directory);
    config = null;
    setStage("archive size verification");
    const stat = fs.statSync(archiveTempPath);
    if (!stat.isFile() || stat.size <= 0) throw new Error("Backup archive is empty or unavailable.");
    if (execution) execution.record("archive_size", { archiveSizeBytes: stat.size });

    // Gzip validation checks transport integrity; the isolated full restore below checks archive readability.
    setStage("gzip integrity validation");
    await validateGzipFile(archiveTempPath);
    if (execution) execution.record("gzip_integrity", { gzipIntegrity: "passed" });
    setStage("archive finalization");
    fs.renameSync(archiveTempPath, archiveFinalPath);
    const finalStat = fs.statSync(archiveFinalPath);
    if (execution) execution.record("archive_finalized", { archivePath: path.resolve(archiveFinalPath), archiveSizeBytes: finalStat.size });
    const manifest = (status, validationStatus, validationCleanupStatus, mongoRestoreToolsVersion, validationDatabaseName) => createManifest({
      filename: names.filename,
      timestamp: names.timestamp,
      fileSize: finalStat.size,
      toolsVersion: version,
      status,
      validationStatus,
      validationMethod: "gzip_decompression_crc_and_isolated_full_restore",
      validationCleanupStatus,
      mongoRestoreToolsVersion,
      validationDatabaseName
    });
    const writeManifest = (contents, exclusive = false) => {
      fs.writeFileSync(manifestTempPath, `${JSON.stringify(contents, null, 2)}\n`, {
        flag: exclusive ? "wx" : "w",
        mode: 0o600
      });
      try {
        fs.renameSync(manifestTempPath, manifestPath);
      } catch (error) {
        // Keep an incomplete manifest for manual diagnosis; later runs must not remove it automatically.
        throw error;
      }
    };

    // Persist an explicit non-eligible state before running the validator. If this process stops,
    // retention will continue to ignore this archive until a full restore and cleanup succeed.
    const validationDatabaseName = createValidationDatabaseName({ now: now.getTime() });
    setStage("unverified manifest creation");
    writeManifest(manifest("unverified", "pending", "pending", "", validationDatabaseName), true);

    let validatorConfig;
    let validationError;
    let restoreToolsVersion = "";
    let restoreAttempted = false;
    try {
      setStage("local validation destination check");
      validateLocalRestoreUri(isolatedUri);
      validatorConfig = makeConfig(isolatedUri);
      setStage("mongorestore version check");
      restoreToolsVersion = await runTool("mongorestore", ["--version"]);
      restoreAttempted = true;
      setStage("local archive restore validation");
      await runTool("mongorestore", [
        "--config", validatorConfig.configPath,
        ...buildValidationRestoreArgs(archiveFinalPath, validationDatabaseName)
      ]);
    } catch (error) {
      validationError = error;
    }
    if (validatorConfig) {
      try { removeConfig(validatorConfig.directory); }
      catch {
        if (!validationError) validationError = new Error("Temporary validation credentials could not be securely removed.");
      }
    }
    let cleanupError;
    let validationCleanupStatus = "pending";
    if (restoreAttempted) {
      stage = "local validation database cleanup";
      try {
        await cleanupDatabase(isolatedUri, validationDatabaseName);
        validationCleanupStatus = "passed";
      } catch (error) {
        cleanupError = error;
        validationCleanupStatus = "failed";
      }
    }

    if (validationError || cleanupError) {
      setStage(cleanupError ? "local validation database cleanup" : (restoreToolsVersion ? "local archive restore validation" : "local validation tool availability"));
      const validationStatus = validationError ? (restoreToolsVersion ? "failed" : "unavailable") : "passed";
      writeManifest(manifest("unverified", cleanupError ? "cleanup_failed" : validationStatus,
        validationCleanupStatus, restoreToolsVersion, validationDatabaseName));
      const reason = cleanupError ? "validation database cleanup failed" : "MongoDB archive validation failed or is unavailable";
      const cleanupDetail = cleanupError
        ? ` Temporary validation database '${validationDatabaseName}' was not cleaned; remove it manually from the disposable cluster.`
        : "";
      const failureDiagnostic = getFailureDiagnostic(validationError || cleanupError, [uri, isolatedUri, restoreUri]);
      const wrappedError = new Error(`MongoDB archive validation did not complete safely (${reason}). Archive saved as UNVERIFIED; retention was skipped.${cleanupDetail}${failureDiagnostic ? ` Failure diagnostic: ${failureDiagnostic}` : ""}`);
      if (failureDiagnostic) Object.defineProperty(wrappedError, "failureDiagnostic", { value: failureDiagnostic, enumerable: false });
      throw wrappedError;
    }

    setStage("verified manifest creation");
    writeManifest(manifest("completed", "passed", "passed", restoreToolsVersion, validationDatabaseName));
    setStage("retention");
    const removed = await retention(backupDir, 7);
    logger(`Backup completed and fully validated: ${names.filename} (${finalStat.size} bytes). Retention removed ${removed} older valid backup set(s).`);
  } catch (error) {
    if (stage === "gzip integrity validation" && execution) {
      try { execution.record("gzip_integrity", { gzipIntegrity: "failed" }); } catch { /* Failure will be recorded by the execution wrapper when possible. */ }
    }
    const failureTimestamp = new Date().toISOString();
    const safeMessage = redactToolText(error && error.message ? error.message : "Unknown backup failure.");
    const describeFile = (filePath, label) => {
      if (!filePath) return `${label}: not created.`;
      const absolutePath = redactToolText(path.resolve(filePath));
      try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) return `${label}: path '${absolutePath}' exists but is not a file.`;
        return `${label}: preserved at '${absolutePath}' (${stat.size} bytes).`;
      } catch (statError) {
        if (statError && statError.code === "ENOENT") return `${label}: none exists at '${absolutePath}'.`;
        return `${label}: path '${absolutePath}' could not be inspected; it was not removed.`;
      }
    };
    const partialDetails = describeFile(archiveTempPath, "Partial .inprogress archive");
    const finalizedDetails = describeFile(archiveFinalPath, "Finalized archive");
    const diagnosticDetails = describeFile(manifestTempPath, "Temporary manifest diagnostic");
    const failureDiagnostic = getFailureDiagnostic(error, [uri, isolatedUri, restoreUri]);
    if (execution && stage !== "backup setup" && stage !== "backup path preparation" && stage !== "local validation service readiness" && stage !== "source credential configuration" && stage !== "mongodump version check") {
      const candidate = archiveFinalPath && fs.existsSync(archiveFinalPath) ? archiveFinalPath : archiveTempPath;
      try {
        const stat = candidate && fs.statSync(candidate);
        execution.record("failure_artifacts", {
          archivePath: stat && stat.isFile() ? path.resolve(candidate) : null,
          archiveSizeBytes: stat && stat.isFile() ? stat.size : null
        });
      } catch { /* Existing failure path remains authoritative if artifact metadata cannot be logged. */ }
    }
    const wrappedError = new Error(`Backup failed. Failure stage: ${stage}. Failure timestamp (UTC): ${failureTimestamp}. ${safeMessage}${failureDiagnostic ? ` Failure diagnostic: ${failureDiagnostic}.` : ""} ${partialDetails} ${finalizedDetails} ${diagnosticDetails}`);
    if (failureDiagnostic) Object.defineProperty(wrappedError, "failureDiagnostic", { value: failureDiagnostic, enumerable: false });
    throw wrappedError;
  } finally {
    if (config) removeConfig(config.directory);
  }
}

function runScopedTool(executable, args, options, environment) {
  if (!["mongodump", "mongorestore"].includes(executable)) throw new Error("Unsupported scoped MongoDB Database Tool.");
  return run(path.win32.join(SCOPED_DATABASE_TOOLS, executable + ".exe"), args, { ...options, environment });
}

async function runConfiguredBackup(args = [], {
  environment = process.env, readCredential, loadLegacyEnvironment = loadMongoUriFromEnvFile,
  makeClient = (uri, scoped) => new MongoClient(uri, {
    serverSelectionTimeoutMS: 5000,
    ...(scoped && { mongodbLogComponentSeverities: {
      default: "off", command: "off", topology: "off", serverSelection: "off", connection: "off", client: "off"
    } })
  }),
  executeBackup = performBackup
} = {}) {
  const scoped = requestedLocalScope(args, environment);
  let options;
  if (scoped) {
    const uri = await loadScopedMongoUri(SCOPED_BACKUP_USER, { environment, readCredential });
    const childEnvironment = buildScopedEnvironment(environment, { agent: true });
    options = {
      uri, restoreUri: SCOPED_RESTORE_URI,
      runTool: (executable, args, options) => runScopedTool(executable, args, options, childEnvironment),
      makeConfig: (uri) => makeSecureConfig(uri, childEnvironment),
      ensureValidationReady: (uri) => checkValidationReadiness(uri, {
        queryService: (name) => queryValidationService(name,
          (executable, args, options) => spawnSync(executable, args, { ...options, env: childEnvironment }))
      })
    };
  } else {
    loadLegacyEnvironment(environment);
    options = { uri: environment.MONGODB_URI, restoreUri: environment.MONGODB_RESTORE_URI };
    if ([SCOPED_RUNTIME_USER, SCOPED_BACKUP_USER, "fyp_backup_pin"].some((name) => isScopedMongoIdentity(options.uri, name))) {
      throw new Error("Scoped MongoDB identities require the explicit scoped backup path.");
    }
    if (!maintenanceEnabled(environment)) return executeBackup(options);
  }
  if (!options.uri) throw new Error("Backup source is not configured.");

  let client;
  try {
    client = makeClient(options.uri, scoped);
    if (client.db().databaseName !== DATABASE_NAME) throw new Error("Expected the configured fyp_db backup source.");
    await client.connect();
    const maintenance = createMaintenanceRuntime({
      name: client.db().databaseName,
      readyState: 1,
      getClient: () => client
    }, true);
    return await maintenance.runOpen(() => maintenance.runEffect("agent", () => executeBackup(options)));
  } catch (error) {
    if (!scoped) throw error;
    throw new Error("The scoped normal backup stopped. Check the maintenance gate and the Local Backup execution history.");
  } finally {
    try {
      await client?.close();
    } catch (error) {
      if (!scoped) throw error;
      throw new Error("The scoped normal backup connection could not close cleanly.");
    }
  }
}

if (require.main === module) {
  runConfiguredBackup(process.argv.slice(2)).catch((error) => {
    console.error(`Backup failed: ${redactToolText(error.message)}`);
    process.exitCode = 1;
  });
}

module.exports = {
  listValidBackups, applyRetention, redactToolText, cleanupValidationDatabase,
  verifyValidationDatabaseAbsent,
  queryValidationService, pingLocalValidationMongo, checkValidationReadiness,
  performBackup, runConfiguredBackup, run, appendExecutionRecord, acquireExecutionLock, releaseExecutionLock,
  makeSecureConfig, sanitizeDiagnostic, loadMongoUriFromEnvFile
};
