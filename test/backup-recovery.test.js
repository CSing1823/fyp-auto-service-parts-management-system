"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const mongoose = require("mongoose");
const {
  createBackupNames, getMalaysiaTimestamp, createManifest, validateManifest,
  selectRetention, validateRestoreTarget, buildRestoreArgs,
  validateGzipFile, resolveRestoreUri, validateLocalRestoreUri, cleanupStaleCredentialDirs,
  createValidationDatabaseName, buildValidationRestoreArgs, isValidationDatabaseName,
  parseMongoHosts, parseMongoConnectionUri
} = require("../scripts/backup-lib");
const {
  performBackup, applyRetention, cleanupValidationDatabase, verifyValidationDatabaseAbsent, queryValidationService,
  checkValidationReadiness, acquireExecutionLock, releaseExecutionLock, run
} = require("../scripts/backup-database");
const { preflight, parseArgs, configuredRestoreUri, DEFAULT_TARGET } = require("../scripts/restore-database");
const { SCOPED_SOURCE_IDENTITY_URI, SCOPED_RESTORE_URI } = require("../scripts/scoped-local-credentials");

test("scoped Local Restore only accepts credential-free source separation and the fixed V2 endpoint", () => {
  const env = {
    FYP_LOCAL_SCOPED_CREDENTIALS: "true",
    MONGODB_URI: SCOPED_SOURCE_IDENTITY_URI,
    MONGODB_RESTORE_URI: SCOPED_RESTORE_URI
  };
  const noFallback = () => { assert.fail("Scoped Local Restore must not read legacy configuration"); };
  assert.equal(configuredRestoreUri(env, noFallback), SCOPED_RESTORE_URI);
  assert.throws(() => configuredRestoreUri({ ...env, MONGODB_URI: undefined }, noFallback), /credential-free/);
  assert.throws(() => configuredRestoreUri({ ...env, MONGODB_RESTORE_URI: "mongodb://127.0.0.1:27017/" }, noFallback), /fixed validation/);
});

test("backup filename and timestamp use Malaysia time", () => {
  const names = createBackupNames(new Date("2026-12-01T18:15:16.000Z"));
  assert.equal(names.filename, "fyp_db_backup_2026-12-02_021516.archive.gz");
  assert.equal(names.timestamp.iso, "2026-12-02T02:15:16+08:00");
  assert.equal(names.timestamp.timezone, "Asia/Kuala_Lumpur (UTC+08:00)");
  assert.equal(getMalaysiaTimestamp(new Date("2026-12-01T18:15:16.000Z")).date, "2026-12-02");
});

test("manifest validation binds the database, archive name, size, tool version, and validation", () => {
  const names = createBackupNames(new Date("2026-12-01T18:15:16.000Z"));
  const manifest = createManifest({ filename: names.filename, timestamp: names.timestamp, fileSize: 128, toolsVersion: "mongodump version: 100.20.0", mongoRestoreToolsVersion: "mongorestore version: 100.20.0", validationDatabaseName: createValidationDatabaseName({ now: 1234, randomHex: "abcdef123456" }), validationCleanupStatus: "passed", status: "completed", validationStatus: "passed" });
  assert.equal(validateManifest(manifest, names.filename, 128), true);
  assert.equal(validateManifest(manifest, names.filename, 127), false);
  assert.throws(() => createManifest({ filename: names.filename, timestamp: names.timestamp, fileSize: 0, toolsVersion: "v" }));
});

test("retention keeps seven newest valid sets and ignores invalid entries", () => {
  const entries = Array.from({ length: 9 }, (_, index) => ({
    filename: `fyp_db_backup_2026-11-${String(index + 1).padStart(2, "0")}_020000.archive.gz`, valid: true
  }));
  entries.push({ filename: "fyp_db_backup_2026-11-10_020000.archive.gz", valid: false });
  const selected = selectRetention(entries);
  assert.equal(selected.keep.length, 7);
  assert.deepEqual(selected.remove.map((item) => item.filename), [
    "fyp_db_backup_2026-11-02_020000.archive.gz",
    "fyp_db_backup_2026-11-01_020000.archive.gz"
  ]);
  assert.throws(() => selectRetention([], 0));
});

test("restore refuses production and requires clearly disposable target names", () => {
  assert.equal(DEFAULT_TARGET, "fyp_restore_test");
  assert.throws(() => validateRestoreTarget("fyp_db"), /forbidden/);
  assert.throws(() => validateRestoreTarget("admin"), /forbidden/);
  assert.throws(() => validateRestoreTarget("customerdata"), /clearly named/);
  assert.equal(validateRestoreTarget("fyp_restore_test"), "fyp_restore_test");
  const args = buildRestoreArgs("D:\\backups\\x.archive.gz", "fyp_restore_test");
  assert.ok(args.includes("--drop"));
  assert.ok(args.includes("--nsTo=fyp_restore_test.*"));
  assert.ok(args.includes("--nsInclude=fyp_db.*"));
});

test("restore preflight validates gzip integrity and matching manifest without connecting", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-restore-preflight-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const names = createBackupNames(new Date("2026-12-01T18:15:16.000Z"));
  const archive = path.join(directory, names.filename);
  fs.writeFileSync(archive, zlib.gzipSync(Buffer.from("test archive bytes")));
  const manifest = makeVerifiedManifest(names.filename, names.timestamp, fs.statSync(archive).size);
  fs.writeFileSync(`${archive}.json`, JSON.stringify(manifest));
  assert.equal((await preflight(archive, "fyp_restore_test")).target, "fyp_restore_test");
  await assert.rejects(preflight(archive, "fyp_db"), /forbidden/);
  assert.throws(() => parseArgs(["--unexpected"]), /Unknown option/);
  fs.writeFileSync(`${archive}.json`, JSON.stringify({ ...manifest, fileSize: 0 }));
  await assert.rejects(preflight(archive, "fyp_restore_test"), /manifest/);
});

test("gzip validator rejects corrupt and truncated archives", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-gzip-invalid-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const valid = zlib.gzipSync(Buffer.from("valid mongo archive payload"));
  const corruptPath = path.join(directory, "corrupt.archive.gz");
  const truncatedPath = path.join(directory, "truncated.archive.gz");
  const validPath = path.join(directory, "valid.archive.gz");
  fs.writeFileSync(corruptPath, Buffer.from("not gzip"));
  fs.writeFileSync(truncatedPath, valid.subarray(0, valid.length - 5));
  fs.writeFileSync(validPath, valid);
  await assert.rejects(validateGzipFile(corruptPath));
  await assert.rejects(validateGzipFile(truncatedPath));
  assert.ok((await validateGzipFile(validPath)).decompressedBytes > 0);
});

test("local restore URI guard accepts only 127.0.0.1 on port 27019 with direct connection", () => {
  const primaryUri = "mongodb+srv://prod.example.net/fyp_db";
  const uri = "mongodb://127.0.0.1:27019/?directConnection=true";
  assert.equal(validateLocalRestoreUri(uri), uri);
  assert.equal(resolveRestoreUri({ MONGODB_URI: primaryUri, MONGODB_RESTORE_URI: uri }), uri);
  assert.throws(() => resolveRestoreUri({ MONGODB_URI: primaryUri }), /MONGODB_RESTORE_URI is required/);
});

test("local restore URI guard rejects Atlas, external, wrong-port, and SRV destinations", () => {
  const invalidUris = [
    ["mongodb://cluster.example.net:27019/?directConnection=true", /exactly 127\.0\.0\.1/],
    ["mongodb://192.168.1.20:27019/?directConnection=true", /exactly 127\.0\.0\.1/],
    ["mongodb://localhost:27019/?directConnection=true", /exactly 127\.0\.0\.1/],
    ["mongodb://127.0.0.1:27017/?directConnection=true", /port 27019/],
    ["mongodb://127.0.0.1:27018/?directConnection=true", /port 27019/],
    ["mongodb://127.0.0.1:27019/", /directConnection=true/],
    ["mongodb://127.0.0.1:27019/?directConnection=false", /directConnection=true/],
    ["mongodb://127.0.0.1:27019/?directConnection=true&directConnection=false", /not a valid local MongoDB URI|directConnection=true/],
    ["mongodb://127.0.0.1:27019/?directConnection=true&directConnection=true", /not a valid local MongoDB URI|exactly one directConnection=true/],
    ["mongodb+srv://cluster.example.net/?directConnection=true", /not a valid local MongoDB URI|must use mongodb:\/\//]
  ];
  for (const [uri, message] of invalidUris) {
    assert.throws(() => validateLocalRestoreUri(uri), message);
    assert.throws(() => resolveRestoreUri({ MONGODB_URI: "mongodb+srv://prod.example.net", MONGODB_RESTORE_URI: uri }), message);
  }
});

test("MongoDB driver URI parser accepts single-host, multi-host, and SRV connection strings", () => {
  const single = "mongodb://synthetic-user:synthetic-pass@one.example.test:27017/fyp_db?authSource=admin";
  const multiple = "mongodb://synthetic-user:synthetic-pass@one.example.test:27017,two.example.test:27018/fyp_db?replicaSet=synthetic-rs";
  const srv = "mongodb+srv://synthetic-user:synthetic-pass@cluster.example.test/fyp_db?retryWrites=true";

  assert.deepEqual(parseMongoHosts(single), ["one.example.test"]);
  assert.deepEqual(parseMongoHosts(multiple), ["one.example.test", "two.example.test"]);
  assert.deepEqual(parseMongoHosts(srv), ["cluster.example.test"]);
  assert.equal(parseMongoConnectionUri(srv).isSrv, true);
});

test("MongoDB driver URI parser rejects malformed host/options without exposing synthetic credentials", () => {
  const invalidUris = [
    "not-a-mongodb-uri-synthetic-secret",
    "mongodb://synthetic-user:synthetic-pass@bad host/fyp_db",
    "mongodb://synthetic-user:synthetic-pass@one.example.test:bad-port/fyp_db",
    "mongodb://synthetic-user:synthetic-pass@one.example.test/fyp_db?maxPoolSize=not-a-number"
  ];

  for (const uri of invalidUris) {
    assert.throws(() => parseMongoHosts(uri), (error) => {
      assert.match(error.message, /Invalid MongoDB connection URI/);
      assert.doesNotMatch(error.message, /synthetic-user|synthetic-pass|bad host|bad-port/);
      return true;
    });
  }
});

test("local V2 URI guard rejects V1 port and never echoes credentials in parse errors", () => {
  assert.throws(
    () => validateLocalRestoreUri("mongodb://127.0.0.1:27018/?directConnection=true"),
    /port 27019/
  );
  assert.throws(() => validateLocalRestoreUri(
    "mongodb://synthetic-user:synthetic-pass@bad host:27019/?directConnection=true"
  ), (error) => {
    assert.match(error.message, /not a valid local MongoDB URI/);
    assert.doesNotMatch(error.message, /synthetic-user|synthetic-pass|bad host/);
    return true;
  });
});

test("source URI parse failures are generic in execution errors and JSONL logs", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-mongo-uri-redaction-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { options } = makeMockedBackupOptions(directory);
  options.uri = "mongodb://synthetic-user:synthetic-pass@bad host/fyp_db";

  let failure;
  await assert.rejects(performBackup(options), (error) => {
    failure = error;
    return true;
  });
  const log = fs.readFileSync(path.join(directory, "backup-execution.jsonl"), "utf8");
  for (const text of [failure.message, log]) {
    assert.doesNotMatch(text, /synthetic-user|synthetic-pass|bad host/);
  }
});

test("validation readiness checks the named SCM service before bounded local ping", async () => {
  const uri = "mongodb://127.0.0.1:27019/?directConnection=true";
  const sequence = [];
  await checkValidationReadiness(uri, {
    queryService(name) { sequence.push(["service", name]); },
    async ping(target, timeoutMs) { sequence.push(["ping", target, timeoutMs]); },
    timeoutMs: 4321
  });
  assert.deepEqual(sequence, [["service", "FYPMongoValidationV2"], ["ping", uri, 4321]]);
});

test("SCM service query accepts only RUNNING and fails safely when stopped or unavailable", () => {
  const serviceName = "FYPMongoValidationV2";
  const fakeSpawn = (status, stdout, error = null) => () => ({ status, stdout, stderr: "", error });
  assert.doesNotThrow(() => queryValidationService(serviceName, fakeSpawn(0, "STATE : 4 RUNNING")));
  assert.throws(() => queryValidationService(serviceName, fakeSpawn(0, "STATE : 1 STOPPED")), /service is not running/);
  assert.throws(() => queryValidationService(serviceName, fakeSpawn(1060, "service missing")), /status could not be confirmed/);
  assert.throws(() => queryValidationService(serviceName, fakeSpawn(null, "", new Error("spawn failed"))), /status could not be confirmed/);
});

test("validation readiness fails when the bounded MongoDB ping times out", async () => {
  const uri = "mongodb://127.0.0.1:27019/?directConnection=true";
  let observedTimeout;
  await assert.rejects(checkValidationReadiness(uri, {
    queryService() {},
    async ping(target, timeoutMs) {
      assert.equal(target, uri);
      observedTimeout = timeoutMs;
      throw new Error("MongoDB readiness ping timed out.");
    }
  }), /readiness ping timed out/);
  assert.equal(observedTimeout, 15000);
});

test("validation readiness fails closed when service or local ping is unavailable", async () => {
  const uri = "mongodb://127.0.0.1:27019/?directConnection=true";
  let pingCalls = 0;
  await assert.rejects(checkValidationReadiness(uri, {
    queryService() { throw new Error("service stopped"); },
    async ping() { pingCalls += 1; }
  }), /service stopped/);
  assert.equal(pingCalls, 0);
  await assert.rejects(checkValidationReadiness(uri, {
    queryService() {},
    async ping(target, timeoutMs) {
      assert.equal(target, uri);
      assert.equal(timeoutMs, 15000);
      throw new Error("local ping failed");
    }
  }), /local ping failed/);
});

test("backup checks validation service readiness before invoking MongoDB tools", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-service-preflight-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { options, calls } = makeMockedBackupOptions(directory);
  options.ensureValidationReady = async () => { throw new Error("MongoDB validation Windows service is not running."); };
  await assert.rejects(performBackup(options), /local validation service readiness.*not running/);
  assert.equal(calls.some((call) => call.type === "tool"), false);
  assert.equal(fs.readdirSync(directory).some((filename) => filename.endsWith(".archive.gz")), false);
});

test("local restore guard preserves production source equality and hostname overlap rejection", () => {
  const localUri = "mongodb://127.0.0.1:27019/?directConnection=true";
  assert.throws(() => resolveRestoreUri({ MONGODB_URI: localUri, MONGODB_RESTORE_URI: localUri }), /must not be identical/);
  assert.throws(() => resolveRestoreUri({
    MONGODB_URI: "mongodb://source:secret@127.0.0.1:27017/fyp_db",
    MONGODB_RESTORE_URI: localUri
  }), /must not share any host/);
  assert.throws(() => resolveRestoreUri({
    MONGODB_URI: "mongodb://user:pass@alpha.example.net:27017,127.0.0.1:27017/fyp_db",
    MONGODB_RESTORE_URI: localUri
  }), /must not share any host/);
  assert.throws(() => resolveRestoreUri({ MONGODB_URI: "invalid-uri-secret", MONGODB_RESTORE_URI: localUri }), /could not be safely compared/);
});

test("cleanup refuses production and MongoDB system database names before connecting", async () => {
  const localUri = "mongodb://127.0.0.1:27019/?directConnection=true";
  for (const name of ["fyp_db", "admin", "config", "local"]) {
    await assert.rejects(cleanupValidationDatabase(localUri, name), /outside the generated validation namespace/);
  }
});

test("cleanup fails closed when the selected database does not match the generated target", async (t) => {
  const localUri = "mongodb://127.0.0.1:27019/?directConnection=true";
  const validationName = createValidationDatabaseName({ now: 100, randomHex: "abcdef123456" });
  let createCalls = 0;
  let dropCalled = false;
  const createConnection = () => {
    createCalls += 1;
    return ({
    asPromise: async () => {},
    db: { databaseName: "fyp_db", dropDatabase: async () => { dropCalled = true; return { ok: 1 }; } },
    close: async () => {}
    });
  };
  await assert.rejects(cleanupValidationDatabase(localUri, validationName, { createConnection }), /target could not be verified/);
  assert.equal(dropCalled, false);
  assert.equal(createCalls, 1);
});

function makeCleanupConnections(localUri, validationName, { drop = async () => ({ ok: 1 }), list = async () => ({ ok: 1, databases: [] }) } = {}) {
  const calls = [];
  const createConnection = (uri, options = {}) => {
    calls.push({ uri, options });
    if (calls.length === 1) {
      return {
        asPromise: async () => {},
        db: { databaseName: validationName, dropDatabase: drop },
        close: async () => {}
      };
    }
    return {
      asPromise: async () => {},
      db: { admin: () => ({ command: list }) },
      close: async () => {}
    };
  };
  return { createConnection, calls };
}

test("cleanup confirms a successful drop is absent through a fresh local V2 connection", async () => {
  const localUri = "mongodb://127.0.0.1:27019/?directConnection=true";
  const validationName = createValidationDatabaseName({ now: 101, randomHex: "abcdef123456" });
  let droppedDatabase;
  let command;
  const { createConnection, calls } = makeCleanupConnections(localUri, validationName, {
    drop: async () => { droppedDatabase = validationName; return { ok: 1 }; },
    list: async (value) => { command = value; return { ok: 1, databases: [] }; }
  });
  await cleanupValidationDatabase(localUri, validationName, { createConnection });
  assert.equal(droppedDatabase, validationName);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.uri === localUri));
  assert.deepEqual(command, { listDatabases: 1, nameOnly: true, filter: { name: validationName } });
});

test("cleanup accepts a lost drop response only when a fresh V2 query confirms absence", async () => {
  const localUri = "mongodb://127.0.0.1:27019/?directConnection=true";
  const validationName = createValidationDatabaseName({ now: 102, randomHex: "abcdef123456" });
  let dropCalls = 0;
  const { createConnection, calls } = makeCleanupConnections(localUri, validationName, {
    drop: async () => { dropCalls += 1; throw new Error("synthetic socket reset after server drop"); },
    list: async () => ({ ok: 1, databases: [] })
  });
  await cleanupValidationDatabase(localUri, validationName, { createConnection });
  assert.equal(dropCalls, 1);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.uri === localUri));
});

test("cleanup verifies absence after the initial connection close fails", async () => {
  const localUri = "mongodb://127.0.0.1:27019/?directConnection=true";
  const validationName = createValidationDatabaseName({ now: 106, randomHex: "abcdef123456" });
  let createCalls = 0;
  const createConnection = (uri, options = {}) => {
    createCalls += 1;
    if (createCalls === 1) {
      return {
        asPromise: async () => {},
        db: { databaseName: validationName, dropDatabase: async () => ({ ok: 1 }) },
        close: async () => { throw new Error("synthetic socket reset on close"); }
      };
    }
    return {
      asPromise: async () => {},
      db: { admin: () => ({ command: async () => ({ ok: 1, databases: [] }) }) },
      close: async () => {}
    };
  };
  await cleanupValidationDatabase(localUri, validationName, { createConnection });
  assert.equal(createCalls, 2);
});

test("cleanup remains failed when the generated database is still present", async () => {
  const localUri = "mongodb://127.0.0.1:27019/?directConnection=true";
  const validationName = createValidationDatabaseName({ now: 103, randomHex: "abcdef123456" });
  const { createConnection } = makeCleanupConnections(localUri, validationName, {
    drop: async () => { throw new Error("synthetic drop failure"); },
    list: async () => ({ ok: 1, databases: [{ name: validationName }] })
  });
  await assert.rejects(
    cleanupValidationDatabase(localUri, validationName, { createConnection }),
    /Could not confirm that the generated validation database is absent/);
});

test("cleanup remains failed when the fresh verification connection is unavailable", async () => {
  const localUri = "mongodb://127.0.0.1:27019/?directConnection=true";
  const validationName = createValidationDatabaseName({ now: 104, randomHex: "abcdef123456" });
  let createCalls = 0;
  const createConnection = () => {
    createCalls += 1;
    if (createCalls === 1) {
      return {
        asPromise: async () => {},
        db: { databaseName: validationName, dropDatabase: async () => ({ ok: 1 }) },
        close: async () => {}
      };
    }
    return { asPromise: async () => { throw new Error("synthetic verification connection unavailable"); }, close: async () => {} };
  };
  await assert.rejects(
    cleanupValidationDatabase(localUri, validationName, { createConnection }),
    /Could not confirm that the generated validation database is absent/);
  assert.equal(createCalls, 2);
});

test("cleanup verification rejects Atlas and external URIs before creating a connection", async () => {
  const validationName = createValidationDatabaseName({ now: 105, randomHex: "abcdef123456" });
  let createCalls = 0;
  const createConnection = () => { createCalls += 1; throw new Error("Connection must not be attempted."); };
  for (const uri of [
    "mongodb+srv://synthetic-user:synthetic-pass@atlas.example.test/fyp_db",
    "mongodb://192.0.2.45:27019/?directConnection=true",
    "mongodb://127.0.0.1:27018/?directConnection=true"
  ]) {
    await assert.rejects(cleanupValidationDatabase(uri, validationName, { createConnection }), /MONGODB_RESTORE_URI must|local MongoDB URI/);
    await assert.rejects(verifyValidationDatabaseAbsent(uri, validationName, { createConnection }), /MONGODB_RESTORE_URI must|local MongoDB URI/);
  }
  assert.equal(createCalls, 0);
});

test("retention excludes a newer corrupt gzip and preserves the older valid set", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-retention-corrupt-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const timestamp = (day) => ({ iso: `2026-11-${String(day).padStart(2, "0")}T02:00:00+08:00`, timezone: "Asia/Kuala_Lumpur (UTC+08:00)" });
  const validBytes = zlib.gzipSync(Buffer.from("valid dump contents"));
  const goodNames = Array.from({ length: 7 }, (_, index) => `fyp_db_backup_2026-11-${String(index + 1).padStart(2, "0")}_020000.archive.gz`);
  for (let index = 0; index < goodNames.length; index += 1) {
    const filename = goodNames[index];
    const archive = path.join(directory, filename);
    fs.writeFileSync(archive, validBytes);
    const manifest = makeVerifiedManifest(filename, timestamp(index + 1), validBytes.length);
    fs.writeFileSync(`${archive}.json`, JSON.stringify(manifest));
  }
  const corruptName = "fyp_db_backup_2026-11-08_020000.archive.gz";
  const corruptArchive = path.join(directory, corruptName);
  fs.writeFileSync(corruptArchive, Buffer.from("corrupt-gzip"));
  const corruptManifest = createManifest({ filename: corruptName, timestamp: timestamp(8), fileSize: fs.statSync(corruptArchive).size, toolsVersion: "100.20.0" });
  fs.writeFileSync(`${corruptArchive}.json`, JSON.stringify(corruptManifest));

  assert.equal(await applyRetention(directory, 7), 0);
  assert.equal(fs.existsSync(path.join(directory, goodNames[0])), true);
  assert.equal(fs.existsSync(corruptArchive), true);
});

test("gzip-only legacy manifests are not fully verified or retention eligible", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-legacy-manifest-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const names = createBackupNames(new Date("2026-11-29T18:15:00.000Z"));
  const archivePath = path.join(directory, names.filename);
  const bytes = zlib.gzipSync(Buffer.from("legacy archive"));
  fs.writeFileSync(archivePath, bytes);
  const legacy = createManifest({ filename: names.filename, timestamp: names.timestamp, fileSize: bytes.length, toolsVersion: "mongodump 100.20.0", validationMethod: "gzip_decompression_crc_and_footer" });
  fs.writeFileSync(`${archivePath}.json`, JSON.stringify(legacy));
  assert.equal(validateManifest(legacy, names.filename, bytes.length), false);
  assert.equal(await applyRetention(directory, 1), 0);
  assert.equal(fs.existsSync(archivePath), true);
  assert.equal(fs.existsSync(`${archivePath}.json`), true);
});

test("stale credential temp directories are removed only after the age threshold", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-temp-cleanup-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const stale = path.join(directory, ".mongo-tools-old");
  const recent = path.join(directory, ".mongo-restore-new");
  fs.mkdirSync(stale);
  fs.mkdirSync(recent);
  const now = Date.now();
  fs.utimesSync(stale, new Date(now - 48 * 60 * 60 * 1000), new Date(now - 48 * 60 * 60 * 1000));
  assert.equal(cleanupStaleCredentialDirs(directory, 24 * 60 * 60 * 1000, now), 1);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(recent), true);
});

test("failed backup preserves its partial archive and existing verified backups without retention", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-backup-failure-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const oldNames = createBackupNames(new Date("2026-11-30T18:15:16.000Z"));
  const oldArchive = path.join(directory, oldNames.filename);
  fs.writeFileSync(oldArchive, Buffer.from("known-good"));
  const oldManifest = makeVerifiedManifest(oldNames.filename, oldNames.timestamp, fs.statSync(oldArchive).size);
  fs.writeFileSync(`${oldArchive}.json`, JSON.stringify(oldManifest));

  let retentionCalls = 0;
  let failure;
  try {
    await performBackup({
    backupDir: directory,
    uri: "mongodb+srv://operator:topsecret@example.invalid/fyp_db",
      restoreUri: "mongodb://127.0.0.1:27019/?directConnection=true",
    now: new Date("2026-12-01T18:15:16.000Z"),
    ensureValidationReady: async () => {},
    makeConfig: () => ({ directory: "unused" , configPath: "unused" }),
    removeConfig: () => {},
    runTool(executable, args) {
      if (executable === "mongodump" && args[0] === "--version") return "100.20.0";
      if (executable === "mongodump") {
        const output = args.find((arg) => arg.startsWith("--archive=")).slice("--archive=".length);
        fs.writeFileSync(output, Buffer.from("partial"));
        throw new Error("simulated network failure for mongodb+srv://operator:topsecret@example.invalid/fyp_db");
      }
      throw new Error("unexpected validator invocation");
    },
    retention: async () => { retentionCalls += 1; return 0; },
    logger: () => {}
    });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure);
  assert.match(failure.message, /Failure stage: source database dump/);
  assert.match(failure.message, /Failure timestamp \(UTC\): .*Z/);
  assert.match(failure.message, /simulated network failure/);
  assert.match(failure.message, /Partial \.inprogress archive: preserved at/);
  assert.match(failure.message, /\(7 bytes\)/);
  assert.doesNotMatch(failure.message, /topsecret|operator|mongodb\+srv:\/\//i);
  assert.equal(fs.readFileSync(oldArchive, "utf8"), "known-good");
  assert.equal(fs.existsSync(`${oldArchive}.json`), true);
  const partialPath = path.join(directory, createBackupNames(new Date("2026-12-01T18:15:16.000Z")).temporaryFilename);
  assert.equal(fs.readFileSync(partialPath, "utf8"), "partial");
  const newFinalArchive = path.join(directory, createBackupNames(new Date("2026-12-01T18:15:16.000Z")).filename);
  assert.equal(fs.existsSync(`${newFinalArchive}.json`), false);
  assert.equal(retentionCalls, 0);
  assert.deepEqual(fs.readdirSync(directory).sort(), [
    oldNames.filename, `${oldNames.filename}.json`, path.basename(partialPath), "backup-execution.jsonl"
  ].sort());
  assert.equal(fs.existsSync(path.join(directory, "backup-execution.lock")), false);
  const records = fs.readFileSync(path.join(directory, "backup-execution.jsonl"), "utf8").trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(records.at(-1).outcome, "failed");
  assert.equal(records.at(-1).stage, "source database dump");
  assert.equal(records.at(-1).mongodumpProcessCreated, null);
  const artifacts = records.find((record) => record.event === "failure_artifacts");
  assert.equal(artifacts.archiveSizeBytes, 7);
  assert.equal(path.basename(artifacts.archivePath), path.basename(partialPath));
});

test("successful backup records a unique run id, tool lifecycle, gzip and completion then releases lock", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-execution-log-success-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const first = makeMockedBackupOptions(directory);
  await performBackup(first.options);
  const firstRecords = readExecutionRecords(directory);
  const firstId = firstRecords[0].runId;
  assert.match(firstId, /^[0-9a-f-]{36}$/i);
  assert.equal(firstRecords[0].startTimestampUtc.endsWith("Z"), true);
  assert.ok(firstRecords.some((record) => record.stage === "local validation service readiness"));
  assert.ok(firstRecords.some((record) => record.event === "mongodump_started" && record.mongodumpProcessCreated === true));
  assert.ok(firstRecords.some((record) => record.event === "mongodump_exit" && record.mongodumpExitCode === 0));
  assert.equal(firstRecords.at(-1).outcome, "succeeded");
  assert.equal(firstRecords.at(-1).gzipIntegrity, "passed");
  assert.match(firstRecords.at(-1).archivePath, /fyp_db_backup_.*\.archive\.gz$/);
  assert.ok(firstRecords.at(-1).archiveSizeBytes > 0);
  assert.ok(firstRecords.at(-1).completionTimestampUtc.endsWith("Z"));
  assert.equal(fs.existsSync(path.join(directory, "backup-execution.lock")), false);

  const second = makeMockedBackupOptions(directory);
  second.options.now = new Date("2026-12-02T02:00:01.000Z");
  await performBackup(second.options);
  const allRecords = readExecutionRecords(directory);
  const runIds = [...new Set(allRecords.map((record) => record.runId))];
  assert.equal(runIds.length, 2);
  assert.notEqual(runIds[0], runIds[1]);
});

test("preflight failure is durably recorded and releases its owned lock", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-execution-log-preflight-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { options } = makeMockedBackupOptions(directory);
  options.ensureValidationReady = async () => { throw new Error("Validation service unavailable."); };
  await assert.rejects(performBackup(options), /Validation service unavailable/);
  const final = readExecutionRecords(directory).at(-1);
  assert.equal(final.outcome, "failed");
  assert.equal(final.stage, "local validation service readiness");
  assert.match(final.failureDetails, /Validation service unavailable/);
  assert.equal(fs.existsSync(path.join(directory, "backup-execution.lock")), false);
  assert.equal(fs.readdirSync(directory).some((name) => name.endsWith(".archive.gz.inprogress")), false);
});

test("missing source URI is recorded at the backup setup stage", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-execution-log-missing-uri-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { options, calls } = makeMockedBackupOptions(directory);
  options.uri = "";
  await assert.rejects(performBackup(options), /MONGODB_URI is required/);
  const records = readExecutionRecords(directory);
  const setup = records.find((record) => record.event === "stage" && record.stage === "backup setup");
  assert.ok(setup);
  assert.equal(records.at(-1).stage, "backup setup");
  assert.equal(records.at(-1).outcome, "failed");
  assert.equal(calls.some((call) => call.type === "tool"), false);
});

test("failure diagnostics redact standalone password, token, secret, and API key assignments", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-execution-log-key-redaction-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { options } = makeMockedBackupOptions(directory);
  options.ensureValidationReady = async () => {
    throw new Error('password=pass-value pwd:pwd-value token="token-value" secret=secret-value api_key=api-value client-secret:client-value');
  };
  let failure;
  await assert.rejects(performBackup(options), (error) => { failure = error; return true; });
  const logText = fs.readFileSync(path.join(directory, "backup-execution.jsonl"), "utf8");
  for (const secret of ["pass-value", "pwd-value", "token-value", "secret-value", "api-value", "client-value"]) {
    assert.equal(failure.message.includes(secret), false);
    assert.equal(logText.includes(secret), false);
  }
  assert.match(logText, /password=\[REDACTED\]/);
  assert.match(logText, /api_key=\[REDACTED\]/);
});

test("uncertain existing lock rejects invocation without changing the lock or running tools", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-execution-lock-stale-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const lockPath = path.join(directory, "backup-execution.lock");
  const lockContents = JSON.stringify({ runId: "previous-uncertain-run", pid: 444, acquiredAtUtc: "2026-12-02T00:00:00.000Z" });
  fs.writeFileSync(lockPath, `${lockContents}\n`, { flag: "wx" });
  const { options, calls } = makeMockedBackupOptions(directory);
  await assert.rejects(performBackup(options), (error) => {
    assert.match(error.message, /Another or uncertain backup execution holds/);
    assert.match(error.message, /Do not remove the lock automatically/);
    return true;
  });
  assert.equal(fs.readFileSync(lockPath, "utf8"), `${lockContents}\n`);
  assert.equal(calls.some((call) => call.type === "tool"), false);
  assert.equal(readExecutionRecords(directory).at(-1).outcome, "rejected");
});

test("pre-restore backup runs under the Agent's held restore lock only when it owns that lock", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-execution-held-lock-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const lockPath = path.join(directory, "backup-execution.lock");
  const restoreId = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const lockContents = `${JSON.stringify({ runId: restoreId, pid: 1234, acquiredAtUtc: "2026-12-02T00:00:00.000Z", operation: "restore", archive: "a", target: "fyp_db" })}\n`;
  fs.writeFileSync(lockPath, lockContents, { flag: "wx" });

  const wrong = makeMockedBackupOptions(directory);
  wrong.options.heldLock = "11111111-2222-4333-8444-555555555555";
  await assert.rejects(performBackup(wrong.options), /not held by this restore/);
  assert.equal(wrong.calls.some((call) => call.type === "tool"), false);

  const held = makeMockedBackupOptions(directory);
  held.options.heldLock = restoreId;
  await performBackup(held.options);
  assert.equal(readExecutionRecords(directory).at(-1).outcome, "succeeded");
  assert.equal(fs.readFileSync(lockPath, "utf8"), lockContents, "the Agent's lock is left in place, unchanged");
});

test("atomic lock rejects concurrent owners and release is restricted to its run id and PID", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-execution-lock-ownership-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const lockPath = path.join(directory, "backup-execution.lock");
  const owner = acquireExecutionLock(lockPath, "owner-run", new Date("2026-12-02T00:00:00.000Z"));
  assert.throws(() => acquireExecutionLock(lockPath, "concurrent-run"), /Another or uncertain backup execution holds/);
  assert.throws(() => releaseExecutionLock(lockPath, "other-run"), /not owned by this run/);
  assert.equal(fs.existsSync(lockPath), true);
  releaseExecutionLock(lockPath, owner.runId);
  assert.equal(fs.existsSync(lockPath), false);
});

test("concurrent performBackup calls allow only the lock owner to reach tool execution", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-execution-concurrent-runs-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let allowFirstRun;
  const gate = new Promise((resolve) => { allowFirstRun = resolve; });
  const first = makeMockedBackupOptions(directory);
  first.options.ensureValidationReady = async () => gate;
  const firstRun = performBackup(first.options);
  assert.equal(fs.existsSync(path.join(directory, "backup-execution.lock")), true);
  const second = makeMockedBackupOptions(directory);
  await assert.rejects(performBackup(second.options), /Another or uncertain backup execution holds/);
  assert.equal(second.calls.some((call) => call.type === "tool"), false);
  allowFirstRun();
  await firstRun;
  assert.equal(fs.existsSync(path.join(directory, "backup-execution.lock")), false);
});

test("spawn failure, nonzero dump exit, and termination signal are recorded without tool output", async (t) => {
  for (const scenario of ["spawn", "exit", "signal"]) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `fyp-execution-${scenario}-`));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const { options } = makeMockedBackupOptions(directory);
    options.runTool = (executable, args, runOptions = {}) => {
      if (executable === "mongodump" && args[0] === "--version") return "mongodump version: mocked";
      if (executable === "mongodump") {
        if (scenario === "spawn") {
          runOptions.onProcess({ phase: "spawn", processCreated: false, spawnErrorCode: "ENOENT" });
          throw new Error("mongodump could not be started (ENOENT). mongodb+srv://secret:password@host/fyp_db");
        }
        runOptions.onProcess({ phase: "started", processCreated: true, pid: 6789 });
        runOptions.onProcess({ phase: "exit", processCreated: true, pid: 6789, exitCode: scenario === "signal" ? null : 7, signal: scenario === "signal" ? "SIGTERM" : null, spawnErrorCode: null });
        throw new Error(`${scenario === "signal" ? "mongodump terminated by signal SIGTERM." : "mongodump failed with exit code 7."} mongodb+srv://secret:password@host/fyp_db`);
      }
      throw new Error("Unexpected tool call.");
    };
    await assert.rejects(performBackup(options), (error) => {
      assert.doesNotMatch(error.message, /secret|password|mongodb\+srv/);
      return true;
    });
    const records = readExecutionRecords(directory);
    const final = records.at(-1);
    assert.equal(final.outcome, "failed");
    assert.equal(final.stage, "source database dump");
    assert.equal(final.failureDiagnostic, null);
    if (scenario === "spawn") {
      assert.equal(final.mongodumpProcessCreated, false);
      assert.equal(final.mongodumpSpawnError, "ENOENT");
    } else {
      assert.equal(final.mongodumpProcessCreated, true);
      assert.equal(final.mongodumpPid, 6789);
      if (scenario === "signal") assert.equal(final.mongodumpSignal, "SIGTERM");
      else assert.equal(final.mongodumpExitCode, 7);
    }
    assert.equal(fs.existsSync(path.join(directory, "backup-execution.lock")), false);
    assert.equal(fs.readdirSync(directory).some((name) => name.endsWith(".archive.gz.json")), false);
  }
});

test("nonzero process stderr is sanitized, useful, bounded, and never logged raw", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-execution-stderr-diagnostic-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const rawSecrets = [
    "synthetic-user", "synthetic-password", "query-password", "synthetic-token",
    "synthetic-api-key", "authMechanism=SCRAM-SHA-256", "STDOUT-SHOULD-NOT-PERSIST"
  ];
  const stderrText = [
    "connection failed while authenticating",
    "mongodb+srv://synthetic-user:synthetic-password@cluster.example.test/fyp_db?authMechanism=SCRAM-SHA-256&password=query-password",
    "username=synthetic-user password=synthetic-password token=synthetic-token api_key=synthetic-api-key",
    "--authMechanism SCRAM-SHA-256",
    `detail=${"x".repeat(1800)}`
  ].join("\n");
  let capturedError;
  const { options } = makeMockedBackupOptions(directory);
  options.runTool = (executable, args, runOptions = {}) => {
    if (executable === "mongodump" && args[0] === "--version") return "mongodump version: 100.20.1";
    if (executable === "mongodump") {
      return run(executable, args, {
        ...runOptions,
        spawnProcess: () => {
          const child = new EventEmitter();
          child.pid = 8123;
          child.exitCode = null;
          child.killed = false;
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.kill = () => { child.killed = true; return true; };
          setImmediate(() => {
            child.emit("spawn");
            child.stdout.end("STDOUT-SHOULD-NOT-PERSIST");
            child.stderr.end(stderrText);
            child.exitCode = 2;
            child.emit("close", 2, null);
          });
          return child;
        }
      });
    }
    throw new Error("Unexpected tool invocation in synthetic failure test.");
  };

  await assert.rejects(performBackup(options), (error) => {
    capturedError = error;
    assert.match(error.message, /connection failed while authenticating/);
    assert.match(error.message, /exit code 2/);
    for (const secret of rawSecrets) assert.equal(error.message.includes(secret), false);
    return true;
  });

  const records = readExecutionRecords(directory);
  const failed = records.at(-1);
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.mongodumpExitCode, 2);
  assert.equal(failed.mongodumpPid, 8123);
  assert.ok(failed.failureDiagnostic.length > 0);
  assert.ok(failed.failureDiagnostic.length <= 1000);
  assert.match(failed.failureDiagnostic, /connection failed while authenticating/);
  for (const secret of rawSecrets) {
    assert.equal(failed.failureDiagnostic.includes(secret), false);
  }

  const serialized = fs.readFileSync(path.join(directory, "backup-execution.jsonl"), "utf8");
  for (const secret of rawSecrets) assert.equal(serialized.includes(secret), false);
  assert.equal(Object.keys(capturedError).includes("stderrText"), false);
  assert.equal(fs.existsSync(path.join(directory, "backup-execution.lock")), false);
  assert.equal(fs.readdirSync(directory).some((name) => name.endsWith(".inprogress")), false);
});

test("successful tool version output is normalized instead of persisting raw process output", async () => {
  const output = await run("mongodump", ["--version"], {
    spawnProcess: () => {
      const child = new EventEmitter();
      child.pid = 8124;
      child.exitCode = null;
      child.killed = false;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { child.killed = true; return true; };
      setImmediate(() => {
        child.emit("spawn");
        child.stdout.end("mongodump version: 100.20.1\nusername=synthetic-user\n");
        child.stderr.end("password=synthetic-password token=synthetic-token\n");
        child.exitCode = 0;
        child.emit("close", 0, null);
      });
      return child;
    }
  });
  assert.equal(output, "mongodump version: 100.20.1");
  assert.doesNotMatch(output, /synthetic-user|synthetic-password|synthetic-token/);
});

test("real process helper reports spawn failure safely without exposing command arguments", async () => {
  await assert.rejects(run("Z:\\missing-mongodump-test.exe", ["mongodb://secret:password@host/db"]), /could not be started/);
});

test("missing archive and gzip failure are logged as failed and never verified or retained", async (t) => {
  for (const scenario of ["missing", "gzip"]) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `fyp-execution-${scenario}-archive-`));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const { options } = makeMockedBackupOptions(directory);
    let retentionCalls = 0;
    options.retention = async () => { retentionCalls += 1; return 0; };
    const originalRun = options.runTool;
    options.runTool = (executable, args, runOptions) => {
      if (executable === "mongodump" && args[0] !== "--version" && scenario === "missing") {
        runOptions.onProcess({ phase: "started", processCreated: true, pid: 7777 });
        runOptions.onProcess({ phase: "exit", processCreated: true, pid: 7777, exitCode: 0, signal: null, spawnErrorCode: null });
        return "";
      }
      if (executable === "mongodump" && args[0] !== "--version" && scenario === "gzip") {
        const archive = args.find((arg) => arg.startsWith("--archive=")).slice("--archive=".length);
        fs.writeFileSync(archive, Buffer.from("not gzip"));
        runOptions.onProcess({ phase: "started", processCreated: true, pid: 7778 });
        runOptions.onProcess({ phase: "exit", processCreated: true, pid: 7778, exitCode: 0, signal: null, spawnErrorCode: null });
        return "";
      }
      return originalRun(executable, args, runOptions);
    };
    await assert.rejects(performBackup(options));
    const final = readExecutionRecords(directory).at(-1);
    assert.equal(final.outcome, "failed");
    assert.equal(final.stage, scenario === "missing" ? "archive size verification" : "gzip integrity validation");
    assert.equal(final.gzipIntegrity, scenario === "gzip" ? "failed" : "not_run");
    assert.equal(retentionCalls, 0);
    assert.equal(fs.readdirSync(directory).some((name) => name.endsWith(".archive.gz.json")), false);
    if (scenario === "gzip") assert.ok(fs.readdirSync(directory).some((name) => name.endsWith(".archive.gz.inprogress")));
  }
});

test("execution log append failure fails closed and preserves the lock", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-execution-log-write-failure-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, "backup-execution.jsonl"));
  const { options, calls } = makeMockedBackupOptions(directory);
  await assert.rejects(performBackup(options), /could not be durably logged; lock .* was preserved/);
  assert.equal(fs.existsSync(path.join(directory, "backup-execution.lock")), true);
  assert.equal(calls.some((call) => call.type === "tool"), false);
});

function makeVerifiedManifest(filename, timestamp, fileSize) {
  return createManifest({ filename, timestamp, fileSize, toolsVersion: "mongodump mocked version", mongoRestoreToolsVersion: "mongorestore mocked version", validationDatabaseName: createValidationDatabaseName({ now: 1234, randomHex: "abcdef123456" }), validationCleanupStatus: "passed", status: "completed", validationStatus: "passed" });
}

function makeMockedBackupOptions(directory, { payload = "MongoDB archive fixture", validator = () => {}, restoreVersion = "mongorestore version: mocked", cleanup = async () => {}, retention = async () => 0 } = {}) {
  const calls = [];
  return {
    options: {
      backupDir: directory,
      uri: "mongodb+srv://source.example.invalid/fyp_db",
      restoreUri: "mongodb://127.0.0.1:27019/?directConnection=true",
      now: new Date("2026-12-02T01:00:00.000Z"),
      makeConfig(uri) {
        calls.push({ type: "config", uri });
        return { directory: "mock-config", configPath: "mock-config.yml" };
      },
      removeConfig() {},
      cleanupDatabase(uri, name) { calls.push({ type: "cleanup", uri, name }); return cleanup(uri, name); },
      ensureValidationReady(uri) { calls.push({ type: "readiness", uri }); },
      retention,
      logger() {},
      runTool(executable, args, runOptions = {}) {
        calls.push({ type: "tool", executable, args });
        if (executable === "mongodump" && args[0] === "--version") return "mongodump version: mocked";
        if (executable === "mongodump") {
          runOptions.onProcess?.({ phase: "started", processCreated: true, pid: 12345 });
          const archive = args.find((arg) => arg.startsWith("--archive=")).slice("--archive=".length);
          fs.writeFileSync(archive, zlib.gzipSync(Buffer.from(payload)));
          runOptions.onProcess?.({ phase: "exit", processCreated: true, pid: 12345, exitCode: 0, signal: null, spawnErrorCode: null });
          return "";
        }
        if (executable === "mongorestore" && args[0] === "--version") {
          if (restoreVersion instanceof Error) throw restoreVersion;
          return restoreVersion;
        }
        if (executable === "mongorestore") return validator({ args, calls });
        throw new Error("Unexpected mock tool invocation.");
      }
    },
    calls
  };
}

function readExecutionRecords(directory) {
  const logPath = path.join(directory, "backup-execution.jsonl");
  return fs.readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function writeValidExistingBackup(directory) {
  const names = createBackupNames(new Date("2026-11-30T18:15:00.000Z"));
  const archivePath = path.join(directory, names.filename);
  const bytes = zlib.gzipSync(Buffer.from("mock MongoDB archive fixture"));
  fs.writeFileSync(archivePath, bytes);
  const manifest = makeVerifiedManifest(names.filename, names.timestamp, bytes.length);
  const manifestPath = `${archivePath}.json`;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return { archivePath, manifestPath, bytes, manifestText: JSON.stringify(manifest) };
}

test("gzip-valid archive rejected by full restore stays unverified even if dry-run could pass", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-invalid-mongo-archive-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const existing = writeValidExistingBackup(directory);
  let retentionCalls = 0;
  const { options, calls } = makeMockedBackupOptions(directory, {
    payload: "gzip is valid, but these bytes are not a MongoDB archive",
    validator: ({ args }) => {
      const archive = args.find((arg) => arg.startsWith("--archive=")).slice("--archive=".length);
      const decodedPayload = zlib.gunzipSync(fs.readFileSync(archive)).toString("utf8");
      if (!decodedPayload.includes("MongoDB archive fixture")) {
        throw new Error("mongorestore failed with exit code 2.");
      }
    },
    retention: async () => { retentionCalls += 1; return 0; }
  });

  await assert.rejects(performBackup(options), /MongoDB archive validation failed or is unavailable.*UNVERIFIED; retention was skipped/);
  const archivePath = path.join(directory, "fyp_db_backup_2026-12-02_090000.archive.gz");
  const manifest = JSON.parse(fs.readFileSync(`${archivePath}.json`, "utf8"));
  assert.equal(manifest.backupStatus, "unverified");
  assert.equal(manifest.validationStatus, "failed");
  assert.equal(manifest.validationMethod, "gzip_decompression_crc_and_isolated_full_restore");
  assert.equal(retentionCalls, 0);
  assert.deepEqual(fs.readFileSync(existing.archivePath), existing.bytes);
  assert.equal(fs.readFileSync(existing.manifestPath, "utf8"), existing.manifestText);
  const validatorCall = calls.find((call) => call.type === "tool" && call.executable === "mongorestore" && call.args[0] !== "--version");
  assert.ok(!validatorCall.args.includes("--dryRun"));
  assert.ok(validatorCall.args.includes("--stopOnError"));
  assert.ok(!validatorCall.args.some((arg) => arg === "--drop"));
  assert.ok(validatorCall.args.some((arg) => arg === "--nsInclude=fyp_db.*"));
  assert.ok(validatorCall.args.some((arg) => arg === `--nsTo=${manifest.validationDatabaseName}.*`));
  assert.equal(isValidationDatabaseName(manifest.validationDatabaseName), true);
  assert.equal(calls.find((call) => call.type === "config" && call.uri === options.restoreUri) !== undefined, true);
});

test("missing mongorestore tool marks the backup unverified and preserves existing sets", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-missing-mongorestore-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const existing = writeValidExistingBackup(directory);
  let retentionCalls = 0;
  const { options } = makeMockedBackupOptions(directory, {
    restoreVersion: new Error("mongorestore could not be started (ENOENT)."),
    retention: async () => { retentionCalls += 1; return 0; }
  });

  await assert.rejects(performBackup(options), /MongoDB archive validation failed or is unavailable.*UNVERIFIED; retention was skipped/);
  const archivePath = path.join(directory, "fyp_db_backup_2026-12-02_090000.archive.gz");
  assert.equal(JSON.parse(fs.readFileSync(`${archivePath}.json`, "utf8")).validationStatus, "unavailable");
  assert.deepEqual(fs.readFileSync(existing.archivePath), existing.bytes);
  assert.equal(fs.readFileSync(existing.manifestPath, "utf8"), existing.manifestText);
  assert.equal(retentionCalls, 0);
});

test("MongoDB archive validation error marks backup unverified and skips pruning", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-mongorestore-failure-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const existing = writeValidExistingBackup(directory);
  let retentionCalls = 0;
  const { options } = makeMockedBackupOptions(directory, {
    validator: () => { throw new Error("mongorestore failed with exit code 1."); },
    retention: async () => { retentionCalls += 1; return 0; }
  });

  await assert.rejects(performBackup(options), /MongoDB archive validation failed or is unavailable.*UNVERIFIED; retention was skipped/);
  assert.equal(retentionCalls, 0);
  assert.deepEqual(fs.readFileSync(existing.archivePath), existing.bytes);
  assert.equal(fs.readFileSync(existing.manifestPath, "utf8"), existing.manifestText);
});

test("retention runs only after MongoDB archive validation succeeds", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-retention-after-validation-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let retentionCalls = 0;
  const { options } = makeMockedBackupOptions(directory, {
    retention: async (backupDir, keep) => {
      retentionCalls += 1;
      assert.equal(backupDir, directory);
      assert.equal(keep, 7);
      const archivePath = path.join(directory, "fyp_db_backup_2026-12-02_090000.archive.gz");
      const manifest = JSON.parse(fs.readFileSync(`${archivePath}.json`, "utf8"));
      assert.equal(manifest.backupStatus, "completed");
      assert.equal(manifest.validationStatus, "passed");
      assert.equal(manifest.validationMethod, "gzip_decompression_crc_and_isolated_full_restore");
      return 0;
    }
  });

  await performBackup(options);
  assert.equal(retentionCalls, 1);
});

test("successful backup leaves existing partial archive and temporary manifest diagnostics untouched", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-preserve-diagnostics-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const stalePartial = path.join(directory, "older.archive.gz.inprogress");
  const staleManifestTemp = path.join(directory, "older.archive.gz.json.tmp");
  fs.writeFileSync(stalePartial, "manual-review-partial");
  fs.writeFileSync(staleManifestTemp, "manual-review-manifest");
  const { options } = makeMockedBackupOptions(directory);

  await performBackup(options);

  assert.equal(fs.readFileSync(stalePartial, "utf8"), "manual-review-partial");
  assert.equal(fs.readFileSync(staleManifestTemp, "utf8"), "manual-review-manifest");
});

test("full restore uses only the separate URI, remaps to a unique database, cleans it, then retains", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-isolated-restore-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sequence = [];
  const { options, calls } = makeMockedBackupOptions(directory, {
    validator: ({ args }) => {
      sequence.push("restore");
      assert.ok(args.includes("--stopOnError"));
      assert.ok(args.includes("--nsFrom=fyp_db.*"));
      assert.ok(args.some((arg) => arg.startsWith("--nsTo=fyp_validation_")));
      assert.ok(!args.some((arg) => arg === "--drop" || arg === "--dryRun"));
    },
    cleanup: async (uri, name) => {
      sequence.push("cleanup");
      assert.equal(uri, options.restoreUri);
      assert.ok(isValidationDatabaseName(name));
    },
    retention: async () => { sequence.push("retention"); return 0; }
  });
  await performBackup(options);
  assert.deepEqual(sequence, ["restore", "cleanup", "retention"]);
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "fyp_db_backup_2026-12-02_090000.archive.gz.json"), "utf8"));
  assert.equal(manifest.backupStatus, "completed");
  assert.equal(manifest.validationStatus, "passed");
  assert.equal(manifest.validationCleanupStatus, "passed");
  assert.equal(manifest.mongoRestoreToolsVersion, "mongorestore version: mocked");
  assert.ok(calls.some((call) => call.type === "config" && call.uri === options.restoreUri));
  assert.ok(!calls.some((call) => call.type === "config" && call.uri === options.uri && call.type === "config" && call.uri.includes("disposable")));
});

test("restore failure after gzip success and cleanup preserves verified prior set and skips retention", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-restore-partial-failure-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const existing = writeValidExistingBackup(directory);
  let retentionCalls = 0;
  let cleanupCalls = 0;
  const { options } = makeMockedBackupOptions(directory, {
    validator: () => { throw new Error("restore failed; mongodb+srv://secret:password@host.example/db"); },
    cleanup: async () => { cleanupCalls += 1; },
    retention: async () => { retentionCalls += 1; return 0; }
  });
  await assert.rejects(performBackup(options), (error) => {
    assert.match(error.message, /UNVERIFIED; retention was skipped/);
    assert.doesNotMatch(error.message, /secret|password|mongodb\+srv/);
    return true;
  });
  const current = JSON.parse(fs.readFileSync(path.join(directory, "fyp_db_backup_2026-12-02_090000.archive.gz.json"), "utf8"));
  assert.equal(current.backupStatus, "unverified");
  assert.equal(current.validationStatus, "failed");
  assert.equal(current.validationCleanupStatus, "passed");
  assert.equal(cleanupCalls, 1);
  assert.equal(retentionCalls, 0);
  assert.deepEqual(fs.readFileSync(existing.archivePath), existing.bytes);
  assert.equal(fs.readFileSync(existing.manifestPath, "utf8"), existing.manifestText);
});

test("cleanup failure leaves archive unverified, skips retention, and identifies only the temp database", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-cleanup-failure-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let retentionCalls = 0;
  const { options } = makeMockedBackupOptions(directory, {
    cleanup: async () => { throw new Error("mongodb+srv://secret:password@host.example/db cleanup failed"); },
    retention: async () => { retentionCalls += 1; return 0; }
  });
  await assert.rejects(performBackup(options), (error) => {
    assert.match(error.message, /validation database cleanup failed/);
    assert.match(error.message, /fyp_validation_[a-z0-9]+_[a-f0-9]{12}/);
    assert.doesNotMatch(error.message, /secret|password|mongodb\+srv/);
    return true;
  });
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "fyp_db_backup_2026-12-02_090000.archive.gz.json"), "utf8"));
  assert.equal(manifest.backupStatus, "unverified");
  assert.equal(manifest.validationStatus, "cleanup_failed");
  assert.equal(manifest.validationCleanupStatus, "failed");
  assert.equal(retentionCalls, 0);
});

test("missing or unsafe restore URI fails closed without running restore or retention", async (t) => {
  for (const restoreUri of [undefined, "mongodb+srv://source.example.invalid/fyp_db"]) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-unsafe-uri-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    let retentionCalls = 0;
    const { options, calls } = makeMockedBackupOptions(directory, { retention: async () => { retentionCalls += 1; return 0; } });
    options.restoreUri = restoreUri;
    await assert.rejects(performBackup(options), /MONGODB_RESTORE_URI is required|must not be identical|local validation URI|UNVERIFIED; retention was skipped/);
    assert.equal(calls.some((call) => call.type === "tool" && call.executable === "mongorestore" && !call.args.includes("--version")), false);
    assert.equal(retentionCalls, 0);
  }
});

test("unavailable validation cluster after restore begins still triggers exact-database cleanup", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-cluster-unavailable-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let cleanupCalls = 0;
  const { options, calls } = makeMockedBackupOptions(directory, {
    validator: () => { throw new Error("validation cluster unavailable"); },
    cleanup: async (uri, name) => { cleanupCalls += 1; assert.equal(uri, options.restoreUri); assert.ok(isValidationDatabaseName(name)); }
  });
  await assert.rejects(performBackup(options), /UNVERIFIED; retention was skipped/);
  assert.equal(cleanupCalls, 1);
  assert.equal(calls.some((call) => call.type === "cleanup" && call.name === "fyp_db"), false);
});

test("validation restore arguments reject unsafe temp databases and use namespace remapping", () => {
  const name = createValidationDatabaseName({ now: 1, randomHex: "001122aabbcc" });
  assert.ok(name.length <= 38);
  assert.deepEqual(buildValidationRestoreArgs("fixture.archive.gz", name), [
    "--gzip", "--archive=fixture.archive.gz", "--stopOnError", "--nsInclude=fyp_db.*",
    "--nsFrom=fyp_db.*", `--nsTo=${name}.*`
  ]);
  assert.throws(() => buildValidationRestoreArgs("fixture.archive.gz", "fyp_db"), /invalid/);
});
