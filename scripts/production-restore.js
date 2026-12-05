"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createInterface } = require("node:readline/promises");
const { MongoClient } = require("mongoose").mongo;
const { maintenanceEnabled } = require("./maintenance-runtime");
const { createMaintenanceControl, CONTROL_DATABASE } = require("./maintenance-control");
const { performBackup } = require("./backup-database");
const { isBackupFilename } = require("./backup-lib");
const { readMaskedSecret } = require("./bootstrap-privileged-account");
const { preflightProductionArchive, verifyArchiveFile } = require("./production-restore-preflight");
const { authorizeProductionRestore, sendRecoveryOtp } = require("./production-restore-auth");
const { JOBS, prepareExecution, executeProductionRestore, verifyProductionRestore } = require("./production-restore-engine");
const { issueViewToken, verifyViewToken } = require("./production-restore-view-token");
const { publishPreview, assertPublishedHandoff } = require("./production-restore-handoff");

const BACKUPS = path.resolve(__dirname, "..", "backups");
const STAGING = "mongodb://127.0.0.1:27019/?directConnection=true";
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const ARG_COUNTS = new Map([
  ["plan", 1], ["verify", 1], ["monitor", 0],
  ["publish-plan", 1], ["publish-recovery", 0], ["execute-plan", 2], ["recover-plan", 1]
]);

function approvedAtlasUri(uri, approvedHost) {
  if (!/^[a-z0-9][a-z0-9.-]+\.mongodb\.net$/.test(approvedHost || "") || !uri?.startsWith("mongodb+srv://")) {
    throw new Error("Configure the approved Atlas SRV hostname.");
  }
  const url = new URL(uri);
  if (url.hostname !== approvedHost || url.port || url.pathname !== "/fyp_db" || url.hash ||
      !url.username || !url.password) throw new Error("The configured Atlas destination is not approved.");
  const keys = new Set();
  for (const [rawKey, value] of url.searchParams) {
    const key = rawKey.toLowerCase();
    if (keys.has(key) || !["tls", "retrywrites", "w", "appname", "authsource"].includes(key) ||
        (key === "tls" && value !== "true") || (key === "w" && value !== "majority")) {
      throw new Error("The Atlas URI contains an unsupported option.");
    }
    keys.add(key);
  }
  return uri;
}

function verifyExecutionLog(directory, archive) {
  const log = path.join(directory, "backup-execution.jsonl");
  const stat = fs.lstatSync(log);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024) {
    throw new Error("Backup execution evidence is unavailable.");
  }
  const records = fs.readFileSync(log, "utf8").split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
  const record = records.findLast((row) =>
    typeof row.archivePath === "string" && path.basename(row.archivePath) === archive.filename);
  if (record?.stage !== "completed" || record.outcome !== "succeeded" ||
      record.gzipIntegrity !== "passed" || record.archiveSizeBytes !== archive.size) {
    throw new Error("The archive has no matching successful backup execution.");
  }
}

function protectedDirectory(directory, { exists = false } = {}) {
  if (!exists) fs.mkdirSync(directory, { mode: 0o700 });
  const entry = fs.lstatSync(directory);
  if (!entry.isDirectory() || entry.isSymbolicLink() || fs.realpathSync(directory) !== directory) {
    throw new Error("Recovery storage must use a protected, direct directory.");
  }
  if (!exists && process.platform === "win32") {
    const identity = execFileSync("whoami", [], { encoding: "utf8", windowsHide: true }).trim();
    if (!identity) throw new Error("Recovery storage requires the local operator identity.");
    execFileSync("icacls", [directory, "/inheritance:r", "/grant:r", `${identity}:(OI)(CI)F`],
      { stdio: "ignore", windowsHide: true });
  }
  return directory;
}

function pinnedArchivePath(pin, operation) {
  if (!pin || pin.operationId !== operation.id || !ID.test(operation.id) || !isBackupFilename(pin.filename) ||
      !/^[a-f0-9]{64}$/.test(pin.sha256)) throw new Error("Invalid pinned recovery archive reference.");
  const parent = protectedDirectory(path.join(BACKUPS, "production-recovery"), { exists: true });
  const directory = protectedDirectory(path.join(parent, pin.operationId), { exists: true });
  return { archivePath: path.join(directory, pin.filename), backupDirectory: directory };
}

async function pinBackup(operation, uri) {
  if (!ID.test(operation.id)) throw new Error("Invalid maintenance operation identifier.");
  const root = path.join(BACKUPS, "production-recovery");
  protectedDirectory(root, { exists: fs.existsSync(root) });
  const directory = protectedDirectory(path.join(root, operation.id));
  await performBackup({ backupDir: directory, uri, restoreUri: STAGING, retention: () => 0, logger: () => {} });
  const archives = fs.readdirSync(directory).filter(isBackupFilename);
  if (archives.length !== 1) throw new Error("The pinned recovery archive could not be identified.");
  const result = await verifyArchiveFile({ archivePath: path.join(directory, archives[0]), backupDirectory: directory });
  verifyExecutionLog(directory, result);
  return { operationId: operation.id, ...result };
}

async function main([action, ...args], environment) {
  if (environment.FYP_PRODUCTION_RESTORE_ENABLED !== "true" || !maintenanceEnabled(environment)) {
    throw new Error("Production Restore and Shared Maintenance Mode must be explicitly enabled.");
  }
  if (args.length !== ARG_COUNTS.get(action) || args.some((argument) => !argument)) throw new Error("Invalid recovery command.");
  const publish = action === "publish-plan" || action === "publish-recovery";
  const reviewedHandoff = action === "execute-plan" || action === "recover-plan";
  const recovery = action === "recover-plan" || action === "publish-recovery";
  if ((publish || reviewedHandoff || action === "monitor") && environment.FYP_PRODUCTION_DASHBOARD_ENABLED !== "true") {
    throw new Error("The production dashboard integration must be explicitly enabled.");
  }
  const argument = args[0];
  const expectedDigest = reviewedHandoff ? args.at(-1) : null;
  if (reviewedHandoff && !/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error("The reviewed plan digest is invalid.");
  const host = environment.FYP_PRODUCTION_ATLAS_HOST;
  const destination = `${host}/fyp_db`;
  const deployment = environment.FYP_MAINTENANCE_DEPLOYMENT_ID;
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(deployment || "")) throw new Error("Missing recovery deployment identity.");
  const uriKey = publish ? "FYP_PRODUCTION_DASHBOARD_PUBLISH_URI" :
    action === "monitor" ? "FYP_PRODUCTION_DASHBOARD_URI" :
      ["verify", "plan"].includes(action) ? "FYP_PRODUCTION_VERIFY_URI" : "FYP_PRODUCTION_EXECUTE_URI";
  const uri = approvedAtlasUri(environment[uriKey], host);
  const sourceUri = action === "execute-plan" ?
    approvedAtlasUri(environment.FYP_PRODUCTION_BACKUP_URI, host) : uri;
  if (action === "execute-plan" && new URL(sourceUri).username !== "fyp_backup_pin") {
    throw new Error("The production pin requires the dedicated backup pin identity.");
  }
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  let staged;
  let failureApproval;
  try {
    await client.connect();
    const app = client.db("fyp_db", { readConcern: { level: "majority" } });
    const control = client.db(CONTROL_DATABASE, { readConcern: { level: "majority" }, writeConcern: { w: "majority" } });
    const gate = createMaintenanceControl({ client, authorize: ({ action: transition, authorization }) =>
      transition === "fail" && authorization === failureApproval ? failureApproval.actor : null });
    const active = await gate.status();
    const operation = { id: active.operation?.id, epoch: active.epoch };
    if (action === "monitor") {
      if (!ID.test(operation.id) || active.mode === "OPEN") throw new Error("There is no active recovery operation to monitor.");
      const key = environment.FYP_PRODUCTION_DASHBOARD_VIEW_KEY;
      const scope = { operationId: operation.id, epoch: operation.epoch, deployment, key };
      const token = issueViewToken(scope);
      const { expiresAt } = verifyViewToken({ ...scope, token });
      return { operationId: operation.id, monitorToken: token, expiresAt: new Date(expiresAt).toISOString() };
    }
    if (active.mode !== "MAINTENANCE" || !ID.test(operation.id) || active.permitCount !== 0) {
      throw new Error("Use Shared Maintenance Mode to acquire and drain the production system first.");
    }
    const jobs = control.collection(JOBS);
    if (action === "verify") {
      if (fs.existsSync(argument)) throw new Error("The verification report path already exists.");
      const job = await jobs.findOne({ _id: `${operation.id}:${operation.epoch}` });
      const pin = await verifyArchiveFile(pinnedArchivePath(job?.pin, operation));
      if (pin.sha256 !== job.pin.sha256) throw new Error("The pinned pre-restore archive changed.");
      const report = await verifyProductionRestore({ gate, operation, app, control, deployment, destination });
      fs.writeFileSync(argument, report, { flag: "wx", mode: 0o600 });
      return { readyForSignedVerification: true };
    }
    const recoveryOf = recovery ? await jobs.findOne({
      operationId: operation.id, recoveryOf: null, pin: { $exists: true }
    }) : null;
    if (recovery && !recoveryOf) throw new Error("No initial pinned backup is available for this incident.");
    if (!recoveryOf && !isBackupFilename(argument)) throw new Error("Select a Verified archive by its exact filename.");
    const selection = recoveryOf ? pinnedArchivePath(recoveryOf.pin, operation) :
      { backupDirectory: BACKUPS, archivePath: path.join(BACKUPS, argument) };
    staged = await preflightProductionArchive({ ...selection, sourceUri, stagingUri: STAGING, destinationDb: app });
    verifyExecutionLog(selection.backupDirectory, staged.archive);
    const intent = await prepareExecution({ staged, gate, operation, destination, recoveryOf });
    if (action === "plan") return { ...intent, collections: staged.plan.entries, excluded: staged.plan.excludedArchiveCollections };
    if (publish) {
      const preview = await publishPreview({ gate, control, operation, staged, intent });
      return { operationId: preview.operationId, epoch: preview.epoch, planDigest: preview.planDigest };
    }
    if (!reviewedHandoff) throw new Error("Production recovery requires a reviewed dashboard handoff.");
    const assertHandoff = (session) =>
      assertPublishedHandoff({ control, operation, staged, intent, expectedDigest, session });
    await assertHandoff();
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("A local interactive Agent terminal is required.");
    console.log(JSON.stringify({ ...intent, archive: staged.archive.filename, collections: staged.plan.entries }, null, 2));
    const confirmation = `${recoveryOf ? "RECOVER" : "RESTORE"} PRODUCTION fyp_db ${operation.id}`;
    const line = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (await line.question(`Type ${confirmation} to approve this operation: `) !== confirmation) {
        throw new Error("The production recovery confirmation did not match.");
      }
    } finally {
      line.close();
    }
    return await executeProductionRestore({
      gate, operation, app, control, staged, intent, recoveryOf, assertHandoff,
      authenticate: (approvedIntent) => authorizeProductionRestore({
        app, control, intent: approvedIntent,
        publicKey: fs.readFileSync(environment.FYP_PRODUCTION_AGENT_PUBLIC_KEY),
        privateKey: fs.readFileSync(environment.FYP_PRODUCTION_AGENT_PRIVATE_KEY),
        allowedEmail: environment.FYP_PRIVILEGED_STAFF_EMAIL, otpHmacKey: environment.FYP_PRODUCTION_OTP_HMAC_KEY,
        promptSecret: async (prompt) => {
          try { return await readMaskedSecret(prompt); } finally { process.stdin.pause(); }
        },
        sendOtp: (email, otp) => sendRecoveryOtp(environment, email, otp)
      }),
      pinBackup: () => pinBackup(operation, sourceUri),
      revalidatePin: async (pin) => {
        const selection = pinnedArchivePath(pin, operation);
        const candidate = await preflightProductionArchive({ ...selection, sourceUri, stagingUri: STAGING, destinationDb: app });
        try {
          verifyExecutionLog(selection.backupDirectory, candidate.archive);
          if (!recoveryOf) {
            for (const { name } of intent.targets) {
              const saved = candidate.plan.entries.find((entry) => entry.name === name);
              const live = candidate.destinationInventory[name];
              if (saved?.action !== "replace" || saved.digest !== live?.digest || saved.count !== live?.count) {
                throw new Error("The pinned backup cannot reproduce the drained destination baseline.");
              }
            }
          }
          return candidate.archive;
        } finally {
          await candidate.close();
        }
      },
      markFailure: (stage, approval) => {
        failureApproval = approval;
        return gate.markFailed(operation, { stage, authorization: approval });
      }
    });
  } finally {
    try { await staged?.close(); } finally { await client.close(); }
  }
}

if (require.main === module) {
  main(process.argv.slice(2), process.env).then((result) => console.log(JSON.stringify(result, null, 2))).catch((error) => {
    // Driver and tool diagnostics can contain credentials, documents or connection options.
    const safe = /^Production recovery stopped at [A-Za-z&:-]+\./.exec(error.message)?.[0];
    console.error(safe || "Production recovery command refused or failed. Inspect the local job and maintenance state.");
    process.exitCode = 1;
  });
}

module.exports = { approvedAtlasUri, main, verifyExecutionLog };
