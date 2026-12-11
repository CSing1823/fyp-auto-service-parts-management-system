"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { BSON, MongoClient } = require("mongoose").mongo;
const {
  DATABASE_NAME, isBackupFilename, validateManifest, validateGzipFile, resolveRestoreUri,
  createValidationDatabaseName, buildValidationRestoreArgs
} = require("./backup-lib");
const {
  run, checkValidationReadiness, cleanupValidationDatabase, verifyValidationDatabaseAbsent
} = require("./backup-database");

const BUSINESS_COLLECTIONS = Object.freeze(["Customers", "Vehicles&Services", "customerEnquiries", "InventoryUsage"]);
const PRESERVED_COLLECTIONS = Object.freeze(["staffUsers", "privilegedStaffAccounts"]);
const TEMPORARY_COLLECTIONS = Object.freeze([
  "staffSessions", "passwordResetOtps", "privilegedAccessChallenges", "privilegedPasswordResetChallenges",
  "privilegedAccessSessions", "privilegedAccessOperationTickets", "localBackupPairingTickets"
]);
const LEGACY_COLLECTIONS = Object.freeze({
  customers: "Customers", oilServiceRecords: "Vehicles&Services", partsUsageLogs: "InventoryUsage"
});
const BSON_READ_OPTIONS = Object.freeze({ promoteValues: false, promoteLongs: false, bsonRegExp: true });
const STAGING_URI = "mongodb://127.0.0.1:27019/?directConnection=true";
const MANIFEST_MAX_BYTES = 65536;
const SUPPORTED_INDEX_OPTIONS = new Set(["v", "name", "key", "unique", "sparse", "hidden", "partialFilterExpression", "collation"]);

function classifyCollection(name) {
  if (BUSINESS_COLLECTIONS.includes(name)) return "business";
  if (PRESERVED_COLLECTIONS.includes(name)) return "preserve";
  if (TEMPORARY_COLLECTIONS.includes(name)) return "temporary";
  if (Object.hasOwn(LEGACY_COLLECTIONS, name)) return "legacy";
  return "unknown";
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function digestDocuments(documents) {
  const digest = createHash("sha256");
  let count = 0;
  for await (const document of documents) {
    // Each serialized document has a BSON length prefix. The stream preserves field order,
    // value types and the caller's document order without a JSON conversion.
    digest.update(BSON.serialize(document));
    count += 1;
  }
  return { count, digest: digest.digest("hex") };
}

async function* orderedDocuments(collection, filter = {}) {
  const cursor = collection.find(filter, { raw: true, collation: { locale: "simple" } }).sort({ _id: 1 });
  try {
    for await (const bytes of cursor) {
      const bson = Buffer.from(bytes);
      const document = BSON.deserialize(bson, BSON_READ_OPTIONS);
      if (!Buffer.from(BSON.serialize(document)).equals(bson)) {
        throw new Error("A document cannot round-trip through the BSON driver without changing its representation.");
      }
      yield document;
    }
  } finally {
    await cursor.close();
  }
}

function digestCollection(collection, { filter } = {}) {
  return digestDocuments(orderedDocuments(collection, filter));
}

function indexOrder(left, right) {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

async function collectionSchema(collection, catalogEntry, { checkSupported }) {
  const options = catalogEntry.options || {};
  const indexes = await collection.listIndexes().toArray();
  if (checkSupported && (Object.keys(options).length > 0 || !indexes.some((index) => index.name === "_id_") ||
      indexes.some((index) =>
        Object.keys(index).some((field) => !SUPPORTED_INDEX_OPTIONS.has(field)) ||
        !Object.values(index.key || {}).length ||
        Object.values(index.key).some((direction) => direction !== 1 && direction !== -1)
      ))) {
    throw Object.assign(new Error(`Unsupported business collection definition or index on ${catalogEntry.name}.`), {
      code: "FYP_RECOVERY_SCHEMA_UNSUPPORTED"
    });
  }
  // MongoDB's index catalog field order is not significant outside the ordered index key itself.
  const canonicalIndexes = indexes.sort(indexOrder).map((index) => Object.fromEntries(
    Object.keys(index).sort().map((field) => [field, index[field]])
  ));
  const schema = { type: catalogEntry.type, options, indexes: canonicalIndexes };
  return { schema, schemaDigest: hash(BSON.serialize(schema)) };
}

async function inspectDatabase(db, { mode = "destination", metadataOnly = false } = {}) {
  if (!["archive", "destination"].includes(mode)) throw new Error("Invalid database inspection mode.");
  if (metadataOnly && mode !== "destination") throw new Error("Metadata-only inspection is restricted to the destination.");
  const inventory = Object.create(null);
  const catalog = await db.runCursorCommand({ listCollections: 1 }).toArray();
  for (const entry of catalog) {
    const { name, type } = entry;
    const classification = classifyCollection(name);
    const summary = { name, type, classification };
    inventory[name] = summary;
    if (classification !== "unknown" && (type !== "collection" ||
        (metadataOnly && (!entry.options || typeof entry.options !== "object" || Array.isArray(entry.options))))) {
      const detail = type !== "collection" ? "Unsupported collection type" : "Unsupported collection metadata";
      throw Object.assign(new Error(`${detail} for ${name}.`), {
        code: "FYP_RECOVERY_SCHEMA_UNSUPPORTED"
      });
    }
    if (classification !== "business" &&
        !(mode === "destination" && (classification === "preserve" || (metadataOnly && classification === "temporary")))) continue;
    const collection = db.collection(name);
    Object.assign(summary, await collectionSchema(collection, entry, { checkSupported: classification === "business" }));
    if (!metadataOnly) Object.assign(summary, await digestCollection(collection));
  }
  return inventory;
}

function buildRecoveryPlan({ archive, stagingInventory, destinationInventory }) {
  for (const inventory of [stagingInventory, destinationInventory]) {
    if (Object.values(inventory).some((entry) => entry.classification === "unknown")) {
      throw new Error("An unknown namespace requires explicit classification before production recovery.");
    }
  }
  for (const [legacy, canonical] of Object.entries(LEGACY_COLLECTIONS)) {
    if (stagingInventory[legacy] && !(stagingInventory[canonical]?.count > 0)) {
      throw new Error(`The archive contains legacy ${legacy} without recovery-ready ${canonical}. Review an offline conversion first.`);
    }
  }

  const entries = BUSINESS_COLLECTIONS.map((name) => {
    const staged = stagingInventory[name];
    const current = destinationInventory[name];
    if (!staged) return { name, action: "preserve-absent", schemaDigest: current?.schemaDigest ?? null };
    if (staged.type !== "collection" || current?.type !== "collection" || !staged.schemaDigest ||
        current.schemaDigest !== staged.schemaDigest) {
      throw new Error(`The archive and destination schemas are incompatible for ${name}.`);
    }
    return { name, action: "replace", count: staged.count, digest: staged.digest, schemaDigest: current.schemaDigest };
  });
  if (!entries.some(({ action }) => action === "replace")) throw new Error("The archive contains no eligible business collections.");

  const excludedArchiveCollections = Object.values(stagingInventory)
    .filter(({ classification }) => classification !== "business")
    .map(({ name, classification }) => ({ name, classification }))
    .sort(indexOrder);
  return { version: 1, database: DATABASE_NAME, archive, entries, excludedArchiveCollections };
}

function regularFile(filename) {
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.size < 1) throw new Error("The archive and manifest must be nonempty regular files.");
  return stat;
}

function sameFileStat(first, second) {
  return first.dev === second.dev && first.ino === second.ino && first.size === second.size &&
    first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs;
}

function resolveArchive(archivePath, backupDirectory) {
  const root = path.resolve(backupDirectory);
  const filename = path.resolve(archivePath);
  if (path.dirname(filename) !== root || !isBackupFilename(path.basename(filename)) ||
      !fs.lstatSync(root).isDirectory()) {
    throw new Error("The archive must be a direct file in its configured backup directory.");
  }
  return filename;
}

async function verifyArchiveFile({ archivePath, backupDirectory }) {
  const absolute = resolveArchive(archivePath, backupDirectory);
  const filename = path.basename(absolute);
  const initialStat = regularFile(absolute);
  const manifestPath = `${absolute}.json`;
  const manifestStat = regularFile(manifestPath);
  if (manifestStat.size > MANIFEST_MAX_BYTES) throw new Error("The archive manifest exceeds its size limit.");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!validateManifest(manifest, filename, initialStat.size)) throw new Error("A matching Verified manifest is required.");
  await validateGzipFile(absolute);
  const digest = createHash("sha256");
  for await (const chunk of fs.createReadStream(absolute)) digest.update(chunk);
  if (!sameFileStat(initialStat, regularFile(absolute)) || !sameFileStat(manifestStat, regularFile(manifestPath))) {
    throw new Error("The archive or manifest changed during inspection.");
  }
  return { filename, size: initialStat.size, sha256: digest.digest("hex") };
}

function restrictDirectory(directory) {
  if (process.platform !== "win32") return;
  const identity = spawnSync("whoami", [], { encoding: "utf8", windowsHide: true, timeout: 5000 });
  if (identity.error || identity.status !== 0 || !identity.stdout.trim()) {
    throw new Error("The backup snapshot ACL could not be established.");
  }
  const acl = spawnSync("icacls", [directory, "/inheritance:r", "/grant:r", `${identity.stdout.trim()}:(OI)(CI)F`],
    { windowsHide: true, timeout: 5000 });
  if (acl.error || acl.status !== 0) throw new Error("The backup snapshot ACL could not be established.");
}

async function snapshotArchive({ archivePath, backupDirectory }) {
  const original = resolveArchive(archivePath, backupDirectory);
  const expected = await verifyArchiveFile({ archivePath: original, backupDirectory });
  const directory = fs.mkdtempSync(path.join(path.dirname(original), ".production-inspection-"));
  const filename = path.join(directory, expected.filename);
  let closed = false;
  function close() {
    if (closed) return;
    for (const file of [filename, `${filename}.json`]) fs.rmSync(file, { force: true });
    fs.rmdirSync(directory);
    closed = true;
  }
  try {
    restrictDirectory(directory);
    for (const suffix of ["", ".json"]) {
      regularFile(original + suffix);
      await fs.promises.copyFile(original + suffix, filename + suffix, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(filename + suffix, 0o600);
    }
    const snapshot = await verifyArchiveFile({ archivePath: filename, backupDirectory: directory });
    if (snapshot.sha256 !== expected.sha256) throw new Error("The backup changed while the inspection copy was created.");
    return { archive: snapshot, snapshotPath: filename, snapshotDirectory: directory, close };
  } catch (error) {
    close();
    throw error;
  }
}

async function stageLocalArchive({ archivePath, stagingUri }) {
  await checkValidationReadiness(stagingUri);
  const databaseName = createValidationDatabaseName();
  const client = new MongoClient(stagingUri, { serverSelectionTimeoutMS: 5000 });
  let started = false;
  async function close() {
    try {
      if (started) {
        await cleanupValidationDatabase(stagingUri, databaseName);
        started = false;
      }
    } finally {
      await client.close();
    }
  }
  try {
    await client.connect();
    await verifyValidationDatabaseAbsent(stagingUri, databaseName);
    // The URI is the fixed credential-free V2 endpoint. No production URI is passed to the tool.
    started = true;
    await run("mongorestore", ["--uri", stagingUri, ...buildValidationRestoreArgs(archivePath, databaseName)],
      { timeoutMs: 15 * 60 * 1000 });
    return { db: client.db(databaseName), close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function preflightProductionArchive({
  archivePath, backupDirectory, sourceUri, stagingUri, destinationDb, stageArchive = stageLocalArchive
}) {
  if (stagingUri !== STAGING_URI) throw new Error("Production inspection requires the fixed local V2 staging URI.");
  resolveRestoreUri({ MONGODB_URI: sourceUri, MONGODB_RESTORE_URI: stagingUri });
  if (destinationDb.databaseName !== DATABASE_NAME) throw new Error("The production recovery database identity is invalid.");
  const snapshot = await snapshotArchive({ archivePath, backupDirectory });
  let staged;
  async function close() {
    try {
      if (staged) await staged.close();
    } finally {
      snapshot.close();
    }
  }
  try {
    staged = await stageArchive({ archivePath: snapshot.snapshotPath, stagingUri });
    const { archive } = snapshot;
    const destinationInventory = await inspectDatabase(destinationDb);
    const inspectPlan = async () => buildRecoveryPlan({
      archive, stagingInventory: await inspectDatabase(staged.db, { mode: "archive" }), destinationInventory
    });
    const plan = await inspectPlan();
    const planDigest = hash(JSON.stringify(plan));
    async function revalidateStaging() {
      const current = await verifyArchiveFile({ archivePath: snapshot.snapshotPath, backupDirectory: snapshot.snapshotDirectory });
      if (current.sha256 !== archive.sha256 || hash(JSON.stringify(await inspectPlan())) !== planDigest) {
        throw new Error("The staged recovery plan or its archive changed after inspection.");
      }
    }
    return { archive, plan, planDigest, stagingDb: staged.db, destinationInventory, revalidateStaging, close };
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = {
  BUSINESS_COLLECTIONS, PRESERVED_COLLECTIONS, TEMPORARY_COLLECTIONS, LEGACY_COLLECTIONS, BSON_READ_OPTIONS,
  classifyCollection, orderedDocuments, digestDocuments, digestCollection, inspectDatabase, buildRecoveryPlan,
  verifyArchiveFile, preflightProductionArchive
};
