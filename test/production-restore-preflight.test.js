"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { gzipSync } = require("node:zlib");
const { createHash } = require("node:crypto");
const { BSON } = require("mongoose").mongo;
const { createBackupNames, createManifest, createValidationDatabaseName } = require("../scripts/backup-lib");
const {
  classifyCollection, digestDocuments, digestCollection, inspectDatabase, buildRecoveryPlan,
  verifyArchiveFile, preflightProductionArchive
} = require("../scripts/production-restore-preflight");

const idIndex = { v: 2, name: "_id_", key: { _id: 1 } };
const STAGING_URI = "mongodb://127.0.0.1:27019/?directConnection=true";
const SOURCE_URI = "mongodb+srv://example.invalid/fyp_db";

function fakeDatabase(fixtures, databaseName = "fyp_db") {
  return {
    databaseName,
    runCursorCommand(command) {
      assert.deepEqual(command, { listCollections: 1 });
      return { async toArray() {
        return Object.entries(fixtures).map(([name, { options, type = "collection" }]) => ({ name, options, type }));
      } };
    },
    collection(name) {
      const { docs = [], indexes = [idIndex], unreadable } = fixtures[name];
      if (unreadable) throw new Error("Unexpected read of a protected archive collection.");
      return {
        listIndexes: () => ({ async toArray() { return [...indexes]; } }),
        find(filter, options) {
          assert.deepEqual(filter, {});
          assert.deepEqual(options, { raw: true, collation: { locale: "simple" } });
          return { sort(spec) {
            assert.deepEqual(spec, { _id: 1 });
            return {
              async *[Symbol.asyncIterator]() { for (const doc of docs) yield BSON.serialize(doc); },
              async close() {}
            };
          } };
        }
      };
    }
  };
}

function fixtureArchive(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-production-preflight-"));
  t.after(() => {
    assert.equal(path.dirname(directory), os.tmpdir());
    for (const filename of fs.readdirSync(directory)) {
      const target = path.join(directory, filename);
      assert.ok(fs.lstatSync(target).isFile(), `Temporary staging artifacts should already be closed: ${filename}`);
      fs.unlinkSync(target);
    }
    fs.rmdirSync(directory);
  });
  const names = createBackupNames(new Date("2026-12-03T13:00:00Z"));
  const { filename, timestamp } = names;
  const archivePath = path.join(directory, filename);
  const bytes = gzipSync("synthetic archive bytes; staging is mocked");
  fs.writeFileSync(archivePath, bytes);
  const manifest = createManifest({
    filename, timestamp, fileSize: bytes.length, toolsVersion: "synthetic", mongoRestoreToolsVersion: "synthetic",
    status: "completed", validationStatus: "passed", validationCleanupStatus: "passed",
    validationDatabaseName: createValidationDatabaseName()
  });
  fs.writeFileSync(`${archivePath}.json`, JSON.stringify(manifest));
  return { directory, archivePath, bytes, manifest };
}

test("archive verification requires exact Verified evidence, GZIP integrity, and the configured directory", async (t) => {
  const { directory, archivePath, bytes, manifest } = fixtureArchive(t);
  const options = { archivePath, backupDirectory: directory };
  assert.deepEqual(await verifyArchiveFile(options), {
    filename: manifest.filename, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex")
  });
  await assert.rejects(verifyArchiveFile({ ...options, backupDirectory: os.tmpdir() }), /direct file/);
  fs.writeFileSync(`${archivePath}.json`, JSON.stringify({ ...manifest, validationStatus: "failed" }));
  await assert.rejects(verifyArchiveFile(options), /Verified/);
  fs.writeFileSync(`${archivePath}.json`, JSON.stringify(manifest));
  fs.writeFileSync(archivePath, Buffer.alloc(bytes.length, 1));
  await assert.rejects(verifyArchiveFile(options), /header|invalid|gzip/i);
});

test("BSON digests preserve exact numeric types and ordered embedded fields", async () => {
  const key = new BSON.ObjectId("5fbcded7d47b782a8064c101");
  const longs = [{ _id: key, amount: BSON.Long.fromNumber(7), data: { a: "x", b: "y" } }];
  const indexed = await digestCollection(fakeDatabase({ Customers: { docs: longs } }).collection("Customers"));
  assert.deepEqual(indexed, await digestDocuments(longs));
  assert.equal(indexed.count, 1);
  assert.notEqual(indexed.digest, (await digestDocuments([{ ...longs[0], amount: new BSON.Int32(7) }])).digest);
  assert.notEqual(indexed.digest, (await digestDocuments([{ ...longs[0], data: { b: "y", a: "x" } }])).digest);
});

test("planning treats absent, empty, excluded security, and legacy collections explicitly", async () => {
  const archive = { filename: "synthetic", sha256: "a".repeat(64), size: 1 };
  const staging = fakeDatabase({
    Customers: { docs: [{ _id: "customer" }] }, customers: { unreadable: true },
    InventoryUsage: {}, staffUsers: { unreadable: true }, staffSessions: { unreadable: true }
  });
  const destination = fakeDatabase({ Customers: {}, InventoryUsage: {}, customerEnquiries: {} });
  const plan = buildRecoveryPlan({
    archive, stagingInventory: await inspectDatabase(staging, { mode: "archive" }),
    destinationInventory: await inspectDatabase(destination)
  });
  assert.deepEqual(plan.entries.map(({ name, action, count }) => [name, action, count]), [
    ["Customers", "replace", 1], ["Vehicles&Services", "preserve-absent", undefined],
    ["customerEnquiries", "preserve-absent", undefined], ["InventoryUsage", "replace", 0]
  ]);
  assert.deepEqual(plan.excludedArchiveCollections, [
    { name: "customers", classification: "legacy" },
    { name: "staffSessions", classification: "temporary" },
    { name: "staffUsers", classification: "preserve" }
  ]);
  assert.equal(classifyCollection("toString"), "unknown");
});

test("preflight blocks unknown collections, legacy-only data, and unsupported production schemas", async () => {
  const destinationInventory = await inspectDatabase(fakeDatabase({ Customers: {} }));
  const inspect = (fixtures) => inspectDatabase(fakeDatabase(fixtures), { mode: "archive" });
  const unknown = await inspect({ Customers: {}, abandonedTable: { unreadable: true } });
  assert.throws(() => buildRecoveryPlan({ stagingInventory: unknown, destinationInventory }), /unknown/);
  const legacyOnly = await inspect({ customers: {}, Customers: {} });
  assert.throws(() => buildRecoveryPlan({ stagingInventory: legacyOnly, destinationInventory }), /legacy/);
  const differentIndexes = await inspect({ Customers: { indexes: [idIndex, { name: "name_1", key: { name: 1 } }] } });
  assert.throws(() => buildRecoveryPlan({ stagingInventory: differentIndexes, destinationInventory }), /incompatible/);
  await assert.rejects(inspect({ Customers: { type: "view" } }), /collection type/);
  await assert.rejects(inspect({ Customers: { indexes: [idIndex, { name: "ttl", key: { timestamp: 1 }, expireAfterSeconds: 1 }] } }),
    /Unsupported/);
});

test("preflight stages a protected copy on the fixed local URI and rejects subsequent stage changes", async (t) => {
  const { directory, archivePath, bytes } = fixtureArchive(t);
  const customers = { docs: [{ _id: "test" }] };
  let closed = false;
  const options = {
    archivePath, backupDirectory: directory, sourceUri: SOURCE_URI, stagingUri: STAGING_URI,
    destinationDb: fakeDatabase({ Customers: {} }),
    async stageArchive({ archivePath: copy, stagingUri }) {
      assert.notEqual(copy, archivePath);
      assert.equal(stagingUri, STAGING_URI);
      assert.deepEqual(fs.readFileSync(copy), bytes);
      return { db: fakeDatabase({ Customers: customers }), async close() { closed = true; } };
    }
  };
  await assert.rejects(preflightProductionArchive({ ...options, stagingUri: "mongodb://example.invalid/fyp_db" }), /local V2/);
  const prepared = await preflightProductionArchive(options);
  try {
    assert.equal(prepared.plan.entries[0].count, 1);
    assert.match(prepared.planDigest, /^[a-f0-9]{64}$/);
    await prepared.revalidateStaging();
    customers.docs.push({ _id: "tampered" });
    await assert.rejects(prepared.revalidateStaging(), /changed/);
  } finally {
    await prepared.close();
  }
  assert.ok(closed);
});
