"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { execFile, spawn } = require("node:child_process");
const { createHash, generateKeyPairSync, sign } = require("node:crypto");
const { mkdtemp, realpath, rm, writeFile } = require("node:fs/promises");
const { promisify } = require("node:util");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { MongoClient } = require("mongodb");
const { createMaintenanceControl, createInitialGate, CONTROL_DATABASE, CONTROL_COLLECTIONS } = require("../scripts/maintenance-control");
const { createMaintenanceRuntime, maintenanceEnabled } = require("../scripts/maintenance-runtime");

async function freeLoopbackPort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function eventually(work) {
  let lastError;
  for (let i = 0; i < 35; i += 1) {
    try { return await work(); } catch (error) { lastError = error; }
    await delay(100);
  }
  throw lastError;
}

test("maintenance config is opt-in and rejects ambiguous flags", () => {
  assert.equal(maintenanceEnabled({}), false);
  assert.equal(maintenanceEnabled({ FYP_MAINTENANCE_ENABLED: "false" }), false);
  assert.equal(maintenanceEnabled({ FYP_MAINTENANCE_ENABLED: "true" }), true);
  assert.throws(() => maintenanceEnabled({ FYP_MAINTENANCE_ENABLED: "TRUE" }));
});

test("two independent clients fence writes and drain on a disposable replica set", {
  skip: !process.env.FYP_TEST_MONGOD,
  timeout: 60000
}, async (t) => {
  const port = await freeLoopbackPort();
  const tempRoot = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(tempRoot, "fyp-maintenance-"));
  const child = spawn(process.env.FYP_TEST_MONGOD, [
    "--bind_ip", "127.0.0.1", "--port", String(port), "--dbpath", directory, "--replSet", "fypIsolated",
    "--logpath", path.join(directory, "mongod.log")
  ], { windowsHide: true, stdio: "ignore" });
  const exited = once(child, "close");
  exited.catch(() => {});
  const uri = `mongodb://127.0.0.1:${port}/fyp_db?directConnection=true`;
  const first = new MongoClient(uri, { serverSelectionTimeoutMS: 350 });
  const second = new MongoClient(uri, { serverSelectionTimeoutMS: 350, monitorCommands: true });
  let resumeStale;
  try {
    await eventually(() => first.connect());
    await first.db("admin").command({
      replSetInitiate: { _id: "fypIsolated", members: [{ _id: 0, host: `127.0.0.1:${port}` }] }
    });
    await eventually(async () => assert.equal((await first.db("admin").command({ hello: 1 })).isWritablePrimary, true));
    await second.connect();

    const connectRuntime = (client) => createMaintenanceRuntime({
      name: "fyp_db", readyState: 1, getClient: () => client, db: client.db()
    }, true);
    const runtime = connectRuntime(first);
    const other = connectRuntime(second);
    const authorize = ({ authorization }) => authorization.actor;
    const control = createMaintenanceControl({ client: second, authorize });
    const customers = first.db().collection("Customers");
    await assert.rejects(runtime.collection("Customers").insertOne({ _id: "denied" }), { statusCode: 503 });
    await first.db(CONTROL_DATABASE).createCollection(CONTROL_COLLECTIONS.audit);
    await first.db(CONTROL_DATABASE).createCollection(CONTROL_COLLECTIONS.permits);
    await first.db(CONTROL_DATABASE).collection(CONTROL_COLLECTIONS.gate).insertOne(createInitialGate());
    await first.db().createCollection("Customers");
    await t.test("minimal collection inventory preserves metadata without sending optional catalog filters", async () => {
      const db = second.db(CONTROL_DATABASE, { readConcern: { level: "majority" } });
      const observed = [];
      const capture = (event) => {
        if (event.commandName === "listCollections") observed.push(event.command);
      };
      second.on("commandStarted", capture);
      try {
        const legacy = await db.listCollections({ name: { $in: [CONTROL_COLLECTIONS.gate] } }, { nameOnly: false }).toArray();
        const minimal = await db.runCursorCommand({ listCollections: 1 }).toArray();
        assert.equal(observed.length, 2);
        assert.deepEqual(observed[0].filter, { name: { $in: [CONTROL_COLLECTIONS.gate] } });
        for (const key of ["filter", "cursor", "nameOnly", "authorizedCollections", "readConcern"]) {
          assert.equal(Object.hasOwn(observed[1], key), false, key);
        }
        assert.equal(Object.hasOwn(observed[0], "readConcern"), false);
        assert.equal(observed[1].$db, CONTROL_DATABASE);
        assert.deepEqual(minimal.find(({ name }) => name === CONTROL_COLLECTIONS.gate), legacy[0]);
        assert.equal(legacy[0].type, "collection");
        assert.ok(legacy[0].options);
      } finally {
        second.off("commandStarted", capture);
      }
    });
    const admittedCustomers = await runtime.collection("Customers");
    await Promise.all([
      runtime.runOpen(() => admittedCustomers.insertOne({ _id: "first" })),
      other.runOpen(() => other.collection("Customers").insertOne({ _id: "second" }))
    ]);
    await assert.rejects(runtime.runOpen(() => runtime.writeUnit(async () => {
      await runtime.collection("Customers").insertOne({ _id: "rolled-back" });
      assert.ok(await runtime.collection("Customers").findOne({ _id: "rolled-back" }));
      throw new Error("abort multi-step write");
    })), /abort multi-step write/);
    assert.equal(await customers.findOne({ _id: "rolled-back" }), null);

    let signalStale;
    const staleReady = new Promise((resolve) => { signalStale = resolve; });
    const waitForRelease = new Promise((resolve) => { resumeStale = resolve; });
    const stale = runtime.runOpen(async () => {
      signalStale();
      await waitForRelease;
      return runtime.collection("Customers").insertOne({ _id: "stale-request" });
    });
    stale.catch(() => {});
    await staleReady;
    const permit = await runtime.start("sms");
    const operator = { authorization: { actor: "operator" } };
    const verifier = { authorization: { actor: "verifier" } };
    const operation = await control.beginDrain({ ...operator, expectedEpoch: 0 });
    await assert.rejects(control.enterMaintenance(operation, operator), { statusCode: 409 });
    await assert.rejects(other.collection("Customers").insertOne({ _id: "during-drain" }), { statusCode: 503 });
    await runtime.collection("Customers", permit).updateOne({ _id: "first" }, { $set: { settled: true } });
    await runtime.complete(permit);
    await control.enterMaintenance(operation, operator);
    const recovery = await control.markFailed(operation, { ...operator, stage: "interrupted" });
    await assert.rejects(control.withExecutionWrite(operation, (session) => customers.insertOne({ _id: "old-executor" }, { session })));
    const current = await control.recover(recovery, operator);
    const writeRevision = (await control.status()).operation.writeRevision;
    const report = JSON.stringify({
      result: "pass", deployment: "isolated-run", operationId: current.id, epoch: current.epoch, writeRevision,
      evidence: { controlState: "test status", drain: "test permits", writerFencing: "two clients", operationsReconciled: "recovered epoch" }
    });
    const reportDigest = createHash("sha256").update(report).digest("hex");
    await assert.rejects(control.release(current, { ...operator, reportDigest, writeRevision }));
    const signersFile = path.join(directory, "signers.json");
    const reportFile = path.join(directory, "verification.json");
    const keys = Object.fromEntries(["operator", "verifier"].map((actor) => [actor, generateKeyPairSync("ed25519")]));
    await writeFile(signersFile, JSON.stringify(Object.entries(keys).map(([id, { publicKey }]) => ({
      id, publicKey: publicKey.export({ type: "spki", format: "pem" }), actions: [id === "verifier" ? "verify" : "release"]
    }))));
    await writeFile(reportFile, report);
    async function runSigned(action, actor, args) {
      const issuedAt = Date.now();
      const payload = JSON.stringify({
        actor, action, deployment: "isolated-run", operationId: current.id, epoch: current.epoch,
        writeRevision, reportDigest, issuedAt, expiresAt: issuedAt + 30000
      });
      const approval = path.join(directory, `${action}.json`);
      await writeFile(approval, JSON.stringify({
        payload, signature: sign(null, Buffer.from(payload), keys[actor].privateKey).toString("base64")
      }));
      await promisify(execFile)(process.execPath, [
        path.join(__dirname, "..", "scripts", "maintenance-admin.js"), action, approval, ...args
      ], { env: {
        ...process.env, FYP_MAINTENANCE_ENABLED: "true", FYP_MAINTENANCE_ADMIN_URI: uri,
        FYP_MAINTENANCE_DEPLOYMENT_ID: "isolated-run", FYP_MAINTENANCE_SIGNERS_FILE: signersFile
      } });
    }
    await runSigned("verify", "verifier", [reportFile]);
    await assert.rejects(control.release(current, { ...verifier, reportDigest, writeRevision }), { statusCode: 403 });
    await runSigned("release", "operator", []);
    resumeStale();
    await assert.rejects(stale, { statusCode: 503 });
    assert.equal(await customers.countDocuments(), 2);
    assert.equal((await customers.findOne({ _id: "first" })).settled, true);
    await t.test("selective recovery requires a pin, a fresh grant, durable SMS holds and independent proof", async () => {
      const { scryptSync } = require("node:crypto");
      const { inspectDatabase, buildRecoveryPlan } = require("../scripts/production-restore-preflight");
      const { executeProductionRestore, prepareExecution, verifyProductionRestore } = require("../scripts/production-restore-engine");
      const { publishPreview, assertPublishedHandoff, PREVIEWS } = require("../scripts/production-restore-handoff");
      const { authorizeProductionRestore, CHALLENGES, GRANTS } = require("../scripts/production-restore-auth");
      const { reminderHeld, HOLDS, EVIDENCE } = require("../scripts/production-restore-sms");
      const app = first.db();
      const stagingDb = first.db("isolated_archive");
      const rollbackDb = first.db("isolated_pinned");
      const recoveryDb = first.db(CONTROL_DATABASE, { writeConcern: { w: "majority" } });
      const executionGate = createMaintenanceControl({ client: first, authorize });
      const vehicle = {
        _id: "service", serviceDate: "2026-01-01", reminderDate: "2026-03-18",
        nextOilServiceDueDate: "2026-04-01", vehiclePlateNumber: "ABC100"
      };
      const email = "recovery@example.test";
      const password = "isolated-only-password";
      const salt = "ab".repeat(16);
      const passwordHash = `scrypt:${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
      await app.collection("Vehicles&Services").insertOne({ ...vehicle, smsReminderStatus: "Sent", smsReminderMessageId: "accepted" });
      await app.collection("InventoryUsage").insertOne({ _id: "absent-stays" });
      await app.collection("privilegedStaffAccounts").insertOne({ _id: "operator-account", email, passwordHash, isActive: true });
      await app.collection("staffUsers").insertOne({ _id: "staff-account", passwordHash: "preserved-local-fixture" });
      await app.collection("staffSessions").insertOne({ _id: "current-session" });
      await rollbackDb.collection("Customers").insertMany(await customers.find().toArray());
      await rollbackDb.collection("Vehicles&Services").insertOne(await app.collection("Vehicles&Services").findOne());
      await rollbackDb.collection("InventoryUsage").insertOne({ _id: "absent-stays" });
      await stagingDb.collection("Vehicles&Services").insertOne({ ...vehicle, smsReminderStatus: "Pending" });
      await stagingDb.collection("Customers").insertOne({ _id: "archive-customer" });
      await stagingDb.collection("staffUsers").insertOne({ _id: "archive-staff" });
      for (const name of [HOLDS, EVIDENCE, CHALLENGES, GRANTS, "productionRestoreJobs", "productionRestoreVerifications", PREVIEWS]) {
        await recoveryDb.createCollection(name);
      }
      const next = await control.beginDrain({ ...operator, expectedEpoch: (await control.status()).epoch });
      await control.enterMaintenance(next, operator);
      const destinationInventory = await inspectDatabase(app);
      const archive = { filename: "fyp_db_backup_2026-01-01_010101.archive.gz", sha256: "b".repeat(64) };
      const plan = buildRecoveryPlan({ archive, destinationInventory, stagingInventory: await inspectDatabase(stagingDb, { mode: "archive" }) });
      const staged = {
        archive, plan, stagingDb, destinationInventory,
        planDigest: createHash("sha256").update(JSON.stringify(plan)).digest("hex"), revalidateStaging: async () => {}
      };
      const dashboardHost = "isolated.example.mongodb.net";
      const destination = `${dashboardHost}/fyp_db`;
      const intent = await prepareExecution({ staged, gate: control, operation: next, destination });
      const publication = { gate: executionGate, control: recoveryDb, operation: next, staged };
      await publishPreview({ ...publication, intent });
      const { createProductionRestoreDashboard } = require("../scripts/production-restore-dashboard");
      const { issueViewToken } = require("../scripts/production-restore-view-token");
      const dashboardKey = "s".repeat(43);
      const dashboard = createProductionRestoreDashboard({
        environment: {
          FYP_MAINTENANCE_ENABLED: "true", FYP_PRODUCTION_RESTORE_ENABLED: "true",
          FYP_PRODUCTION_DASHBOARD_ENABLED: "true", FYP_MAINTENANCE_DEPLOYMENT_ID: "isolated",
          FYP_PRODUCTION_DASHBOARD_VIEW_KEY: dashboardKey, FYP_PRODUCTION_ATLAS_HOST: dashboardHost,
          FYP_PRODUCTION_DASHBOARD_URI: `mongodb+srv://synthetic:synthetic@${dashboardHost}/fyp_db`
        },
        allowOrigin: () => true, makeClient: () => first
      });
      const monitorToken = issueViewToken({ operationId: next.id, epoch: next.epoch, deployment: "isolated", key: dashboardKey });
      async function readMonitor() {
        const response = {
          statusCode: 200, set() {}, vary() {},
          status(code) { this.statusCode = code; return this; },
          json(body) { this.body = body; return this; }
        };
        await dashboard.monitor({
          params: { operationId: next.id }, get: () => `Bearer ${monitorToken}`
        }, response);
        assert.equal(response.statusCode, 200);
        return response.body;
      }
      // Match the exact approved namespace checking behavior with a synthetic identity.
      const firstMonitor = await readMonitor();
      assert.equal(firstMonitor.handoffReady, true);
      assert.equal(firstMonitor.preview.archive.filename, archive.filename);
      const handoff = (session) => assertPublishedHandoff({
        ...publication, intent, expectedDigest: intent.planDigest, session
      });
      await handoff();
      await publishPreview({ ...publication, intent: { ...intent, planDigest: "a".repeat(64) } });
      await assert.rejects(handoff(), /changed or expired/);
      let consumed = false;
      await assert.rejects(executeProductionRestore({
        gate: executionGate, operation: next, app, control: recoveryDb, staged, intent, assertHandoff: handoff,
        authenticate: async () => ({ consume: () => { consumed = true; } }),
        pinBackup: async () => assert.fail("An obsolete handoff cannot start a backup.")
      }), /authorization/);
      assert.equal(consumed, false);
      await publishPreview({ ...publication, intent });
      const device = generateKeyPairSync("ed25519");
      let otp;
      let pinned = false;
      const authenticate = (approvedIntent) => authorizeProductionRestore({
          app, control: recoveryDb, intent: approvedIntent, allowedEmail: email, otpHmacKey: "x".repeat(48),
          publicKey: device.publicKey.export({ type: "spki", format: "pem" }), privateKey: device.privateKey,
          promptSecret: async (label) => label.includes("password") ? password : otp,
          sendOtp: async (_email, value) => { otp = value; }
      });
      await executeProductionRestore({
        gate: executionGate, operation: next, app, control: recoveryDb, staged, intent, assertHandoff: handoff,
        authenticate,
        pinBackup: async () => {
          assert.equal(await customers.countDocuments(), 2);
          pinned = true;
          return { sha256: "c".repeat(64) };
        },
        revalidatePin: async (pin) => { assert.ok(pinned); return pin; }
      });
      await assert.rejects(publishPreview({ ...publication, intent }), /already claimed/);
      assert.equal(await app.collection("staffSessions").countDocuments(), 0);
      assert.ok(await app.collection("staffUsers").findOne({ _id: "staff-account" }));
      assert.equal(await app.collection("staffUsers").findOne({ _id: "archive-staff" }), null);
      assert.ok(await app.collection("InventoryUsage").findOne({ _id: "absent-stays" }));
      assert.equal(await customers.countDocuments(), 1);
      assert.ok(await customers.findOne({ _id: "archive-customer" }));
      assert.equal((await app.collection("Vehicles&Services").findOne()).smsReminderStatus, "Unknown");
      assert.equal((await recoveryDb.collection(EVIDENCE).findOne({ source: "current" })).evidence.smsReminderMessageId, "accepted");
      const revision = (await control.status()).operation.writeRevision;
      await assert.rejects(control.recordVerification(next, { ...verifier, writeRevision: revision, reportDigest: "d".repeat(64) }), /data verification/);
      const verification = await verifyProductionRestore({ gate: control, operation: next, app, control: recoveryDb, deployment: "isolated", destination });
      const verifiedDigest = createHash("sha256").update(verification).digest("hex");
      await control.recordVerification(next, { ...verifier, writeRevision: revision, reportDigest: verifiedDigest });
      const failed = await control.markFailed(next, { ...operator, stage: "operator-requested-recovery" });
      const rollback = await control.recover(failed, operator);
      await assert.rejects(control.release(next, { ...operator, writeRevision: revision, reportDigest: verifiedDigest }));
      const prior = await recoveryDb.collection("productionRestoreJobs").findOne({ _id: `${next.id}:${next.epoch}` });
      const rollbackArchive = { filename: "synthetic-pinned.archive", sha256: prior.pin.sha256 };
      const rollbackInventory = await inspectDatabase(app);
      const rollbackPlan = buildRecoveryPlan({
        archive: rollbackArchive, destinationInventory: rollbackInventory,
        stagingInventory: await inspectDatabase(rollbackDb, { mode: "archive" })
      });
      const rollbackStage = {
        archive: rollbackArchive, plan: rollbackPlan, planDigest: "synthetic-pinned-plan", stagingDb: rollbackDb,
        destinationInventory: rollbackInventory, revalidateStaging: async () => {}
      };
      await assert.rejects(prepareExecution({ staged: rollbackStage, gate: control, operation: rollback, destination }), /requires the recovery action/);
      const recoveryIntent = await prepareExecution({
        staged: rollbackStage, gate: control, operation: rollback, destination, recoveryOf: prior
      });
      assert.equal(recoveryIntent.action, "recover-production");
      assert.equal(recoveryIntent.targets.some(({ name }) => name === "InventoryUsage"), false);
      const recoveryPublication = {
        gate: executionGate, control: recoveryDb, operation: rollback, staged: rollbackStage, intent: recoveryIntent
      };
      const recoveryHandoff = (session) =>
        assertPublishedHandoff({ ...recoveryPublication, expectedDigest: recoveryIntent.planDigest, session });
      await publishPreview(recoveryPublication);
      await recoveryHandoff();
      let checkedInClaim = false;
      let consumedRecoveryGrant = false;
      await assert.rejects(executeProductionRestore({
        ...recoveryPublication, app, recoveryOf: prior,
        assertHandoff: (session) => {
          checkedInClaim = session?.inTransaction() === true;
          return recoveryHandoff(session);
        },
        authenticate: async () => {
          await publishPreview({ ...recoveryPublication, intent: { ...recoveryIntent, planDigest: "a".repeat(64) } });
          return { consume: () => { consumedRecoveryGrant = true; } };
        },
        pinBackup: async () => assert.fail("An obsolete recovery handoff cannot start a backup.")
      }), /authorization/);
      assert.equal(checkedInClaim, true);
      assert.equal(consumedRecoveryGrant, false);
      assert.equal(await recoveryDb.collection("productionRestoreJobs").findOne({ _id: `${rollback.id}:${rollback.epoch}` }), null);
      assert.equal(await customers.countDocuments(), 1);
      await publishPreview(recoveryPublication);
      await executeProductionRestore({
        gate: executionGate, operation: rollback, app, control: recoveryDb, staged: rollbackStage,
        intent: recoveryIntent, recoveryOf: prior, authenticate, assertHandoff: recoveryHandoff,
        pinBackup: async () => assert.fail("Recovery must use the original pin."),
        revalidatePin: async (pin) => pin
      });
      assert.equal(await customers.countDocuments(), 2);
      assert.equal(await customers.findOne({ _id: "archive-customer" }), null);
      const rollbackVerification = await verifyProductionRestore({
        gate: control, operation: rollback, app, control: recoveryDb, deployment: "isolated", destination
      });
      const rollbackDigest = createHash("sha256").update(rollbackVerification).digest("hex");
      const rollbackRevision = JSON.parse(rollbackVerification).writeRevision;
      await control.recordVerification(rollback, { ...verifier, writeRevision: rollbackRevision, reportDigest: rollbackDigest });
      await control.release(rollback, { ...operator, writeRevision: rollbackRevision, reportDigest: rollbackDigest });
      const closedMonitor = await readMonitor();
      assert.equal(closedMonitor.mode, "RELEASED");
      assert.equal(closedMonitor.verification.releaseApproved, true);
      assert.deepEqual(closedMonitor.job.smsReview, { inScope: true, archivedRecords: 1 });
      assert.equal(await reminderHeld({
        maintenance: runtime, connection: { getClient: () => first }, record: { ...vehicle, _id: "new-id" }
      }), true);

      const blocked = await control.beginDrain({ ...operator, expectedEpoch: (await control.status()).epoch });
      await control.enterMaintenance(blocked, operator);
      const freshDestination = await inspectDatabase(app);
      const freshStage = {
        ...staged, destinationInventory: freshDestination,
        plan: buildRecoveryPlan({
          archive, destinationInventory: freshDestination,
          stagingInventory: await inspectDatabase(stagingDb, { mode: "archive" })
        })
      };
      const blockedIntent = await prepareExecution({
        staged: freshStage, gate: control, operation: blocked, destination
      });
      const beforeFailure = await customers.find().sort({ _id: 1 }).toArray();
      await assert.rejects(executeProductionRestore({
        gate: executionGate, operation: blocked, app, control: recoveryDb, staged: freshStage,
        intent: blockedIntent, authenticate,
        pinBackup: async () => { throw new Error("synthetic backup failure"); },
        revalidatePin: async () => assert.fail("A failed backup cannot be validated."),
        markFailure: (stage) => control.markFailed(blocked, { ...operator, stage })
      }), /pre-restore-backup/);
      assert.deepEqual(await customers.find().sort({ _id: 1 }).toArray(), beforeFailure);
      assert.equal((await control.status()).mode, "RECOVERY_REQUIRED");
      await assert.rejects(other.runOpen(() => other.collection("Customers").insertOne({ _id: "blocked" })), { statusCode: 503 });
    });
  } finally {
    resumeStale?.();
    await Promise.allSettled([first.close(), second.close()]);
    child.kill();
    await exited.catch(() => {});
    const target = await realpath(directory);
    assert.equal(path.dirname(target), tempRoot);
    assert.ok(path.basename(target).startsWith("fyp-maintenance-"));
    await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
