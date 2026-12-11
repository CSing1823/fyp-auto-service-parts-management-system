"use strict";

// Simple, proportionate Atlas restore path for the FYP.
//   npm run restore-atlas -- <archive-filename> --drill   -> restore into fyp_db_restore_drill and verify
//   npm run restore-atlas -- <archive-filename>           -> pre-restore backup, typed confirmation, restore fyp_db
// The Phase 6.3.6 production-restore pipeline is intentionally not used here.

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const readline = require("node:readline");
const { MongoClient, BSON } = require("mongoose").mongo;
const { DATABASE_NAME, isBackupFilename, validateManifest, validateGzipFile } = require("./backup-lib");
const {
  performBackup, run, listValidBackups, appendExecutionRecord, acquireExecutionLock, releaseExecutionLock,
  makeSecureConfig, sanitizeDiagnostic, loadMongoUriFromEnvFile
} = require("./backup-database");
const { maintenanceEnabled } = require("./maintenance-runtime");

const ROOT = path.resolve(__dirname, "..");
const BACKUP_DIR = path.join(ROOT, "backups");
const TOOLS_DIR = "D:\\Tools\\MongoDB\\DatabaseTools";
const DRILL_DATABASE = "fyp_db_restore_drill";
const HISTORY_LOG_NAME = "atlas-restore-history.jsonl";
const LOCK_NAME = "atlas-restore.lock";
const EXECUTION_LOG_NAME = "backup-execution.jsonl";
// PRODUCTION restores skip these transient auth/session collections, so a restore does not
// log out every user (including the privileged session running it). Business data and the
// account collections (staffUsers, privilegedStaffAccounts) are still restored.
// Drill restores keep everything because they write to a separate database.
const PRODUCTION_SKIPPED_COLLECTIONS = Object.freeze([
  "staffSessions",
  "privilegedAccessSessions",
  "privilegedAccessOperationTickets",
  "passwordResetOtps",
  "privilegedAccessChallenges",
  "privilegedPasswordResetChallenges",
  "localBackupPairingTickets"
]);
const ARCHIVE_MAGIC = 0x8199e26d;
const MAX_ARCHIVE_EXPANDED_BYTES = 512 * 1024 * 1024;

const PROGRESS_PREFIX = "@@restore-atlas ";
const HELD_LOCK_ENV = "FYP_RESTORE_HELD_LOCK_ID";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function usage() {
  return "Usage: npm run restore-atlas -- <fyp_db_backup_YYYY-MM-DD_HHMMSS.archive.gz> [--drill] [--confirm \"<phrase>\"]";
}

function confirmationPhrase(filename, drill) {
  return `RESTORE ${drill ? DRILL_DATABASE : DATABASE_NAME} ${filename}`;
}

function parseArgs(argv) {
  const options = { drill: false, filename: null, confirm: undefined, progressJson: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--drill") options.drill = true;
    else if (arg === "--progress-json") options.progressJson = true;
    else if (arg === "--confirm") {
      if (index + 1 >= argv.length) throw new Error(`Missing value for --confirm. ${usage()}`);
      options.confirm = argv[++index];
    }
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}. ${usage()}`);
    else if (options.filename) throw new Error(`Only one archive filename may be given. ${usage()}`);
    else options.filename = arg;
  }
  if (!options.help) {
    if (!options.filename) throw new Error(usage());
    if (options.filename !== path.basename(options.filename) || /[\\/]/.test(options.filename) || !isBackupFilename(options.filename)) {
      throw new Error("Give only a backup filename from D:\\FYP\\backups (no path), e.g. fyp_db_backup_2026-12-07_012045.archive.gz.");
    }
  }
  return options;
}

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function hasSuccessfulExecution(logPath, archivePath, fileSize) {
  if (!fs.existsSync(logPath)) return false;
  return fs.readFileSync(logPath, "utf8").split(/\r?\n/).some((line) => {
    if (!line.trim()) return false;
    try {
      const entry = JSON.parse(line);
      return entry.event === "completed" && entry.outcome === "succeeded" &&
        typeof entry.archivePath === "string" && samePath(entry.archivePath, archivePath) &&
        entry.archiveSizeBytes === fileSize;
    } catch {
      return false;
    }
  });
}

// "Verified" = valid completed manifest + intact gzip + a matching successful run in backup-execution.jsonl.
async function verifyVerifiedArchive(backupDir, filename) {
  if (!isBackupFilename(filename) || filename !== path.basename(filename)) throw new Error("Archive filename is not a recognised backup filename.");
  const archivePath = path.join(backupDir, filename);
  if (!fs.existsSync(archivePath) || !fs.statSync(archivePath).isFile()) throw new Error(`Archive '${filename}' does not exist in the backups folder.`);
  const fileSize = fs.statSync(archivePath).size;
  if (fileSize <= 0) throw new Error("Archive is empty.");
  const manifestPath = `${archivePath}.json`;
  if (!fs.existsSync(manifestPath)) throw new Error("Archive has no manifest; refusing a non-Verified backup.");
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); }
  catch { throw new Error("Archive manifest is not valid JSON; refusing a non-Verified backup."); }
  if (!validateManifest(manifest, filename, fileSize)) throw new Error("Archive manifest is not a completed, validated backup for this file; refusing a non-Verified backup.");
  try { await validateGzipFile(archivePath); }
  catch { throw new Error("Archive failed gzip integrity validation; refusing restore."); }
  if (!hasSuccessfulExecution(path.join(backupDir, EXECUTION_LOG_NAME), archivePath, fileSize)) {
    throw new Error("No matching successful backup run in backup-execution.jsonl; refusing a non-Verified backup.");
  }
  return { archivePath, fileSize, manifest };
}

// Reads the mongodump archive (gzip) to get the expected collections and document counts.
// Manifests do not record counts, so the Verified archive itself is the source of truth.
function readArchiveInventory(archivePath) {
  const buffer = zlib.gunzipSync(fs.readFileSync(archivePath), { maxOutputLength: MAX_ARCHIVE_EXPANDED_BYTES });
  if (buffer.length < 8 || buffer.readUInt32LE(0) !== ARCHIVE_MAGIC) throw new Error("Archive is not a mongodump archive.");
  let offset = 4;
  const nextDocument = () => {
    if (offset + 4 > buffer.length) throw new Error("Archive ended unexpectedly.");
    const length = buffer.readInt32LE(offset);
    if (length === -1) { offset += 4; return null; }
    if (length < 5 || offset + length > buffer.length) throw new Error("Archive contains a malformed BSON document.");
    const document = buffer.subarray(offset, offset + length);
    offset += length;
    return document;
  };
  const header = nextDocument();
  if (!header) throw new Error("Archive header is missing.");
  const collections = new Map();
  let metadataDocument;
  while ((metadataDocument = nextDocument())) {
    const metadata = BSON.deserialize(metadataDocument);
    let parsed = {};
    try { parsed = JSON.parse(metadata.metadata || "{}"); } catch { /* indexes unknown */ }
    const ttl = (parsed.indexes || []).some((index) => index && index.expireAfterSeconds !== undefined);
    collections.set(`${metadata.db}.${metadata.collection}`, {
      db: metadata.db, name: metadata.collection, type: metadata.type || "collection", ttl, count: 0
    });
  }
  while (offset < buffer.length) {
    const blockHeader = nextDocument();
    if (!blockHeader) throw new Error("Archive contains an unexpected terminator.");
    const namespace = BSON.deserialize(blockHeader);
    const key = `${namespace.db}.${namespace.collection}`;
    let documents = 0;
    while (nextDocument()) documents += 1;
    if (!namespace.EOF) {
      const entry = collections.get(key) || { db: namespace.db, name: namespace.collection, type: "collection", ttl: false, count: 0 };
      entry.count += documents;
      collections.set(key, entry);
    }
  }
  const list = [...collections.values()].sort((a, b) => a.name.localeCompare(b.name));
  if (list.length === 0) throw new Error("Archive contains no collections.");
  const foreign = list.filter((entry) => entry.db !== DATABASE_NAME);
  if (foreign.length) throw new Error(`Archive contains namespaces outside ${DATABASE_NAME}; refusing restore.`);
  const unsupported = list.filter((entry) => entry.type !== "collection" || entry.name.startsWith("system."));
  if (unsupported.length) throw new Error(`Archive contains views or system collections (${unsupported.map((e) => e.name).join(", ")}); this simple restore path does not support them.`);
  return list.map(({ name, count, ttl }) => ({ name, count, ttl }));
}

// Splits the archive's collections into those a production restore replaces and those it skips.
function productionRestorePlan(inventory) {
  const skipped = new Set(PRODUCTION_SKIPPED_COLLECTIONS);
  return {
    replace: inventory.filter((entry) => !skipped.has(entry.name)),
    skip: inventory.filter((entry) => skipped.has(entry.name))
  };
}

function escapeNamespacePart(name) {
  // mongorestore namespace patterns treat * and \ specially.
  return name.replace(/\\/g, "\\\\").replace(/\*/g, "\\*");
}

// mongorestore ignores --nsInclude when the connection URI names a database (".../fyp_db?..."),
// so the tools get the same URI without that path. Namespaces come only from --nsInclude/--nsTo.
// For non-SRV URIs the path was also the default auth database, so it is kept as authSource.
function toolUri(uri) {
  const match = /^(mongodb(?:\+srv)?:\/\/[^/?]+)(?:\/([^?]*))?(?:\?(.*))?$/.exec(String(uri || ""));
  if (!match || !match[2]) return uri;
  const params = match[3] ? match[3].split("&").filter(Boolean) : [];
  if (!match[1].startsWith("mongodb+srv:") && !params.some((p) => /^authSource=/i.test(p))) {
    params.push(`authSource=${match[2]}`);
  }
  return `${match[1]}/${params.length ? `?${params.join("&")}` : ""}`;
}

function buildDrillRestoreArgs(configPath, archivePath) {
  return [
    "--config", configPath, "--gzip", `--archive=${archivePath}`, "--stopOnError", "--drop",
    `--nsInclude=${DATABASE_NAME}.*`, `--nsFrom=${DATABASE_NAME}.*`, `--nsTo=${DRILL_DATABASE}.*`
  ];
}

function buildProductionRestoreArgs(configPath, archivePath, collections) {
  if (!collections.length) throw new Error("No collections to restore.");
  if (collections.some((entry) => PRODUCTION_SKIPPED_COLLECTIONS.includes(entry.name))) {
    throw new Error("Transient auth/session collections must not be restored into production.");
  }
  return [
    "--config", configPath, "--gzip", `--archive=${archivePath}`, "--stopOnError", "--drop",
    ...collections.map((entry) => `--nsInclude=${DATABASE_NAME}.${escapeNamespacePart(entry.name)}`)
  ];
}

// Defence in depth: every namespace argument must point at the one allowed database.
function assertNamespaceArgs(args, targetDatabase) {
  for (const arg of args) {
    const match = /^--ns(Include|From|To|Exclude)=(.*)$/.exec(arg);
    if (!match) continue;
    const database = match[2].split(".")[0];
    // Drill reads from fyp_db (Include/From) and writes to the drill db (To); production only names fyp_db.
    const readsSource = match[1] === "From" || (match[1] === "Include" && targetDatabase === DRILL_DATABASE);
    const allowed = readsSource ? DATABASE_NAME : targetDatabase;
    if (database !== allowed) throw new Error(`Refusing mongorestore argument outside the allowed database: ${arg}`);
  }
  if (targetDatabase === DRILL_DATABASE && !args.includes(`--nsTo=${DRILL_DATABASE}.*`)) {
    throw new Error("Drill restore must map into the drill database.");
  }
  if (targetDatabase === DATABASE_NAME && args.some((arg) => arg.startsWith("--nsTo=") || arg.startsWith("--nsFrom="))) {
    throw new Error("Production restore must not remap namespaces.");
  }
}

function compareCounts(expected, actual, { exactCollectionSet }) {
  const rows = expected.map((entry) => {
    const found = actual.get(entry.name);
    const actualCount = found === undefined ? null : found;
    let status;
    if (actualCount === null) status = "MISSING";
    else if (actualCount === entry.count) status = "OK";
    else if (entry.ttl && actualCount < entry.count) status = "OK (TTL expiry)";
    else status = "MISMATCH";
    return { collection: entry.name, expected: entry.count, actual: actualCount, status };
  });
  const expectedNames = new Set(expected.map((entry) => entry.name));
  const extra = [...actual.keys()].filter((name) => !expectedNames.has(name)).sort();
  const ok = rows.every((row) => row.status.startsWith("OK")) && (!exactCollectionSet || extra.length === 0);
  return { ok, rows, extra };
}

function formatComparison(targetDatabase, comparison) {
  const width = Math.max(10, ...comparison.rows.map((row) => row.collection.length));
  const lines = [
    `Count comparison for '${targetDatabase}' (expected = Verified archive):`,
    `  ${"Collection".padEnd(width)}  Expected  Actual  Status`
  ];
  for (const row of comparison.rows) {
    lines.push(`  ${row.collection.padEnd(width)}  ${String(row.expected).padStart(8)}  ${String(row.actual ?? "-").padStart(6)}  ${row.status}`);
  }
  if (comparison.extra.length) lines.push(`  Collections not in the archive: ${comparison.extra.join(", ")}`);
  if (comparison.skipped?.length) lines.push(`  Skipped (not restored, left unchanged): ${comparison.skipped.join(", ")}`);
  lines.push(`  Result: ${comparison.ok ? "PASSED" : "FAILED"}`);
  return lines.join("\n");
}

function summariseRestoreOutput(output) {
  const restored = /(\d+)\s+document\(s\) restored successfully/i.exec(output || "");
  const failed = /(\d+)\s+document\(s\) failed to restore/i.exec(output || "");
  return { restored: restored ? Number(restored[1]) : null, failed: failed ? Number(failed[1]) : null };
}

async function connectAtlas(uri) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  await client.connect();
  return {
    async collectionCounts(database) {
      if (![DATABASE_NAME, DRILL_DATABASE].includes(database)) throw new Error("Refusing to inspect an unexpected database.");
      const db = client.db(database);
      const collections = await db.listCollections({}, { nameOnly: true }).toArray();
      const counts = new Map();
      for (const entry of collections) {
        if (entry.name.startsWith("system.")) continue;
        counts.set(entry.name, await db.collection(entry.name).countDocuments({}));
      }
      return counts;
    },
    async dropDrillDatabase(database) {
      if (database !== DRILL_DATABASE) throw new Error("Only the drill database may be dropped.");
      await client.db(DRILL_DATABASE).dropDatabase();
    },
    close: () => client.close()
  };
}

function promptLine(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    rl.question(question, (answer) => { answered = true; rl.close(); resolve(answer); });
    rl.on("close", () => { if (!answered) resolve(""); });
  });
}

function defaultDeps() {
  return {
    backupDir: BACKUP_DIR,
    environment: process.env,
    loadEnvironment: loadMongoUriFromEnvFile,
    runTool: (executable, args, options) => {
      const exe = path.win32.join(TOOLS_DIR, `${executable}.exe`);
      if (!fs.existsSync(exe)) throw new Error(`MongoDB Database Tools not found at ${TOOLS_DIR}.`);
      return run(exe, args, options);
    },
    makeConfig: (uri) => makeSecureConfig(uri),
    removeConfig: (directory) => fs.rmSync(directory, { recursive: true, force: true }),
    connectAtlas,
    performBackup,
    listValidBackups,
    prompt: promptLine,
    log: (message) => console.log(message),
    writeProgress: (event) => console.log(`${PROGRESS_PREFIX}${JSON.stringify(event)}`)
  };
}

async function runRestoreAtlas(argv, overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  const options = parseArgs(argv);
  if (options.help) { deps.log(usage()); return { help: true }; }

  const mode = options.drill ? "drill" : "production";
  const targetDatabase = options.drill ? DRILL_DATABASE : DATABASE_NAME;
  const runId = crypto.randomUUID();
  const historyPath = path.join(deps.backupDir, HISTORY_LOG_NAME);
  const lockPath = path.join(deps.backupDir, LOCK_NAME);
  const environment = deps.environment;
  deps.loadEnvironment(environment);
  const uri = environment.MONGODB_URI;
  const sanitize = (message) => sanitizeDiagnostic(String(message || ""), [uri, environment.MONGODB_RESTORE_URI]);
  const record = (event, details = {}) => appendExecutionRecord(historyPath, {
    runId, mode, archiveFilename: options.filename, targetDatabase, event,
    timestampUtc: new Date().toISOString(), ...details
  });
  // Machine-readable progress for the Local Backup Agent (--progress-json); never includes secrets.
  const progress = (event) => { if (options.progressJson) deps.writeProgress(event); };
  const phrase = confirmationPhrase(options.filename, options.drill);
  const heldLock = environment[HELD_LOCK_ENV];

  fs.mkdirSync(deps.backupDir, { recursive: true });
  acquireExecutionLock(lockPath, runId);
  let stage = "start";
  let atlas;
  let config;
  try {
    record("started");
    if (!uri) throw new Error("MONGODB_URI is not configured.");
    if (maintenanceEnabled(environment)) {
      throw new Error("FYP_MAINTENANCE_ENABLED is on. This simple restore path requires the Phase 6.3.6 pipeline to stay disabled.");
    }
    if (heldLock !== undefined && (typeof heldLock !== "string" || !UUID_PATTERN.test(heldLock))) {
      throw new Error("Held operation lock identifier is invalid.");
    }
    // Non-interactive confirmation (used by the Local Backup Agent after it validated the same phrase).
    if (options.confirm !== undefined) {
      stage = "operator confirmation";
      if (options.confirm !== phrase) {
        record("confirmation_rejected");
        throw new Error("Confirmation phrase did not match; nothing was restored.");
      }
      record("confirmation_accepted", { nonInteractive: true });
    }

    stage = "verified archive check";
    progress({ stage: "verifying archive" });
    const checked = await verifyVerifiedArchive(deps.backupDir, options.filename);
    const expected = readArchiveInventory(checked.archivePath);
    const plan = options.drill ? { replace: expected, skip: [] } : productionRestorePlan(expected);
    if (!plan.replace.length) throw new Error("The archive contains no collections that a production restore may replace.");
    const skippedNames = plan.skip.map((entry) => entry.name);
    record("archive_verified", { archiveSizeBytes: checked.fileSize, collections: expected.length, skippedCollections: skippedNames });
    deps.log(`Verified archive: ${options.filename} (${checked.fileSize} bytes, ${expected.length} collections, ${expected.reduce((sum, e) => sum + e.count, 0)} documents).`);
    if (!options.drill) {
      deps.log(`Production restore replaces ${plan.replace.length} collections: ${plan.replace.map((e) => e.name).join(", ")}.`);
      deps.log(`Skipped (transient auth/session data, left unchanged): ${skippedNames.join(", ") || "none"}.`);
    }

    let preRestoreBackup = null;
    if (!options.drill) {
      stage = "pre-restore backup";
      progress({ stage: "pre-restore backup" });
      deps.log("Creating a fresh, verified pre-restore backup of fyp_db...");
      const before = new Set(fs.readdirSync(deps.backupDir));
      try {
        await deps.performBackup({
          backupDir: deps.backupDir, uri, restoreUri: environment.MONGODB_RESTORE_URI,
          runTool: deps.runTool,
          retention: async () => 0, // never prune backups (including the one being restored) during a restore
          logger: deps.log,
          ...(heldLock ? { heldLock } : {})
        });
      } catch (error) {
        throw new Error(`Pre-restore backup failed; nothing was restored. ${error.message}`);
      }
      const fresh = (await deps.listValidBackups(deps.backupDir)).filter((entry) => !before.has(entry.filename));
      if (fresh.length !== 1) throw new Error("Pre-restore backup did not produce exactly one new Verified archive; nothing was restored.");
      preRestoreBackup = fresh[0].filename;
      record("pre_restore_backup_verified", { preRestoreBackup });
      progress({ preRestoreBackup });
      deps.log(`Pre-restore backup verified: ${preRestoreBackup}`);

      if (options.confirm === undefined) {
        stage = "operator confirmation";
        deps.log(`WARNING: this drops and replaces these ${plan.replace.length} collections in ${DATABASE_NAME}: ${plan.replace.map((e) => e.name).join(", ")}.`);
        deps.log(`Skipped and left unchanged (transient auth/session data): ${skippedNames.join(", ") || "none"}.`);
        deps.log("Other collections and all other databases (including fyp_recovery_control) are not touched.");
        const answer = await deps.prompt(`Type exactly "${phrase}" to continue: `);
        if (answer !== phrase) {
          record("confirmation_rejected");
          throw new Error("Confirmation phrase did not match; nothing was restored.");
        }
        record("confirmation_accepted");
      }
    }

    atlas = await deps.connectAtlas(uri);
    if (options.drill) {
      stage = "drill database reset";
      await atlas.dropDrillDatabase(DRILL_DATABASE);
    }

    stage = "mongorestore";
    progress({ stage: "restoring" });
    config = deps.makeConfig(toolUri(uri));
    const args = options.drill
      ? buildDrillRestoreArgs(config.configPath, checked.archivePath)
      : buildProductionRestoreArgs(config.configPath, checked.archivePath, plan.replace);
    assertNamespaceArgs(args, targetDatabase);
    record("restore_started");
    const output = await deps.runTool("mongorestore", args);
    deps.removeConfig(config.directory);
    config = null;
    const restoreSummary = summariseRestoreOutput(output);
    record("restore_finished", restoreSummary);
    if (restoreSummary.failed) throw new Error(`mongorestore reported ${restoreSummary.failed} failed document(s).`);
    const plannedDocuments = plan.replace.reduce((sum, entry) => sum + entry.count, 0);
    if (restoreSummary.restored !== null && restoreSummary.restored > plannedDocuments) {
      throw new Error(`mongorestore restored ${restoreSummary.restored} documents but only ${plannedDocuments} were planned; collections outside the plan may have been replaced.`);
    }

    stage = "count verification";
    progress({ stage: "verifying" });
    // Skipped collections were not restored, so they are left out of the comparison.
    const actual = await atlas.collectionCounts(targetDatabase);
    for (const name of skippedNames) actual.delete(name);
    const comparison = compareCounts(plan.replace, actual, { exactCollectionSet: options.drill });
    comparison.skipped = skippedNames;
    deps.log(formatComparison(targetDatabase, comparison));
    record(comparison.ok ? "verified" : "verification_failed", { rows: comparison.rows, extraCollections: comparison.extra, skippedCollections: skippedNames });
    progress({ verification: { ok: comparison.ok, rows: comparison.rows, extra: comparison.extra, skipped: skippedNames } });
    if (!comparison.ok) throw new Error(`Count verification failed for ${targetDatabase}.`);

    record("completed", { outcome: "succeeded", preRestoreBackup });
    deps.log(`${mode === "drill" ? "Drill" : "Production restore"} completed successfully.`);
    return { ok: true, mode, targetDatabase, comparison, restoreSummary, preRestoreBackup };
  } catch (error) {
    const message = sanitize(error.message);
    try { record("failed", { outcome: "failed", stage, failureDetails: message }); } catch { /* still report below */ }
    progress({ failedStage: stage });
    throw new Error(`Restore stopped at '${stage}': ${message}`);
  } finally {
    if (config) { try { deps.removeConfig(config.directory); } catch { /* best effort */ } }
    if (atlas) { try { await atlas.close(); } catch { /* best effort */ } }
    releaseExecutionLock(lockPath, runId);
  }
}

if (require.main === module) {
  runRestoreAtlas(process.argv.slice(2)).catch((error) => {
    console.error(sanitizeDiagnostic(error.message, [process.env.MONGODB_URI, process.env.MONGODB_RESTORE_URI]));
    process.exitCode = 1;
  });
}

module.exports = {
  DRILL_DATABASE, HISTORY_LOG_NAME, PROGRESS_PREFIX, HELD_LOCK_ENV, PRODUCTION_SKIPPED_COLLECTIONS,
  productionRestorePlan, confirmationPhrase,
  parseArgs, verifyVerifiedArchive, readArchiveInventory,
  buildDrillRestoreArgs, buildProductionRestoreArgs, assertNamespaceArgs, compareCounts, toolUri,
  summariseRestoreOutput, runRestoreAtlas
};
