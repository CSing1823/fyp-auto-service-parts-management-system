"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { BSON } = require("mongoose").mongo;
const {
  DRILL_DATABASE, HISTORY_LOG_NAME, parseArgs, readArchiveInventory, assertNamespaceArgs,
  buildProductionRestoreArgs, compareCounts, runRestoreAtlas
} = require("../scripts/restore-atlas");
const { listValidBackups } = require("../scripts/backup-database");

const FAKE_URI = "mongodb://atlasUser:SuperSecretPassw0rd@cluster0.example.mongodb.net/fyp_db";
const ARCHIVE = "fyp_db_backup_2026-12-07_012045.archive.gz";
const COLLECTIONS = { Customers: 3, "Vehicles&Services": 2, staffSessions: 0 };

function buildArchive(collections, db = "fyp_db") {
  const terminator = Buffer.alloc(4); terminator.writeInt32LE(-1);
  const magic = Buffer.alloc(4); magic.writeUInt32LE(0x8199e26d);
  const parts = [magic, BSON.serialize({ concurrent_collections: 4, version: "0.1", server_version: "8.0", tool_version: "100.20.1" })];
  for (const name of Object.keys(collections)) {
    const indexes = name === "staffSessions" ? [{ v: 2, key: { expiresAt: 1 }, name: "ttl", expireAfterSeconds: 0 }] : [];
    parts.push(BSON.serialize({ db, collection: name, metadata: JSON.stringify({ indexes }), size: 0, type: "collection" }));
  }
  parts.push(terminator);
  for (const [name, count] of Object.entries(collections)) {
    parts.push(BSON.serialize({ db, collection: name, EOF: false, CRC: 0n }));
    for (let i = 0; i < count; i += 1) parts.push(BSON.serialize({ _id: i, value: `doc-${i}` }));
    parts.push(terminator);
    parts.push(BSON.serialize({ db, collection: name, EOF: true, CRC: 0n }));
    parts.push(terminator);
  }
  return zlib.gzipSync(Buffer.concat(parts));
}

function writeVerifiedBackup(dir, filename, { collections = COLLECTIONS, manifestOverrides = {}, logEntry = true, db } = {}) {
  const archivePath = path.join(dir, filename);
  fs.writeFileSync(archivePath, buildArchive(collections, db));
  const size = fs.statSync(archivePath).size;
  const stamp = /_(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})(\d{2})\./.exec(filename);
  fs.writeFileSync(`${archivePath}.json`, JSON.stringify({
    manifestVersion: 1, databaseName: "fyp_db",
    backupTimestamp: `${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}+08:00`,
    timezone: "Asia/Kuala_Lumpur (UTC+08:00)", filename, fileSize: size,
    mongoDatabaseToolsVersion: "mongodump version: 100.20.1", mongoRestoreToolsVersion: "mongorestore version: 100.20.1",
    backupStatus: "completed", validationStatus: "passed",
    validationMethod: "gzip_decompression_crc_and_isolated_full_restore",
    validationDatabaseName: "fyp_validation_mxc3xz0p_4239bf74869e", validationCleanupStatus: "passed",
    ...manifestOverrides
  }));
  if (logEntry) {
    fs.appendFileSync(path.join(dir, "backup-execution.jsonl"), `${JSON.stringify({
      runId: "r", event: "completed", outcome: "succeeded", archivePath, archiveSizeBytes: size
    })}\n`);
  }
  return archivePath;
}

function harness(t, { counts = { ...COLLECTIONS }, extraCounts = {}, backupFails = false, answer, drillCounts } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-atlas-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = { tools: [], dropped: [], inspected: [], prompts: [], backups: 0, configs: 0, removedConfigs: 0 };
  const logs = [];
  const deps = {
    backupDir: dir,
    environment: { MONGODB_URI: FAKE_URI, MONGODB_RESTORE_URI: "mongodb://127.0.0.1:27019" },
    loadEnvironment: () => {},
    runTool: async (executable, args) => {
      calls.tools.push({ executable, args });
      return "2026-12-11T00:00:00.000+0800\t5 document(s) restored successfully. 0 document(s) failed to restore.";
    },
    makeConfig: () => { calls.configs += 1; return { directory: path.join(dir, ".cfg"), configPath: path.join(dir, ".cfg", "mongotools.yml") }; },
    removeConfig: () => { calls.removedConfigs += 1; },
    connectAtlas: async (uri) => {
      assert.equal(uri, FAKE_URI);
      return {
        collectionCounts: async (db) => {
          calls.inspected.push(db);
          const source = db === DRILL_DATABASE && drillCounts ? drillCounts : { ...counts, ...extraCounts };
          return new Map(Object.entries(source));
        },
        dropDrillDatabase: async (db) => { calls.dropped.push(db); },
        close: async () => {}
      };
    },
    performBackup: async () => {
      calls.backups += 1;
      if (backupFails) throw new Error("Backup failed. Failure stage: mongodump.");
      writeVerifiedBackup(dir, "fyp_db_backup_2026-12-11_090000.archive.gz");
    },
    listValidBackups,
    prompt: async (question) => { calls.prompts.push(question); return answer; },
    log: (message) => logs.push(String(message))
  };
  return { dir, deps, calls, logs, history: () => fs.readFileSync(path.join(dir, HISTORY_LOG_NAME), "utf8") };
}

function mongorestoreCalls(calls) {
  return calls.tools.filter((call) => call.executable === "mongorestore");
}

test("parseArgs accepts only a bare backup filename", () => {
  assert.deepEqual(parseArgs([ARCHIVE, "--drill"]), { drill: true, filename: ARCHIVE });
  assert.throws(() => parseArgs([`..\\${ARCHIVE}`]), /no path/);
  assert.throws(() => parseArgs([`D:/FYP/backups/${ARCHIVE}`]), /no path/);
  assert.throws(() => parseArgs(["other.archive.gz"]), /no path/);
  assert.throws(() => parseArgs([ARCHIVE, "--force"]), /Unknown option/);
});

test("readArchiveInventory returns collection names, counts and TTL flags", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-atlas-inv-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = writeVerifiedBackup(dir, ARCHIVE);
  assert.deepEqual(readArchiveInventory(archive), [
    { name: "Customers", count: 3, ttl: false },
    { name: "staffSessions", count: 0, ttl: true },
    { name: "Vehicles&Services", count: 2, ttl: false }
  ]);
});

for (const [label, setup, pattern] of [
  ["unverified manifest", (dir) => writeVerifiedBackup(dir, ARCHIVE, { manifestOverrides: { backupStatus: "unverified", validationStatus: "failed" } }), /non-Verified/],
  ["missing manifest", (dir) => { writeVerifiedBackup(dir, ARCHIVE); fs.rmSync(path.join(dir, `${ARCHIVE}.json`)); }, /no manifest/],
  ["no successful execution record", (dir) => writeVerifiedBackup(dir, ARCHIVE, { logEntry: false }), /backup-execution\.jsonl/],
  ["corrupted gzip", (dir) => {
    writeVerifiedBackup(dir, ARCHIVE);
    const p = path.join(dir, ARCHIVE); const b = fs.readFileSync(p); b[b.length - 6] ^= 0xff; fs.writeFileSync(p, b);
  }, /gzip/],
  ["archive missing", () => {}, /does not exist/],
  ["namespaces outside fyp_db", (dir) => writeVerifiedBackup(dir, ARCHIVE, { db: "fyp_recovery_control" }), /outside fyp_db/]
]) {
  test(`refuses a non-Verified archive: ${label}`, async (t) => {
    for (const drill of [true, false]) {
      const h = harness(t, { answer: `RESTORE fyp_db ${ARCHIVE}` });
      setup(h.dir);
      await assert.rejects(runRestoreAtlas(drill ? [ARCHIVE, "--drill"] : [ARCHIVE], h.deps), pattern);
      assert.equal(h.calls.tools.length, 0, "no Database Tools may run");
      assert.equal(h.calls.backups, 0);
      assert.equal(h.calls.dropped.length, 0);
      assert.equal(h.calls.prompts.length, 0);
      assert.match(h.history(), /"event":"failed"/);
      assert.ok(!fs.existsSync(path.join(h.dir, "atlas-restore.lock")), "lock must be released");
    }
  });
}

test("drill maps fyp_db.* into fyp_db_restore_drill.* and verifies counts", async (t) => {
  const h = harness(t);
  writeVerifiedBackup(h.dir, ARCHIVE);
  const result = await runRestoreAtlas([ARCHIVE, "--drill"], h.deps);
  assert.equal(result.ok, true);
  assert.equal(result.targetDatabase, DRILL_DATABASE);
  const [restore] = mongorestoreCalls(h.calls);
  assert.ok(restore.args.includes("--drop"));
  assert.ok(restore.args.includes("--nsInclude=fyp_db.*"));
  assert.ok(restore.args.includes("--nsFrom=fyp_db.*"));
  assert.ok(restore.args.includes(`--nsTo=${DRILL_DATABASE}.*`));
  assert.ok(restore.args.includes("--config"), "credentials go through the temporary config file");
  assert.ok(!restore.args.some((arg) => /mongodb(\+srv)?:\/\//.test(arg)), "no URI on the command line");
  assert.deepEqual(h.calls.dropped, [DRILL_DATABASE]);
  assert.deepEqual(h.calls.inspected, [DRILL_DATABASE]);
  assert.equal(h.calls.backups, 0, "drill does not need a pre-restore backup");
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.calls.removedConfigs, 1);
  assert.match(h.history(), /"event":"completed"/);
  assert.ok(!h.history().includes("SuperSecretPassw0rd") && !h.history().includes("mongodb://"));
  assert.ok(!h.logs.join("\n").includes("SuperSecretPassw0rd"));
});

test("drill fails verification on a count mismatch or extra collection", async (t) => {
  const mismatch = harness(t, { drillCounts: { ...COLLECTIONS, Customers: 2 } });
  writeVerifiedBackup(mismatch.dir, ARCHIVE);
  await assert.rejects(runRestoreAtlas([ARCHIVE, "--drill"], mismatch.deps), /Count verification failed/);

  const extra = harness(t, { drillCounts: { ...COLLECTIONS, leftover: 1 } });
  writeVerifiedBackup(extra.dir, ARCHIVE);
  await assert.rejects(runRestoreAtlas([ARCHIVE, "--drill"], extra.deps), /Count verification failed/);
});

test("production aborts when the pre-restore backup fails", async (t) => {
  const h = harness(t, { backupFails: true, answer: `RESTORE fyp_db ${ARCHIVE}` });
  writeVerifiedBackup(h.dir, ARCHIVE);
  await assert.rejects(runRestoreAtlas([ARCHIVE], h.deps), /Pre-restore backup failed; nothing was restored/);
  assert.equal(h.calls.backups, 1);
  assert.equal(mongorestoreCalls(h.calls).length, 0);
  assert.equal(h.calls.prompts.length, 0, "operator is never asked after a failed backup");
  assert.equal(h.calls.inspected.length, 0);
});

test("production aborts when the pre-restore backup produces no Verified archive", async (t) => {
  const h = harness(t, { answer: `RESTORE fyp_db ${ARCHIVE}` });
  h.deps.performBackup = async () => {}; // claims success but writes nothing
  writeVerifiedBackup(h.dir, ARCHIVE);
  await assert.rejects(runRestoreAtlas([ARCHIVE], h.deps), /exactly one new Verified archive/);
  assert.equal(mongorestoreCalls(h.calls).length, 0);
});

test("production aborts on a wrong confirmation phrase", async (t) => {
  for (const answer of ["RESTORE fyp_db", `restore fyp_db ${ARCHIVE}`, `RESTORE fyp_db ${ARCHIVE} `, "yes", ""]) {
    const h = harness(t, { answer });
    writeVerifiedBackup(h.dir, ARCHIVE);
    await assert.rejects(runRestoreAtlas([ARCHIVE], h.deps), /Confirmation phrase did not match/);
    assert.equal(h.calls.backups, 1, "backup runs before the confirmation");
    assert.equal(mongorestoreCalls(h.calls).length, 0);
    assert.match(h.history(), /"event":"confirmation_rejected"/);
  }
});

test("production restores only the archive's fyp_db collections and touches no other database", async (t) => {
  const h = harness(t, { answer: `RESTORE fyp_db ${ARCHIVE}`, extraCounts: { newerCollection: 4 } });
  writeVerifiedBackup(h.dir, ARCHIVE);
  const result = await runRestoreAtlas([ARCHIVE], h.deps);
  assert.equal(result.ok, true);
  assert.equal(result.preRestoreBackup, "fyp_db_backup_2026-12-11_090000.archive.gz");
  assert.match(h.calls.prompts[0], new RegExp(`RESTORE fyp_db ${ARCHIVE.replace(/\./g, "\\.")}`));

  const restores = mongorestoreCalls(h.calls);
  assert.equal(restores.length, 1);
  const nsArgs = restores[0].args.filter((arg) => arg.startsWith("--ns"));
  assert.deepEqual(nsArgs.sort(), [
    "--nsInclude=fyp_db.Customers", "--nsInclude=fyp_db.Vehicles&Services", "--nsInclude=fyp_db.staffSessions"
  ].sort());
  assert.ok(restores[0].args.includes("--drop"));
  assert.ok(!restores[0].args.join(" ").includes("fyp_recovery_control"));
  assert.deepEqual(h.calls.dropped, [], "no database is dropped in production mode");
  assert.deepEqual(h.calls.inspected, ["fyp_db"]);
  assert.match(h.logs.join("\n"), /Collections not in the archive: newerCollection/);
  assert.ok(!h.history().includes("SuperSecretPassw0rd"));
});

test("assertNamespaceArgs rejects any namespace outside the allowed database", () => {
  assert.throws(() => assertNamespaceArgs(["--nsInclude=fyp_recovery_control.*"], "fyp_db"), /outside the allowed database/);
  assert.throws(() => assertNamespaceArgs(["--nsInclude=fyp_db.*", "--nsFrom=fyp_db.*", "--nsTo=admin.*"], DRILL_DATABASE), /outside/);
  assert.throws(() => assertNamespaceArgs(["--nsInclude=fyp_db.x", "--nsTo=fyp_db.y"], "fyp_db"), /must not remap/);
  assert.doesNotThrow(() => assertNamespaceArgs(buildProductionRestoreArgs("c", "a", [{ name: "a*b" }]), "fyp_db"));
});

test("compareCounts tolerates TTL expiry but not other shortfalls", () => {
  const expected = [{ name: "a", count: 2, ttl: true }, { name: "b", count: 1, ttl: false }];
  assert.equal(compareCounts(expected, new Map([["a", 1], ["b", 1]]), { exactCollectionSet: true }).ok, true);
  assert.equal(compareCounts(expected, new Map([["a", 2], ["b", 0]]), { exactCollectionSet: true }).ok, false);
  assert.equal(compareCounts(expected, new Map([["a", 2]]), { exactCollectionSet: true }).ok, false);
});
