"use strict";

const { createHash } = require("node:crypto");
const { Resolver } = require("node:dns").promises;
const { BSON, MongoClient } = require("mongoose").mongo;
const { approvedPlan } = require("./provision-atlas-recovery-roles");
const { failure, requestCredential, dnsMembers, matchesTopology } = require("./verify-atlas-recovery-permissions");
const { buildScopedEnvironment } = require("./scoped-local-credentials");
const { CONTROL_DATABASE, createMaintenanceControl } = require("./maintenance-control");
const { inspectDatabase, BUSINESS_COLLECTIONS, PRESERVED_COLLECTIONS, TEMPORARY_COLLECTIONS } =
  require("./production-restore-preflight");
const { CHALLENGE_RETENTION_AFTER_EXPIRY_SECONDS } = require("./privileged-challenge-ttl");
const { APPLICATION_INDEXES, verifyRuntimeSchema } = require("./runtime-schema");

const PROJECT_ID = "69e0cf68e7e3fa7b55322bab";
const CLUSTER = "fyp-cluster";
const DATABASE = "fyp_db";
const CANONICAL = [...BUSINESS_COLLECTIONS, ...PRESERVED_COLLECTIONS, ...TEMPORARY_COLLECTIONS];
const RUNTIME_CONTROL = ["maintenanceGate", "maintenancePermits", "productionSmsHolds"];
const EXPECTED_GATE_BASELINE = Object.freeze({
  mode: "OPEN", epoch: 0, permitEpoch: 0, permitCount: 0, sequence: 4, activePermits: 0, operationActive: false
});
const KEY_DIRECTIONS = new Set([1, -1, "text", "hashed", "2d", "2dsphere", "geoHaystack", "columnstore"]);
const TIMEOUT_MS = 8000;
const KNOWN_FAILURES = new Map([
  ["FYP_RUNTIME_SCHEMA_UNAVAILABLE", "runtime_schema_unverified"],
  ["FYP_RECOVERY_SCHEMA_UNSUPPORTED", "recovery_catalog_unsupported"],
  ["MAINTENANCE_UNAVAILABLE", "maintenance_state_unverified"]
]);

function checkError(code) {
  return Object.assign(new Error("The scoped Atlas readiness check did not complete."), { code });
}

function safeFailure(error) {
  if (KNOWN_FAILURES.has(error?.code)) return { code: error.code, category: KNOWN_FAILURES.get(error.code) };
  return failure(error);
}

function safeName(value) {
  return typeof value === "string" && /^[A-Za-z0-9_.&$*-]{1,128}$/.test(value) &&
    !/^[a-f0-9]{64}$/i.test(value) ? value : "[unreported name]";
}

function hasExactKey(index, field) {
  const keys = Object.entries(index.key || {});
  return keys.length === 1 && keys[0][0] === field && keys[0][1] === 1;
}

function applicableOptions(index, { id = false, unique = false, sparse = false, ttl } = {}) {
  return !index.hidden && !index.partialFilterExpression &&
    (!index.collation || index.collation.locale === "simple") &&
    (id ? index.unique === undefined || index.unique === true : Boolean(index.unique) === unique) &&
    Boolean(index.sparse) === sparse &&
    (ttl === "challenge" ?
      Number.isInteger(index.expireAfterSeconds) && index.expireAfterSeconds >= CHALLENGE_RETENTION_AFTER_EXPIRY_SECONDS :
      index.expireAfterSeconds === ttl);
}

function summarizeApplicationCatalog(inventory) {
  const catalog = {
    canonicalCollections: CANONICAL.map((name) => ({ name, present: Object.hasOwn(inventory, name) })),
    restoreBusinessSchemas: BUSINESS_COLLECTIONS.filter((name) => inventory[name]?.schemaDigest).map((name) => ({
      name, schemaSha256: inventory[name].schemaDigest, indexes: inventory[name].schema.indexes.length
    })),
    legacyNamespaces: [], unknownNamespaces: [], indexChecks: [], indexInventory: []
  };
  for (const entry of Object.values(inventory)) {
    if (entry.classification === "unknown") catalog.unknownNamespaces.push(safeName(entry.name));
    if (entry.classification === "legacy") catalog.legacyNamespaces.push(safeName(entry.name));
    if (entry.schema) catalog.indexInventory.push({
      collection: safeName(entry.name), schemaSha256: entry.schemaDigest,
      indexes: entry.schema.indexes.map((index) => ({
        name: safeName(index.name), keys: Object.entries(index.key || {}).map(([field, direction]) => ({
          field: safeName(field), direction: KEY_DIRECTIONS.has(direction) ? direction : "other"
        })),
        unique: index.unique === true || (index.name === "_id_" && index.unique === undefined),
        sparse: index.sparse === true, partial: Boolean(index.partialFilterExpression), hidden: index.hidden === true,
        expireAfterSeconds: Number.isInteger(index.expireAfterSeconds) ? index.expireAfterSeconds : null,
        collationPresent: Boolean(index.collation),
        definitionSha256: createHash("sha256").update(BSON.serialize(index)).digest("hex")
      }))
    });
  }
  const requirements = [
    ...CANONICAL.map((collection) => [collection, "_id_", "_id", { id: true }]),
    ...APPLICATION_INDEXES.map(([collection, name, field, options]) => [collection, name, field, options ?
      { unique: options.unique, sparse: options.sparse, ttl: options.expireAfterSeconds } : { ttl: "challenge" }])
  ];
  for (const [collection, name, field, expected] of requirements) {
    const indexes = inventory[collection]?.schema?.indexes || [];
    const candidates = indexes.filter((index) => expected.ttl === "challenge" ? hasExactKey(index, field) : index.name === name);
    const observed = candidates.length === 1 ? candidates[0] : null;
    const checked = observed && hasExactKey(observed, field) && applicableOptions(observed, expected);
    catalog.indexChecks.push({
      collection, name, field, status: checked ? "verified" : "unverified",
      expectedExpireAfterSeconds: expected.ttl === "challenge" ? CHALLENGE_RETENTION_AFTER_EXPIRY_SECONDS : expected.ttl ?? null,
      expiryComparison: expected.ttl === "challenge" ? "at_least" : "exact",
      observedName: observed ? safeName(observed.name) : null,
      observedExpireAfterSeconds: Number.isInteger(observed?.expireAfterSeconds) ? observed.expireAfterSeconds : null
    });
  }
  catalog.observedCollections = Object.keys(inventory).length;
  catalog.observedIndexes = catalog.indexInventory.reduce((count, entry) => count + entry.indexes.length, 0);
  catalog.status = catalog.canonicalCollections.every(({ present }) => present) && !catalog.unknownNamespaces.length &&
    !catalog.legacyNamespaces.length &&
    catalog.indexChecks.every(({ status }) => status === "verified") ? "verified" : "unverified";
  return catalog;
}

async function readGate(client) {
  const maintenance = createMaintenanceControl({ client });
  const status = await maintenance.status();
  const permits = await maintenance.listActivePermits();
  const db = client.db(CONTROL_DATABASE, { readConcern: { level: "majority" }, readPreference: "primary" });
  const document = await db.collection("maintenanceGate").findOne({ _id: "production" }, { raw: true, timeoutMS: TIMEOUT_MS });
  if (!document) throw checkError("MAINTENANCE_UNAVAILABLE");
  const fields = Buffer.isBuffer(document) ? BSON.deserialize(document) : document;
  if (fields._id !== "production" || fields.version !== 1 ||
      ![fields.sequence, fields.epoch, fields.permitEpoch, fields.permitCount].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      fields.mode !== status.mode || fields.epoch !== status.epoch || fields.permitCount !== status.permitCount) {
    throw checkError("MAINTENANCE_UNAVAILABLE");
  }
  const { mode, epoch, permitEpoch, permitCount, sequence } = fields;
  const summary = {
    mode, epoch, permitEpoch, permitCount, sequence, activePermits: permits.length, operationActive: fields.operation !== null,
    smsRecoveryRequired: fields.smsRecoveryRequired === true
  };
  return { summary, bytes: Buffer.isBuffer(document) ? document : BSON.serialize(fields) };
}

function gateMatchesBaseline(summary) {
  return Object.entries(EXPECTED_GATE_BASELINE).every(([field, expected]) => summary[field] === expected);
}

async function verifyReadiness({
  lookup = (host) => new Resolver({ timeout: 2500, tries: 2 }).resolveSrv(host),
  readCredential = (context) => requestCredential(context, { environment: buildScopedEnvironment(process.env, { agent: true }) }),
  makeClient = (uri, credentials) => new MongoClient(uri, {
    ...credentials, tls: true, readPreference: "primary", serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000,
    timeoutMS: TIMEOUT_MS, mongodbLogComponentSeverities: {
      default: "off", command: "off", topology: "off", serverSelection: "off", connection: "off", client: "off"
    }
  }),
  matchTopology = matchesTopology
} = {}) {
  const { hostname, cluster } = approvedPlan();
  if (cluster !== CLUSTER || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw checkError("INVALID_DESTINATION");
  const output = {
    mode: "read-only", status: "unverified", projectId: PROJECT_ID, cluster, hostname,
    gate: { status: "unverified", expected: EXPECTED_GATE_BASELINE }, application: { status: "unverified" },
    runtimeSchema: { status: "unverified" },
    coverage: {
      recoveryControlCatalog: "not_verified_with_existing_scoped_grants",
      recoveryControlTtlAndUniqueIndexes: "not_verified_with_existing_scoped_grants",
      restoreArchiveCompatibility: "not_tested_without_archive_or_documents",
      applicationRuntimeDeployment: "no_backend_started"
    }
  };
  const clients = [];
  let stage = "destination-dns";
  try {
    const members = await dnsMembers(hostname, lookup);
    if (!members) return { ...output, failure: { stage, code: "DNS_MEMBERS_UNVERIFIED", category: "destination_unverified" } };

    async function connect(username) {
      let password;
      let client;
      try {
        password = await readCredential({ projectId: PROJECT_ID, cluster, username });
        if (!Buffer.isBuffer(password) || password.length !== 64 || !/^[a-f0-9]{64}$/.test(password.toString("utf8"))) {
          throw checkError("VAULT_UNAVAILABLE");
        }
        client = makeClient("mongodb+srv://" + hostname + "/" + DATABASE, {
          auth: { username, password: password.toString("utf8") }, authSource: "admin"
        });
        clients.push(client);
      } finally {
        if (Buffer.isBuffer(password)) password.fill(0);
      }
      await client.connect();
      const hello = await client.db("admin").command({ hello: 1 }, { timeoutMS: TIMEOUT_MS });
      if (!matchTopology(hello, members)) throw checkError("TOPOLOGY_MISMATCH");
      return client;
    }

    stage = "maintenance-credential";
    const maintenance = await connect("fyp_maintenance_admin");
    stage = "maintenance-baseline";
    const before = await readGate(maintenance);
    output.gate.before = before.summary;
    if (!gateMatchesBaseline(before.summary)) {
      output.failure = { stage, code: "GATE_BASELINE_DRIFT", category: "maintenance_state_unverified" };
      return output;
    }

    stage = "catalog-credential";
    const source = await connect("fyp_backup_pin");
    stage = "application-catalog";
    const inventory = await inspectDatabase(source.db(DATABASE), { mode: "destination", metadataOnly: true });
    output.application = summarizeApplicationCatalog(inventory);

    stage = "runtime-credential";
    const runtime = await connect("fyp_runtime");
    stage = "runtime-schema";
    try {
      await verifyRuntimeSchema(runtime.db(DATABASE), runtime.db(CONTROL_DATABASE));
      output.runtimeSchema = { status: "verified", applicationCollections: CANONICAL.length, requiredSecurityIndexes: APPLICATION_INDEXES.length,
        recoveryControlPlannerChecks: RUNTIME_CONTROL };
    } catch (error) {
      output.runtimeSchema.failure = safeFailure(error);
    }

    stage = "maintenance-readback";
    const after = await readGate(maintenance);
    output.gate.after = after.summary;
    if (gateMatchesBaseline(after.summary) && before.bytes.equals(after.bytes)) output.gate.status = "verified";
    else output.failure = { stage, code: "GATE_BASELINE_DRIFT", category: "maintenance_state_unverified" };
    if (output.gate.status === "verified" && output.application.status === "verified" && output.runtimeSchema.status === "verified") {
      output.status = "verified_in_scope";
    }
  } catch (error) {
    const reasons = { VAULT_UNAVAILABLE: "credential_unavailable", TOPOLOGY_MISMATCH: "destination_unverified" };
    const reason = reasons[error?.code] ? { code: error.code, category: reasons[error.code] } : safeFailure(error);
    output.failure = { stage, ...reason };
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
  }
  return output;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] !== "--read-only" || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    console.error("Use exactly --read-only with TLS certificate validation enabled.");
    process.exitCode = 1;
  } else {
    verifyReadiness().then((result) => {
      console.log(JSON.stringify(result, null, 2));
      if (result.status !== "verified_in_scope") process.exitCode = 1;
    }).catch(() => {
      console.error("Scoped Atlas readiness verification stopped before reporting.");
      process.exitCode = 1;
    });
  }
}

module.exports = { verifyReadiness };
