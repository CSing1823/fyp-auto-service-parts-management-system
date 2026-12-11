"use strict";

const assert = require("node:assert/strict");
const { execFile, spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: pause } = require("node:timers/promises");
const { promisify } = require("node:util");
const { MongoClient } = require("mongodb");
const test = require("node:test");
const { createInitialGate, createMaintenanceControl } = require("../scripts/maintenance-control");
const { runConfiguredBackup } = require("../scripts/backup-database");
const { approvedPlan } = require("../scripts/provision-atlas-recovery-roles");
const { CONFIRMATION, verifyTransactions } = require("../scripts/verify-atlas-recovery-transactions");
const { CONFIRMATION: COMMIT_CONFIRMATION, verifyCommits } = require("../scripts/verify-atlas-recovery-commit");
const { CONFIRMATION: TOOLS_CONFIRMATION, verifyBackupTools } = require("../scripts/verify-atlas-backup-tools");
const { isValidationDatabaseName } = require("../scripts/backup-lib");
const { APPLICATION_INDEXES, verifyRuntimeSchema } = require("../scripts/runtime-schema");
const { verifyReadiness } = require("../scripts/verify-atlas-recovery-readiness");
const { CHALLENGE_RETENTION_AFTER_EXPIRY_SECONDS } = require("../scripts/privileged-challenge-ttl");
const exec = promisify(execFile);

async function reservePort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitFor(work) {
  let lastError;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await work();
      return;
    } catch (error) {
      lastError = error;
      await pause(100);
    }
  }
  throw lastError;
}

const mongoActions = {
  FIND: "find", INSERT: "insert", UPDATE: "update", REMOVE: "remove",
  LIST_COLLECTIONS: "listCollections", LIST_INDEXES: "listIndexes"
};

test("abort-only verifier uses real transaction acknowledgements and scoped denials on a disposable authenticated replica set", {
  skip: !process.env.FYP_TEST_MONGOD,
  timeout: 60000
}, async (t) => {
  const tempRoot = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(tempRoot, "fyp-abort-fixture-"));
  let child;
  let exited;
  let bootstrap;
  let admin;
  try {
    const keyFile = path.join(directory, "fixture-replica-key");
    const dbPath = path.join(directory, "db");
    await fs.mkdir(dbPath);
    await fs.writeFile(keyFile, randomBytes(48).toString("base64"), { flag: "wx", mode: 0o600 });
    const port = await reservePort();
    const uri = `mongodb://127.0.0.1:${port}/fyp_db?directConnection=true`;
    child = spawn(process.env.FYP_TEST_MONGOD, [
      "--bind_ip", "127.0.0.1", "--port", String(port), "--dbpath", dbPath,
      "--replSet", "fypAbortFixture", "--keyFile", keyFile, "--logpath", path.join(directory, "mongod.log")
    ], { windowsHide: true, stdio: "ignore" });
    exited = once(child, "close");
    exited.catch(() => {});
    bootstrap = new MongoClient(uri, { serverSelectionTimeoutMS: 350 });
    await waitFor(() => bootstrap.connect());
    await bootstrap.db("admin").command({
      replSetInitiate: { _id: "fypAbortFixture", members: [{ _id: 0, host: `127.0.0.1:${port}` }] }
    });
    await waitFor(async () => assert.equal((await bootstrap.db("admin").command({ hello: 1 })).isWritablePrimary, true));
    const rootAuth = { username: "fixtureAdministrator", password: randomBytes(24).toString("hex") };
    await bootstrap.db("admin").command({ createUser: rootAuth.username, pwd: rootAuth.password, roles: ["root"] });
    admin = new MongoClient(uri, { auth: rootAuth, authSource: "admin" });
    await admin.connect();

    const plan = approvedPlan();
    const namespaces = new Set();
    for (const { roleName, actions } of plan.roleBodies) {
      const privileges = actions.flatMap(({ action, resources }) => resources.map(({ db, collection }) => {
        if (collection) namespaces.add(`${db}.${collection}`);
        return { resource: { db, collection }, actions: [mongoActions[action]] };
      }));
      await admin.db("admin").command({ createRole: roleName, privileges, roles: [] });
    }
    const fixturePasswords = new Map();
    for (const { username, roles } of plan.userAssignments) {
      const password = randomBytes(32).toString("hex");
      fixturePasswords.set(username, password);
      await admin.db("admin").command({
        createUser: username, pwd: password, roles: roles.map(({ databaseName, roleName }) => ({ db: databaseName, role: roleName }))
      });
    }
    for (const namespace of namespaces) {
      const [database, collection] = namespace.split(".");
      await admin.db(database).createCollection(collection);
    }
    const gate = createInitialGate();
    await admin.db("fyp_recovery_control").collection("maintenanceGate").insertOne(gate);

    const commands = [];
    const result = await verifyTransactions(CONFIRMATION, {
      lookup: async () => [{ name: "fixture.example.mongodb.net", port: 27017 }],
      readCredential: async ({ username }) => Buffer.from(fixturePasswords.get(username), "ascii"),
      matchTopology: (hello) => hello.isWritablePrimary === true && hello.setName === "fypAbortFixture",
      makeClient(_approvedUri, { auth, authSource }, purpose) {
        const client = new MongoClient(uri, { auth, authSource, monitorCommands: purpose === "actor" });
        client.on("commandStarted", ({ commandName }) => commands.push(commandName));
        return client;
      }
    });
    assert.equal(result.status, "verified", JSON.stringify(result));
    assert.equal(result.verifiedProbes, 18);
    assert.equal(new Set(result.probes.map(({ username }) => username)).size, 8);
    assert.equal(result.probes.filter(({ capability }) => capability === "denied").length, 11);
    assert.ok(commands.includes("abortTransaction"));
    assert.ok(!commands.includes("commitTransaction"));
    for (const namespace of namespaces) {
      const [database, collection] = namespace.split(".");
      const target = admin.db(database).collection(collection);
      if (collection === "maintenanceGate") assert.deepEqual(await target.findOne(), gate);
      else assert.equal(await target.countDocuments(), 0, namespace);
    }

    await t.test("scoped runtime verifies its schema with find privileges and cannot issue index DDL", async () => {
      const runtime = new MongoClient(uri, {
        auth: { username: "fyp_runtime", password: fixturePasswords.get("fyp_runtime") }, authSource: "admin"
      });
      try {
        const appDb = runtime.db("fyp_db");
        const controlDb = runtime.db("fyp_recovery_control");
        await assert.rejects(verifyRuntimeSchema(appDb, controlDb), { code: "FYP_RUNTIME_SCHEMA_UNAVAILABLE" });
        for (const [collection, name, field, options] of APPLICATION_INDEXES) {
          await admin.db("fyp_db").collection(collection).createIndex({ [field]: 1 }, {
            name, ...(options ?? { expireAfterSeconds: CHALLENGE_RETENTION_AFTER_EXPIRY_SECONDS })
          });
        }
        await verifyRuntimeSchema(appDb, controlDb);
        await assert.rejects(appDb.collection("staffSessions").createIndex({ forbidden: 1 }), { code: 13 });
        await admin.db("fyp_db").collection("passwordResetOtps").drop();
        await assert.rejects(verifyRuntimeSchema(appDb, controlDb), { code: "FYP_RUNTIME_SCHEMA_UNAVAILABLE" });
        await admin.db("fyp_db").createCollection("passwordResetOtps");
      } finally {
        await runtime.close();
      }
    });

    await t.test("committed Stage C verifies four majority commits and cleans up only its synthetic Customers", async () => {
      const commits = [];
      const events = [];
      let held = false;
      const journal = {
        acquire() {
          assert.equal(held, false);
          held = true;
        },
        append(record) {
          assert.equal(held, true);
          events.push(record);
        },
        release() {
          assert.equal(held, true);
          held = false;
        }
      };
      const protectedCustomer = { _id: "fixture-customer-to-preserve", customerName: "Keep me" };
      await admin.db("fyp_db").collection("Customers").insertOne(protectedCustomer);
      const result = await verifyCommits(COMMIT_CONFIRMATION, {
        lookup: async () => [{ name: "fixture.example.mongodb.net", port: 27017 }],
        readCredential: async ({ username }) => Buffer.from(fixturePasswords.get(username), "ascii"),
        matchTopology: (hello) => hello.isWritablePrimary === true && hello.setName === "fypAbortFixture",
        journal,
        makeClient(_approvedUri, { auth, authSource }, purpose) {
          const client = new MongoClient(uri, { auth, authSource, monitorCommands: purpose === "actor" });
          client.on("commandStarted", ({ commandName, command }) => {
            if (commandName === "commitTransaction") commits.push(command.writeConcern?.w);
          });
          return client;
        }
      });
      assert.equal(result.status, "verified", JSON.stringify(result));
      assert.deepEqual(commits, ["majority", "majority", "majority", "majority"]);
      assert.ok(events.length >= 4);
      assert.equal(held, false);
      assert.deepEqual(await admin.db("fyp_db").collection("Customers").find().toArray(), [protectedCustomer]);
      assert.deepEqual(await admin.db("fyp_recovery_control").collection("maintenanceGate").findOne(),
        { ...gate, sequence: gate.sequence + 4 });
    });

    await t.test("Checkpoint 2 inspects a scoped authenticated replica set using read-only commands", async () => {
      const commands = [];
      const gate = admin.db("fyp_recovery_control").collection("maintenanceGate");
      const before = await gate.findOne();
      const result = await verifyReadiness({
        lookup: async () => [{ name: "fixture.example.mongodb.net", port: 27017 }],
        readCredential: async ({ username }) => Buffer.from(fixturePasswords.get(username), "ascii"),
        matchTopology: (hello) => hello.isWritablePrimary === true && hello.setName === "fypAbortFixture",
        makeClient(_approvedUri, credentials) {
          const client = new MongoClient(uri, { ...credentials, monitorCommands: true });
          client.on("commandStarted", ({ commandName, command, databaseName }) =>
            commands.push({ commandName, command, databaseName }));
          return client;
        }
      });
      assert.equal(result.status, "verified_in_scope", JSON.stringify(result));
      assert.equal(result.runtimeSchema.status, "verified");
      assert.equal(result.application.status, "verified");
      assert.equal(result.gate.before.sequence, 4);
      assert.equal(result.gate.after.activePermits, 0);
      assert.deepEqual(await gate.findOne(), before);
      const allowed = ["hello", "find", "getMore", "listCollections", "listIndexes", "explain", "endSessions"];
      assert.ok(commands.every(({ commandName }) => allowed.includes(commandName)));
      for (const { commandName, command, databaseName } of commands) {
        assert.notEqual(databaseName, "tutorial9_db");
        if (commandName === "find") assert.equal(databaseName, "fyp_recovery_control");
        if (commandName === "explain") assert.equal(typeof command.explain.find, "string");
        if (commandName === "listCollections") {
          assert.equal(command.listCollections, 1);
          assert.equal(command.nameOnly, undefined);
          assert.equal(command.authorizedCollections, undefined);
        }
      }
    });

    await t.test("installed Database Tools dump with both scoped users and restore only to a disposable loopback validator", async () => {
      const portForValidation = await reservePort();
      const validationUri = `mongodb://127.0.0.1:${portForValidation}/?directConnection=true`;
      const validatorPath = path.join(directory, "tools-validator");
      await fs.mkdir(validatorPath);
      const validator = spawn(process.env.FYP_TEST_MONGOD, [
        "--bind_ip", "127.0.0.1", "--port", String(portForValidation), "--dbpath", validatorPath,
        "--logpath", path.join(directory, "tools-validator.log")
      ], { windowsHide: true, stdio: "ignore" });
      const validatorExited = once(validator, "close");
      validatorExited.catch(() => {});
      const local = new MongoClient(validationUri, { serverSelectionTimeoutMS: 350 });
      const work = path.join(directory, "tools-artifacts");
      const restoredNames = [];
      const toolCalls = [];
      const guarded = (candidate, name) => {
        assert.equal(candidate, validationUri);
        assert.ok(isValidationDatabaseName(name));
        return local.db(name);
      };
      try {
        await waitFor(() => local.connect());
        await admin.db("fyp_db").collection("Customers").createIndex({ customerName: 1 });
        const gateBefore = await admin.db("fyp_recovery_control").collection("maintenanceGate").findOne();
        const result = await verifyBackupTools(TOOLS_CONFIRMATION, {
          lookup: async () => [{ name: "fixture.example.mongodb.net", port: 27017 }],
          readCredential: async ({ username }) => Buffer.from(fixturePasswords.get(username), "ascii"),
          makeSourceClient(_approvedUri, { auth, authSource }) {
            return new MongoClient(uri, { auth, authSource });
          },
          matchTopology: (hello) => hello.isWritablePrimary === true && hello.setName === "fypAbortFixture",
          async prepareStorage() {
            await fs.mkdir(work);
            return work;
          },
          async runTool(executable, args) {
            toolCalls.push({ executable: path.basename(executable), args });
            try {
              return await exec(executable, args, { windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
            } catch {
              throw new Error("Disposable fixture Database Tools command failed.");
            }
          },
          sourceToolUri: ({ username }) => `mongodb://${username}@127.0.0.1:${port}/fyp_db?directConnection=true&authSource=admin`,
          validationUri,
          makeLocalClient(candidate) {
            assert.equal(candidate, validationUri);
            return new MongoClient(candidate);
          },
          async ensureValidationReady(candidate) {
            assert.equal(candidate, validationUri);
            assert.equal((await local.db("admin").command({ ping: 1 })).ok, 1);
          },
          async verifyValidationAbsent(candidate, name) {
            assert.deepEqual(await guarded(candidate, name).listCollections().toArray(), []);
            return true;
          },
          async cleanupValidation(candidate, name) {
            const target = guarded(candidate, name);
            restoredNames.push(name);
            await target.dropDatabase();
            assert.deepEqual(await target.listCollections().toArray(), []);
            return { confirmedAbsent: true };
          }
        });
        assert.equal(result.status, "verified", JSON.stringify(result));
        assert.equal(restoredNames.length, 2);
        assert.equal(new Set(restoredNames).size, 2);
        const dumps = toolCalls.filter(({ executable, args }) => executable === "mongodump.exe" && !args.includes("--version"));
        assert.equal(dumps.length, 2);
        for (const { args } of dumps) {
          assert.ok(args.includes("--db=fyp_db"));
          assert.ok(!args.join(" ").includes("mongodb"));
          assert.ok(![...fixturePasswords.values()].some((secret) => args.join(" ").includes(secret)));
        }
        const artifacts = await fs.readdir(work);
        assert.equal(artifacts.filter((name) => name.endsWith(".archive.gz")).length, 2);
        assert.ok(!artifacts.some((name) => /\.ya?ml$/i.test(name)));
        assert.deepEqual(await admin.db("fyp_recovery_control").collection("maintenanceGate").findOne(), gateBefore);
      } finally {
        await local.close();
        validator.kill();
        await validatorExited.catch(() => {});
      }
    });

    await t.test("a lost Stage C response after a real commit retains evidence and never resends or cleans up", async () => {
      const events = [];
      let held = false;
      let committedCommands = 0;
      const journal = {
        acquire() { held = true; },
        append(record) { events.push(record); },
        release() { held = false; }
      };
      const before = await admin.db("fyp_recovery_control").collection("maintenanceGate").findOne();
      const result = await verifyCommits(COMMIT_CONFIRMATION, {
        lookup: async () => [{ name: "fixture.example.mongodb.net", port: 27017 }],
        readCredential: async ({ username }) => Buffer.from(fixturePasswords.get(username), "ascii"),
        matchTopology: (hello) => hello.isWritablePrimary === true && hello.setName === "fypAbortFixture",
        journal,
        makeClient(_approvedUri, { auth, authSource }, purpose) {
          const client = new MongoClient(uri, { auth, authSource, monitorCommands: purpose === "actor" });
          if (purpose === "actor") {
            const originalDb = client.db.bind(client);
            client.db = (name, options) => {
              const db = originalDb(name, options);
              if (name !== "admin") return db;
              const command = db.command.bind(db);
              db.command = async (payload, commandOptions) => {
                const response = await command(payload, commandOptions);
                if (!payload.commitTransaction) return response;
                committedCommands++;
                throw new Error("Simulated loss of the acknowledged response");
              };
              return db;
            };
          }
          return client;
        }
      });
      assert.equal(result.status, "unverified");
      assert.equal(result.verifiedCommits, 0);
      assert.equal(committedCommands, 1);
      assert.equal(held, true);
      const intent = events.find(({ event }) => event === "run_started");
      assert.ok(intent);
      assert.ok(events.some(({ event }) => event === "commit_requested"));
      assert.ok(!events.some(({ event }) => event === "run_completed"));
      const runtime = intent.synthetic.find(({ username }) => username === "fyp_runtime");
      const residual = await admin.db("fyp_db").collection("Customers").findOne({
        phaseVerification: runtime.marker
      });
      assert.equal(residual._id.toHexString(), runtime.probeId);
      assert.deepEqual(await admin.db("fyp_recovery_control").collection("maintenanceGate").findOne(),
        { ...before, sequence: before.sequence + 1 });
    });

    await t.test("scoped operational backup completes its permit and preserves ambiguous work for reconciliation", async () => {
      const control = admin.db("fyp_recovery_control");
      const gates = control.collection("maintenanceGate");
      const permits = control.collection("maintenancePermits");
      let connections = 0;
      let toolRuns = 0;
      const settings = {
        environment: { MONGODB_URI: "mongodb://legacy.invalid/fyp_db" },
        async readCredential({ username }) {
          assert.equal(username, "fyp_backup_normal");
          return Buffer.from(fixturePasswords.get(username), "ascii");
        },
        makeClient(source) {
          connections++;
          const { username, password } = new URL(source);
          return new MongoClient(uri, { auth: { username, password }, authSource: "admin" });
        },
        async executeBackup({ uri: dumpSource, restoreUri }) {
          toolRuns++;
          assert.equal(new URL(dumpSource).username, "fyp_backup_normal");
          assert.equal(restoreUri, "mongodb://127.0.0.1:27019/?directConnection=true");
          assert.equal(await permits.countDocuments({ kind: "agent", state: "STARTED" }), 1);
          assert.equal((await gates.findOne()).permitCount, 1);
          if (toolRuns === 2) throw new Error("Disposable backup interruption");
          return "fixture-completed";
        }
      };
      const backup = (overrides = {}) => runConfiguredBackup(["--scoped"], { ...settings, ...overrides });
      await assert.rejects(backup({ readCredential: async () => undefined }));
      assert.equal(connections, 0);
      await assert.rejects(backup({ readCredential: async () => Buffer.from("a".repeat(64)) }));
      assert.equal(toolRuns, 0);

      await gates.rename("fixtureSavedGate");
      try {
        await assert.rejects(backup());
        assert.equal(toolRuns, 0);
      } finally {
        await control.collection("fixtureSavedGate").rename("maintenanceGate");
      }

      assert.equal(await backup(), "fixture-completed");
      assert.equal(await permits.countDocuments({ kind: "agent", state: "COMPLETED" }), 1);
      assert.equal((await gates.findOne()).permitCount, 0);
      await assert.rejects(backup(), /scoped normal backup stopped/);
      assert.equal(await permits.countDocuments({ kind: "agent", state: "STARTED" }), 1);
      assert.equal((await gates.findOne()).permitCount, 1);

      const gate = createMaintenanceControl({ client: admin, authorize: () => "fixture-signer" });
      const operation = await gate.beginDrain({ expectedEpoch: (await gates.findOne()).epoch, authorization: {} });
      await assert.rejects(backup());
      await assert.rejects(gate.enterMaintenance(operation, { authorization: {} }));
      assert.equal(toolRuns, 2);
      assert.equal(await permits.countDocuments({ kind: "agent", state: "STARTED" }), 1);

      const pin = new MongoClient(uri, {
        auth: { username: "fyp_backup_pin", password: fixturePasswords.get("fyp_backup_pin") }, authSource: "admin"
      });
      try {
        await pin.db("fyp_db").collection("Customers").findOne();
        await assert.rejects(pin.db("fyp_recovery_control").collection("maintenancePermits").findOne(), { code: 13 });
      } finally {
        await pin.close();
      }
    });
  } finally {
    await admin?.close();
    await bootstrap?.close();
    if (child) {
      child.kill();
      await exited?.catch(() => {});
    }
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), tempRoot);
    assert.ok(path.basename(resolved).startsWith("fyp-abort-fixture-"));
    await fs.rm(resolved, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});
