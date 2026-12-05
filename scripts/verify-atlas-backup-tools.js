"use strict";

const fs = require("node:fs");
const { execFile, spawnSync } = require("node:child_process");
const { promisify } = require("node:util");
const { createHash, randomUUID } = require("node:crypto");
const { Resolver } = require("node:dns").promises;
const { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } = require("node:path");
const { BSON, MongoClient } = require("mongoose").mongo;
const { approvedPlan } = require("./provision-atlas-recovery-roles");
const { failure, requestCredential, dnsMembers, matchesTopology } = require("./verify-atlas-recovery-permissions");
const {
  checkValidationReadiness, verifyValidationDatabaseAbsent, cleanupValidationDatabase
} = require("./backup-database");
const { createValidationDatabaseName, buildValidationRestoreArgs, validateGzipFile } = require("./backup-lib");

const PROJECT_ID = "69e0cf68e7e3fa7b55322bab";
const CLUSTER = "fyp-cluster";
const CONFIRMATION = "VERIFY BACKUP TOOLS " + PROJECT_ID + "/" + CLUSTER;
const SOURCE = "fyp_db";
const WORKSPACE = resolve(__dirname, "..");
const RECOVERY_ROOT = join(WORKSPACE, ".fyp-recovery");
const LEGACY_ROOT = join(dirname(WORKSPACE), basename(WORKSPACE) + ".fyp-recovery");
const V2 = "mongodb://127.0.0.1:27019/?directConnection=true";
const TOOLS = "D:\\Tools\\MongoDB\\DatabaseTools";
const VERSION = "100.20.1";
const IDENTITIES = ["fyp_backup_normal", "fyp_backup_pin"];
const DUMP = win32.join(TOOLS, "mongodump.exe");
const RESTORE = win32.join(TOOLS, "mongorestore.exe");
const READ_TIMEOUT_MS = 8000;
const exec = promisify(execFile);

class ToolsVerificationError extends Error {
  constructor(code, category) {
    super(category);
    this.reason = { code, category };
  }
}

function refuse(code, category) {
  throw new ToolsVerificationError(code, category);
}

function safeFailure(error) {
  return error instanceof ToolsVerificationError ? error.reason : failure(error);
}

function privateStorage(context) {
  const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const helper = join(__dirname, "atlas-recovery-user-vault.ps1");
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", helper], {
    input: JSON.stringify({ operation: "prepare-tools-storage", ...context }) + "\n",
    encoding: "utf8", windowsHide: true, timeout: 25000, maxBuffer: 16384
  });
  if (result.error) refuse("STORAGE_UNVERIFIED", "protected_storage_unavailable");
  let parsed;
  try {
    parsed = JSON.parse(result.stdout.replace(/^\uFEFF/, ""));
  } catch {
    // The helper's output is private and never forwarded.
  }
  if (parsed && Object.keys(parsed).length === 1) {
    if (result.status === 2 && parsed.status === "legacy_review_required") {
      refuse("LEGACY_TOOLS_STORAGE_REVIEW_REQUIRED", "protected_storage_unavailable");
    }
    if (result.status === 0 && parsed.status === "verified") {
      return join(RECOVERY_ROOT, "tools-compatibility", context.runId);
    }
  }
  refuse("STORAGE_UNVERIFIED", "protected_storage_unavailable");
}

function refuseLegacyDestination(directory) {
  const fromLegacy = relative(LEGACY_ROOT, directory);
  if (!isAbsolute(fromLegacy) && fromLegacy !== ".." && !fromLegacy.startsWith(".." + sep)) {
    refuse("LEGACY_TOOLS_STORAGE_DESTINATION", "protected_storage_unavailable");
  }
}

function directPath(file, directory = false) {
  const info = fs.lstatSync(file);
  const normalize = (value) => process.platform === "win32" ? value.toLowerCase() : value;
  if (info.isSymbolicLink() || normalize(fs.realpathSync(file)) !== normalize(file) ||
      !(directory ? info.isDirectory() : info.isFile())) refuse("UNSAFE_PATH", "protected_storage_unavailable");
  return info;
}

function toolFailure(error) {
  if (error?.killed || error?.signal || error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return { code: "TOOL_INTERRUPTED", category: "tool_execution_uncertain" };
  }
  const detail = String(error?.stderr || "");
  let category = "tool_exit_failed";
  if (/authentication failed|unable to authenticate|bad auth/i.test(detail)) category = "authentication_failed";
  else if (/not authorized|unauthorized|not allowed to do action/i.test(detail)) category = "authorization_denied";
  else if (/server selection error|connection refused|no such host/i.test(detail)) category = "network_error";
  return { code: Number.isInteger(error?.code) ? error.code : "TOOL_FAILED", category };
}

async function defaultTool(file, args) {
  directPath(file);
  return exec(file, args, {
    windowsHide: true, timeout: args[0] === "--version" ? 10000 : 300000,
    maxBuffer: 1024 * 1024, encoding: "utf8"
  });
}

function writeDurable(file, data, flags) {
  const descriptor = fs.openSync(file, flags, 0o600);
  try {
    const buffer = Buffer.from(data);
    if (fs.writeSync(descriptor, buffer) !== buffer.length) refuse("EVIDENCE_WRITE_FAILED", "operation_evidence_unverified");
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function scoped(client, database, majority) {
  return client.db(database, majority ? { readConcern: { level: "majority" }, readPreference: "primary" } : undefined);
}

async function gateSnapshot(client) {
  const control = scoped(client, "fyp_recovery_control", true);
  const raw = await control.collection("maintenanceGate").findOne({ _id: "production" }, { raw: true, timeoutMS: READ_TIMEOUT_MS });
  const gate = Buffer.isBuffer(raw) ? BSON.deserialize(raw) : raw;
  if (!gate || gate._id !== "production" || gate.version !== 1 || gate.mode !== "OPEN" ||
      gate.permitCount !== 0 || gate.operation !== null ||
      ![gate.epoch, gate.permitEpoch, gate.sequence].every((number) => Number.isSafeInteger(number) && number >= 0)) {
    refuse("GATE_NOT_QUIET_OPEN", "maintenance_precondition_failed");
  }
  const permit = await control.collection("maintenancePermits").findOne({ state: { $in: ["PENDING", "STARTED"] } }, {
    projection: { _id: 1 }, timeoutMS: READ_TIMEOUT_MS
  });
  if (permit) refuse("ACTIVE_PERMIT", "maintenance_precondition_failed");
  return { gate, raw: Buffer.isBuffer(raw) ? raw : BSON.serialize(raw) };
}

async function requireUnchangedGate(client, reference) {
  const current = await gateSnapshot(client);
  if (!reference.raw.equals(current.raw)) refuse("GATE_CHANGED", "maintenance_precondition_failed");
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
}

function canonicalIndex(index) {
  const { ns, key, ...options } = index;
  if (typeof index.name !== "string" || !key || typeof key !== "object") refuse("INDEX_METADATA_INVALID", "catalog_unverified");
  return JSON.stringify(sortKeys(BSON.EJSON.serialize({ ...options, keys: Object.entries(key) }, { relaxed: false })));
}

async function catalog(client, database, majority = false) {
  const db = scoped(client, database, majority);
  const definitions = await db.runCursorCommand({ listCollections: 1 }, { timeoutMS: READ_TIMEOUT_MS }).toArray();
  if (!definitions.length) refuse("CATALOG_EMPTY", "catalog_unverified");
  const entries = [];
  for (const entry of definitions) {
    if (typeof entry.name !== "string" || !entry.name || entry.name.startsWith("system.") ||
        entry.type !== "collection" || !entry.options || entry.options.capped || entry.options.timeseries) {
      refuse("UNSUPPORTED_COLLECTION", "catalog_unverified");
    }
    const collection = db.collection(entry.name);
    const indexes = await collection.listIndexes({ timeoutMS: READ_TIMEOUT_MS }).toArray();
    if (!indexes.length || !indexes.some(({ name }) => name === "_id_")) refuse("INDEX_METADATA_INVALID", "catalog_unverified");
    entries.push({
      collection: entry.name, indexes: indexes.map(canonicalIndex).sort(),
      hasTtl: indexes.some(({ expireAfterSeconds }) => Number.isFinite(expireAfterSeconds)),
      count: await collection.countDocuments({}, { timeoutMS: READ_TIMEOUT_MS })
    });
  }
  const sorted = entries.sort((left, right) => left.collection.localeCompare(right.collection));
  if (new Set(sorted.map(({ collection }) => collection)).size !== sorted.length) refuse("CATALOG_DUPLICATE", "catalog_unverified");
  return sorted;
}

function equalCatalog(source, target) {
  return JSON.stringify(source) === JSON.stringify(target);
}

function catalogDifferences(expected, observed) {
  const left = new Map(expected.map((entry) => [entry.collection, entry]));
  const right = new Map(observed.map((entry) => [entry.collection, entry]));
  return [...new Set([...left.keys(), ...right.keys()])].filter((name) => !equalCatalog(left.get(name), right.get(name)))
    .map((name) => {
      const before = left.get(name);
      const after = right.get(name);
      return {
        collection: name, expectedDocuments: before?.count ?? null, observedDocuments: after?.count ?? null,
        indexesMatch: Boolean(before && after && equalCatalog(before.indexes, after.indexes)),
        hasTtlIndex: Boolean(before?.hasTtl || after?.hasTtl)
      };
    });
}

async function fileDigest(file) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function readCredentialBuffer(readCredential, username) {
  const password = await readCredential({ projectId: PROJECT_ID, cluster: CLUSTER, username });
  if (!Buffer.isBuffer(password) || password.length !== 64 || !/^[a-f0-9]{64}$/.test(password.toString("utf8"))) {
    if (Buffer.isBuffer(password)) password.fill(0);
    refuse("VAULT_UNAVAILABLE", "credential_unavailable");
  }
  return password;
}

async function checkVersion(runTool, tool, name) {
  const { stdout, stderr } = await runTool(tool, ["--version"]);
  const pattern = new RegExp("^" + name + " version:\\s*([.0-9]+)\\s*$", "m");
  if (pattern.exec(String(stdout || "") + "\n" + String(stderr || ""))?.[1] !== VERSION) {
    refuse("TOOLS_VERSION_MISMATCH", "tools_version_unverified");
  }
}

async function runIdentity(settings, username) {
  const {
    directory, openSource, makeLocalClient, readCredential, runTool, sourceToolUri, validationUri,
    verifyValidationAbsent, cleanupValidation, observer, gateBaseline, hostname, evidence
  } = settings;
  const info = { username, status: "unverified", localCleanup: "not_required" };
  const archiveName = username + "-fyp_db.archive.gz";
  const archive = join(directory, archiveName);
  const partial = archive + ".inprogress";
  const config = join(directory, username + ".mongotools.yml");
  let stage = "source-baseline";
  let configCreated = false;
  let restored = false;
  let restoreUncertain = false;
  let local;
  let validationDatabase;
  let finalCatalog;
  try {
    const source = await openSource(username, "source");
    await requireUnchangedGate(observer, gateBaseline);
    const before = await catalog(source, SOURCE, true);
    stage = "source-config";
    const password = await readCredentialBuffer(readCredential, username);
    try {
      const uri = sourceToolUri({ username, hostname });
      // Open exclusively in the protected, fresh run directory. Never remove an
      // existing config when this run did not create it.
      const fd = fs.openSync(config, "wx", 0o600);
      configCreated = true;
      try { fs.writeFileSync(fd, "uri: " + JSON.stringify(uri) + "\npassword: " + JSON.stringify(password.toString("utf8")) + "\n"); }
      finally { fs.closeSync(fd); }
      directPath(config);
    } finally {
      password.fill(0);
    }
    stage = "source-dump";
    evidence({ event: "dump_started", username });
    try {
      await runTool(DUMP, ["--config", config, "--db=fyp_db", "--archive=" + partial, "--gzip"]);
    } catch (error) {
      const reason = toolFailure(error);
      refuse(reason.code, reason.category);
    } finally {
      if (configCreated) {
        directPath(config);
        fs.unlinkSync(config);
        configCreated = false;
      }
    }

    stage = "archive-integrity";
    const stat = directPath(partial);
    if (!stat.size) refuse("EMPTY_ARCHIVE", "archive_integrity_unverified");
    await validateGzipFile(partial);
    const archiveSha256 = await fileDigest(partial);
    // Hard-link finalization refuses collisions without an overwrite or a copy of the source data.
    fs.linkSync(partial, archive);
    fs.unlinkSync(partial);
    info.archive = { name: archiveName, bytes: stat.size, sha256: archiveSha256, gzip: "passed" };
    stage = "source-readback";
    await requireUnchangedGate(observer, gateBaseline);
    const after = await catalog(source, SOURCE, true);
    if (!equalCatalog(before, after)) {
      info.catalogDifferences = catalogDifferences(before, after);
      refuse("SOURCE_CHANGED", "catalog_unverified");
    }

    stage = "validation-namespace";
    validationDatabase = createValidationDatabaseName();
    if (!(await verifyValidationAbsent(validationUri, validationDatabase))) refuse("VALIDATION_DESTINATION_UNVERIFIED", "local_validation_unverified");
    info.validationDatabase = validationDatabase;
    evidence({ event: "validation_started", username, validationDatabase, archiveSha256 });
    stage = "local-restore";
    restored = true;
    try {
      await runTool(RESTORE, ["--uri", validationUri, ...buildValidationRestoreArgs(archive, validationDatabase)]);
    } catch (error) {
      const reason = toolFailure(error);
      restoreUncertain = reason.category === "tool_execution_uncertain";
      refuse(reason.code, reason.category);
    }
    stage = "local-catalog";
    local = makeLocalClient(validationUri);
    await local.connect();
    finalCatalog = await catalog(local, validationDatabase);
    if (!equalCatalog(after, finalCatalog)) {
      info.catalogDifferences = catalogDifferences(after, finalCatalog);
      refuse("RESTORED_CATALOG_MISMATCH", "catalog_unverified");
    }
    if (await fileDigest(archive) !== archiveSha256) refuse("ARCHIVE_CHANGED", "archive_integrity_unverified");
    stage = "final-gate-check";
    await requireUnchangedGate(observer, gateBaseline);
  } catch (error) {
    info.failure = { stage, ...safeFailure(error) };
  } finally {
    await local?.close().catch(() => {});
    if (configCreated) {
      try {
        directPath(config);
        fs.unlinkSync(config);
      } catch {
        info.failure = { stage: "source-config-cleanup", code: "TEMP_CONFIG_PRESERVED", category: "credential_file_review_required" };
      }
    }
    if (restoreUncertain) {
      info.localCleanup = "preserved_for_review";
    } else if (restored) {
      try {
        const cleanup = await cleanupValidation(validationUri, validationDatabase);
        if (!cleanup?.confirmedAbsent || !(await verifyValidationAbsent(validationUri, validationDatabase))) {
          refuse("VALIDATION_CLEANUP_UNVERIFIED", "local_validation_unverified");
        }
        info.localCleanup = "confirmed_absent";
      } catch {
        info.localCleanup = "unverified";
        info.failure ??= { stage: "local-cleanup", code: "VALIDATION_CLEANUP_UNVERIFIED", category: "local_validation_unverified" };
      }
    }
  }
  if (!info.failure && finalCatalog && info.localCleanup === "confirmed_absent") {
    info.status = "verified";
    info.catalog = finalCatalog.map(({ collection, indexes, count }) => ({ collection, indexes: indexes.length, documents: count }));
  }
  evidence({ event: info.status, ...info });
  return info;
}

function defaultMongoClient(uri, options = {}) {
  return new MongoClient(uri, {
    ...options, readPreference: "primary", serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000,
    mongodbLogComponentSeverities: {
      default: "off", command: "off", topology: "off", serverSelection: "off", connection: "off", client: "off"
    }
  });
}

async function verifyBackupTools(confirmation, {
  lookup = (name) => new Resolver({ timeout: 2500, tries: 2 }).resolveSrv(name),
  readCredential = requestCredential,
  makeSourceClient = (uri, options) => defaultMongoClient(uri, { ...options, tls: true }),
  makeLocalClient = defaultMongoClient,
  matchTopology = matchesTopology,
  prepareStorage = privateStorage,
  runTool = defaultTool,
  sourceToolUri = ({ username, hostname }) => "mongodb+srv://" + username + "@" + hostname + "/fyp_db?authSource=admin&tls=true",
  validationUri = V2,
  ensureValidationReady = checkValidationReadiness,
  verifyValidationAbsent = verifyValidationDatabaseAbsent,
  cleanupValidation = cleanupValidationDatabase
} = {}) {
  if (confirmation !== CONFIRMATION) refuse("CONFIRMATION_REQUIRED", "exact_backup_tools_confirmation_required");
  const plan = approvedPlan();
  const runId = randomUUID();
  const result = {
    mode: "tools-compatibility", status: "unverified", projectId: PROJECT_ID, cluster: CLUSTER, hostname: plan.hostname,
    runId, sourceDatabase: SOURCE, atlasWrites: false, normalBackupAdmission: "not_exercised", identities: []
  };
  const clients = new Map();
  let stage = "tools-version";
  let evidence;
  try {
    await checkVersion(runTool, DUMP, "mongodump");
    await checkVersion(runTool, RESTORE, "mongorestore");
    result.toolsVersion = VERSION;
    stage = "local-validation-readiness";
    await ensureValidationReady(validationUri);
    stage = "source-destination";
    const members = await dnsMembers(plan.hostname, lookup);
    if (!members) refuse("DNS_MEMBERS_UNVERIFIED", "destination_unverified");

    async function openSource(username, purpose) {
      if (clients.has(username)) return clients.get(username);
      const password = await readCredentialBuffer(readCredential, username);
      let client;
      try {
        client = makeSourceClient("mongodb+srv://" + plan.hostname + "/fyp_db", {
          auth: { username, password: password.toString("utf8") }, authSource: "admin"
        }, purpose);
      } finally {
        password.fill(0);
      }
      try {
        await client.connect();
        const hello = await client.db("admin").command({ hello: 1 }, { timeoutMS: READ_TIMEOUT_MS });
        if (!matchTopology(hello, members)) refuse("TOPOLOGY_MISMATCH", "destination_unverified");
      } catch (error) {
        await client.close().catch(() => {});
        throw error;
      }
      clients.set(username, client);
      return client;
    }

    const observer = await openSource("fyp_maintenance_admin", "observer");
    stage = "maintenance-precheck";
    const gateBaseline = await gateSnapshot(observer);
    const { mode, epoch, permitEpoch, permitCount, sequence } = gateBaseline.gate;
    result.gateBaseline = { mode, epoch, permitEpoch, permitCount, sequence };
    stage = "protected-storage";
    const directory = await prepareStorage({ projectId: PROJECT_ID, cluster: CLUSTER, runId });
    if (!isAbsolute(directory)) refuse("STORAGE_UNVERIFIED", "protected_storage_unavailable");
    refuseLegacyDestination(directory);
    directPath(directory, true);
    if (fs.readdirSync(directory).length) refuse("STORAGE_NOT_EMPTY", "protected_storage_unavailable");
    const pending = join(directory, "run.pending");
    writeDurable(pending, runId + "\n", "wx");
    const log = join(directory, "compatibility.jsonl");
    writeDurable(log, JSON.stringify({ event: "run_started", runId, toolsVersion: VERSION }) + "\n", "wx");
    evidence = (entry) => writeDurable(log, JSON.stringify(entry) + "\n", "a");
    for (const username of IDENTITIES) {
      stage = username + "-verification";
      const identity = await runIdentity({
        directory, openSource, makeLocalClient, readCredential, runTool, sourceToolUri, validationUri,
        verifyValidationAbsent, cleanupValidation, observer, gateBaseline, hostname: plan.hostname, evidence
      }, username);
      result.identities.push(identity);
      if (identity.status !== "verified") return result;
    }
    stage = "final-gate-check";
    await requireUnchangedGate(observer, gateBaseline);
    evidence({ event: "run_completed", runId });
    directPath(pending);
    if (fs.readFileSync(pending, "utf8") !== runId + "\n") refuse("PENDING_MARKER_CHANGED", "operation_evidence_unverified");
    fs.unlinkSync(pending);
    result.status = "verified";
  } catch (error) {
    result.failure = { stage, ...safeFailure(error) };
    try { evidence?.({ event: "run_unresolved", failure: result.failure }); } catch { /* Preserve existing evidence. */ }
  } finally {
    await Promise.allSettled([...clients.values()].map((client) => client.close()));
  }
  return result;
}

async function main(args) {
  if (args.length !== 1 || args[0] !== "--run" || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" || process.stdin.isTTY) {
    refuse("TOOLS_CONFIRMATION_REQUIRED", "supply_tools_mode_and_confirmation_with_tls_enabled");
  }
  let text = "";
  for await (const chunk of process.stdin) {
    text += chunk.toString("utf8");
    if (text.length > 256) refuse("CONFIRMATION_REQUIRED", "exact_backup_tools_confirmation_required");
  }
  return verifyBackupTools(text.replace(/\r?\n$/, ""));
}

if (require.main === module) {
  main(process.argv.slice(2)).then((result) => {
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== "verified") process.exitCode = 1;
  }).catch((error) => {
    console.error(JSON.stringify(safeFailure(error)));
    process.exitCode = 1;
  });
}

module.exports = { CONFIRMATION, verifyBackupTools };
