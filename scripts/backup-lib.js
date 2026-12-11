"use strict";

const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { pipeline } = require("node:stream/promises");
const { Writable } = require("node:stream");
const { MongoClient } = require("mongoose").mongo;

const DATABASE_NAME = "fyp_db";
const VALIDATION_DATABASE_PREFIX = "fyp_validation_";
const LOCAL_VALIDATION_HOSTS = new Set(["127.0.0.1"]);
const LOCAL_VALIDATION_PORT = "27019";
const BACKUP_PREFIX = "fyp_db_backup_";
const BACKUP_PATTERN = /^fyp_db_backup_(\d{4}-\d{2}-\d{2})_(\d{6})\.archive\.gz$/;
const MANIFEST_VERSION = 1;

function getMalaysiaTimestamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kuala_Lumpur",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(date).reduce((result, part) => {
    if (part.type !== "literal") result[part.type] = part.value;
    return result;
  }, {});
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}${parts.minute}${parts.second}`,
    iso: `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}+08:00`,
    timezone: "Asia/Kuala_Lumpur (UTC+08:00)"
  };
}

function createBackupNames(date = new Date()) {
  const timestamp = getMalaysiaTimestamp(date);
  const filename = `${BACKUP_PREFIX}${timestamp.date}_${timestamp.time}.archive.gz`;
  return {
    filename,
    temporaryFilename: `${filename}.inprogress`,
    manifestFilename: `${filename}.json`,
    timestamp
  };
}

function isBackupFilename(filename) {
  return typeof filename === "string" && BACKUP_PATTERN.test(path.basename(filename));
}

function createValidationDatabaseName({ now = Date.now(), randomHex = crypto.randomBytes(6).toString("hex") } = {}) {
  const name = `${VALIDATION_DATABASE_PREFIX}${Number(now).toString(36)}_${String(randomHex).toLowerCase()}`;
  if (!isValidationDatabaseName(name)) throw new Error("Generated validation database name is invalid.");
  return name;
}

function isValidationDatabaseName(name) {
  return typeof name === "string" && name.length <= 38 &&
    /^fyp_validation_[a-z0-9]+_[a-f0-9]{12}$/.test(name) &&
    ![DATABASE_NAME, "admin", "config", "local"].includes(name.toLowerCase());
}

function buildValidationRestoreArgs(archivePath, validationDatabaseName) {
  if (!isValidationDatabaseName(validationDatabaseName)) {
    throw new Error("Temporary validation database name is invalid.");
  }
  return [
    "--gzip", `--archive=${archivePath}`, "--stopOnError",
    `--nsInclude=${DATABASE_NAME}.*`,
    `--nsFrom=${DATABASE_NAME}.*`,
    `--nsTo=${validationDatabaseName}.*`
  ];
}

function createManifest({
  filename, timestamp, fileSize, toolsVersion, mongoRestoreToolsVersion,
  validationDatabaseName, validationCleanupStatus = "pending",
  status = "unverified", validationStatus = "pending", validationMethod
}) {
  if (!isBackupFilename(filename)) throw new Error("Invalid backup filename.");
  if (!timestamp || timestamp.timezone !== "Asia/Kuala_Lumpur (UTC+08:00)") throw new Error("Invalid backup timestamp or timezone.");
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0) throw new Error("Invalid backup file size.");
  if (typeof toolsVersion !== "string" || !toolsVersion.trim()) throw new Error("MongoDB Database Tools version is required.");
  if (status === "completed") {
    if (validationStatus !== "passed" || validationCleanupStatus !== "passed" ||
        typeof mongoRestoreToolsVersion !== "string" || !mongoRestoreToolsVersion.trim() ||
        !isValidationDatabaseName(validationDatabaseName)) {
      throw new Error("A backup can be verified only after a successful full restore and cleanup.");
    }
  } else if (status !== "unverified" || !["pending", "failed", "unavailable", "cleanup_failed"].includes(validationStatus)) {
    throw new Error("Backup and validation statuses are inconsistent.");
  }
  return {
    manifestVersion: MANIFEST_VERSION,
    databaseName: DATABASE_NAME,
    backupTimestamp: timestamp.iso,
    timezone: timestamp.timezone,
    filename,
    fileSize,
    mongoDatabaseToolsVersion: toolsVersion.trim(),
    mongoRestoreToolsVersion: typeof mongoRestoreToolsVersion === "string" ? mongoRestoreToolsVersion.trim() : "",
    backupStatus: status,
    validationStatus,
    validationMethod: validationMethod || "gzip_decompression_crc_and_isolated_full_restore",
    validationDatabaseName: typeof validationDatabaseName === "string" ? validationDatabaseName : "",
    validationCleanupStatus
  };
}

function validateManifest(manifest, filename, fileSize) {
  return Boolean(manifest && manifest.manifestVersion === MANIFEST_VERSION &&
    manifest.databaseName === DATABASE_NAME && manifest.filename === filename &&
    isBackupFilename(filename) && manifest.timezone === "Asia/Kuala_Lumpur (UTC+08:00)" &&
    typeof manifest.backupTimestamp === "string" && Number.isSafeInteger(manifest.fileSize) &&
    manifest.fileSize > 0 && manifest.fileSize === fileSize &&
    typeof manifest.mongoDatabaseToolsVersion === "string" && manifest.mongoDatabaseToolsVersion.trim() &&
    manifest.backupStatus === "completed" && manifest.validationStatus === "passed" &&
    manifest.validationMethod === "gzip_decompression_crc_and_isolated_full_restore" &&
    typeof manifest.mongoRestoreToolsVersion === "string" && manifest.mongoRestoreToolsVersion.trim() &&
    isValidationDatabaseName(manifest.validationDatabaseName) &&
    manifest.validationCleanupStatus === "passed");
}

async function validateGzipFile(filename) {
  let decompressedBytes = 0;
  const sink = new Writable({
    write(chunk, encoding, callback) {
      decompressedBytes += chunk.length;
      callback();
    }
  });
  await pipeline(fs.createReadStream(filename), zlib.createGunzip(), sink);
  if (decompressedBytes <= 0) throw new Error("Compressed archive expands to no data.");
  return { decompressedBytes, validationMethod: "gzip_decompression_crc_and_footer" };
}

function validateLocalRestoreUri(uri) {
  if (typeof uri !== "string" || !uri.trim()) {
    throw new Error("MONGODB_RESTORE_URI must be a local MongoDB URI for validation.");
  }
  let parsed;
  try {
    parsed = parseMongoConnectionUri(uri);
  } catch {
    throw new Error("MONGODB_RESTORE_URI is not a valid local MongoDB URI.");
  }
  if (parsed.scheme !== "mongodb") {
    throw new Error("MONGODB_RESTORE_URI must use mongodb://; SRV and external schemes are forbidden.");
  }
  if (parsed.hosts.length !== 1 || !LOCAL_VALIDATION_HOSTS.has(parsed.hosts[0].host)) {
    throw new Error("MONGODB_RESTORE_URI must use exactly 127.0.0.1.");
  }
  if (parsed.hosts[0].port !== Number(LOCAL_VALIDATION_PORT)) {
    throw new Error("MONGODB_RESTORE_URI must use local validation port 27019.");
  }
  if (parsed.directConnectionOptionCount !== 1 || parsed.directConnection !== true) {
    throw new Error("MONGODB_RESTORE_URI must include exactly one directConnection=true option.");
  }
  if (parsed.hasDatabasePath) {
    throw new Error("MONGODB_RESTORE_URI must not select a database; namespace remapping selects the validation target.");
  }
  if (parsed.hasFragment) {
    throw new Error("MONGODB_RESTORE_URI must not contain a URI fragment.");
  }
  return uri;
}

function resolveRestoreUri(environment = process.env) {
  const primaryUri = environment.MONGODB_URI;
  const restoreUri = environment.MONGODB_RESTORE_URI;
  if (!primaryUri) throw new Error("MONGODB_URI is required to verify the source and validation destinations differ.");
  if (!restoreUri) throw new Error("MONGODB_RESTORE_URI is required for local validation.");
  if (restoreUri === primaryUri) throw new Error("MONGODB_RESTORE_URI must not be identical to MONGODB_URI.");
  validateLocalRestoreUri(restoreUri);
  try {
    const primaryHosts = parseMongoHosts(primaryUri);
    const restoreHosts = parseMongoHosts(restoreUri);
    if (primaryHosts.some((host) => restoreHosts.includes(host))) {
      throw new Error("The restore cluster must not share any host with the primary MongoDB cluster.");
    }
  } catch (error) {
    if (error.message === "The restore cluster must not share any host with the primary MongoDB cluster.") throw error;
    throw new Error("MongoDB connection URIs could not be safely compared; refusing restoration.");
  }
  return restoreUri;
}

function parseMongoHosts(uri) {
  const parsed = parseMongoConnectionUri(uri);
  const hostnames = parsed.isSrv ? [parsed.srvHost] : parsed.hosts.map((host) => host.host);
  return [...new Set(hostnames)];
}

function parseMongoConnectionUri(uri) {
  if (typeof uri !== "string" || !uri.trim()) {
    throw new Error("Invalid MongoDB connection URI.");
  }

  let client;
  try {
    // Constructing MongoClient invokes the MongoDB driver's URI parser but does not connect.
    client = new MongoClient(uri);
  } catch {
    // Driver parse errors may include the original URI; never propagate their message.
    throw new Error("Invalid MongoDB connection URI.");
  }

  const schemeEnd = uri.indexOf("://");
  const scheme = schemeEnd > 0 ? uri.slice(0, schemeEnd).toLowerCase() : "";
  const hosts = Array.isArray(client.options.hosts)
    ? client.options.hosts.map((entry) => ({
      host: String(entry.host || "").toLowerCase().replace(/\.$/, ""),
      port: Number(entry.port)
    }))
    : [];
  const srvHost = typeof client.options.srvHost === "string"
    ? client.options.srvHost.toLowerCase().replace(/\.$/, "")
    : "";
  const remainder = schemeEnd > 0 ? uri.slice(schemeEnd + 3) : "";
  const slashIndex = remainder.indexOf("/");
  const queryIndex = remainder.indexOf("?");
  const hasPath = slashIndex >= 0 && (queryIndex < 0 || slashIndex < queryIndex);
  const pathEnd = queryIndex >= 0 && queryIndex > slashIndex ? queryIndex : remainder.length;
  const pathname = hasPath ? remainder.slice(slashIndex, pathEnd) : "";
  const hasDatabasePath = pathname !== "" && pathname !== "/";
  const fragmentIndex = uri.indexOf("#");
  const queryStart = uri.indexOf("?");
  const queryEnd = fragmentIndex >= 0 ? fragmentIndex : uri.length;
  const query = queryStart >= 0 ? uri.slice(queryStart + 1, queryEnd) : "";
  const directConnectionOptionCount = new URLSearchParams(query).getAll("directConnection").length;

  if (!scheme || (scheme !== "mongodb" && scheme !== "mongodb+srv") ||
      (scheme === "mongodb+srv" ? !srvHost || hosts.length !== 0 : hosts.length === 0)) {
    throw new Error("Invalid MongoDB connection URI.");
  }
  if ((scheme === "mongodb+srv" && /\s/.test(srvHost)) ||
      hosts.some((host) => !host.host || /[\s/@?#]/.test(host.host))) {
    throw new Error("Invalid MongoDB connection URI.");
  }

  return {
    scheme,
    isSrv: scheme === "mongodb+srv",
    srvHost,
    hosts,
    directConnection: client.options.directConnection === true,
    directConnectionOptionCount,
    hasDatabasePath,
    hasFragment: fragmentIndex >= 0
  };
}

function cleanupStaleCredentialDirs(directory, maxAgeMs = 24 * 60 * 60 * 1000, now = Date.now()) {
  if (!fs.existsSync(directory)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(directory)) {
    if (!name.startsWith(".mongo-tools-") && !name.startsWith(".mongo-restore-")) continue;
    const target = path.join(directory, name);
    try {
      const stat = fs.statSync(target);
      if (stat.isDirectory() && stat.mtimeMs < now - maxAgeMs) {
        fs.rmSync(target, { recursive: true, force: true });
        removed += 1;
      }
    } catch { /* best-effort cleanup of stale credential directories only */ }
  }
  return removed;
}

function selectRetention(manifests, keep = 7) {
  if (!Number.isInteger(keep) || keep < 1) throw new Error("Retention count must be a positive integer.");
  const valid = manifests.filter((entry) => entry && entry.valid && isBackupFilename(entry.filename))
    .sort((a, b) => b.filename.localeCompare(a.filename));
  return { keep: valid.slice(0, keep), remove: valid.slice(keep) };
}

function validateRestoreTarget(target) {
  if (typeof target !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,62}$/.test(target)) {
    throw new Error("Target database name is invalid.");
  }
  if (target.toLowerCase() === DATABASE_NAME.toLowerCase() || ["admin", "config", "local"].includes(target.toLowerCase())) {
    throw new Error("Production and MongoDB system databases are forbidden restore targets.");
  }
  if (!/(test|restore|disposable|staging|dev)/i.test(target)) {
    throw new Error("Restore target must be clearly named as a test, restore, disposable, staging, or dev database.");
  }
  return target;
}

function buildRestoreArgs(archivePath, targetDatabase) {
  const target = validateRestoreTarget(targetDatabase);
  return [
    "--gzip", `--archive=${archivePath}`, "--drop",
    `--nsInclude=${DATABASE_NAME}.*`, `--nsFrom=${DATABASE_NAME}.*`, `--nsTo=${target}.*`
  ];
}

module.exports = {
  DATABASE_NAME, MANIFEST_VERSION, VALIDATION_DATABASE_PREFIX, getMalaysiaTimestamp, createBackupNames,
  isBackupFilename, createManifest, validateManifest, selectRetention,
  validateGzipFile, resolveRestoreUri, validateLocalRestoreUri, parseMongoHosts, cleanupStaleCredentialDirs,
  validateRestoreTarget, buildRestoreArgs, createValidationDatabaseName,
  isValidationDatabaseName, buildValidationRestoreArgs,
  parseMongoConnectionUri
};
