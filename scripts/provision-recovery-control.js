"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Resolver } = require("node:dns").promises;
const { parseEnv } = require("node:util");
const { MongoClient } = require("mongoose").mongo;
const { CONTROL_DATABASE, CONTROL_COLLECTIONS, createInitialGate } = require("./maintenance-control");

const HOST = "fyp-cluster.xlmrcgz.mongodb.net";
const DESTINATION = HOST + "/fyp_db";
const COLLECTIONS = [
  ...Object.values(CONTROL_COLLECTIONS),
  "productionRestoreJobs", "productionRestoreVerifications", "productionRecoveryChallenges",
  "productionRecoveryGrants", "productionSmsEvidence", "productionSmsHolds", "productionRestorePreviews"
];
const INDEXES = [
  ["productionRecoveryChallenges", "recovery_challenges_expiry", "expiresAt", { expireAfterSeconds: 0 }],
  ["productionRecoveryChallenges", "recovery_challenge_id_unique", "challengeId", { unique: true }],
  ["productionRecoveryGrants", "recovery_grants_expiry", "expiresAt", { expireAfterSeconds: 0 }],
  ["productionRecoveryGrants", "recovery_grant_session_hash_unique", "sessionHash", { unique: true }]
];
const ALLOWED_OPTIONS = new Set(["authsource", "retrywrites", "w", "appname", "tls", "ssl", "replicaset"]);
const MEMBER_PATTERN = /^([a-z0-9][a-z0-9.-]*\.mongodb\.net):(\d{1,5})$/;
const MAJORITY = { w: "majority" };
const GATE_MODES = new Set(["OPEN", "DRAINING", "MAINTENANCE", "RECOVERY_REQUIRED", "VERIFIED_AWAITING_RELEASE"]);
const STAGE_ACTIONS = {
  arguments: "Confirm the approved destination verbatim and use --check-only or --catalog-only for diagnostics.",
  configuration: "Check the configured MongoDB URI and keep its credentials out of command arguments.",
  "uri-validation": "Check the allowed URI format and exact /fyp_db path without printing the URI.",
  "dns-srv": "Verify that this shell can resolve the approved cluster SRV records and that the legacy seed list matches.",
  "mongo-connect-auth": "Check Atlas availability, TLS, network access, and the provisioner's credentials and authSource.",
  "replica-hello": "Check that the connected writable primary belongs to the complete approved replica set.",
  "collection-inventory": "Check scoped listCollections access. Use --catalog-only to isolate the catalog command.",
  "collection-create": "Check scoped createCollection access, tier limits, and existing collection types.",
  "index-inventory": "Check scoped listIndexes access and review existing index definitions.",
  "index-create": "Check scoped createIndex access, index options, tier limits, and duplicate data.",
  "gate-inspect": "Check scoped reads and investigate any existing gate or recovery evidence.",
  "gate-initialize": "Check scoped gate insert access and inspect the gate state before retrying."
};
const SAFE_DRIVER_CODES = new Map([
  [13, "unauthorized"], [18, "authentication_failed"], [26, "namespace_not_found"],
  [48, "namespace_exists"], [72, "invalid_options"], [85, "index_options_conflict"],
  [86, "index_key_conflict"], [11000, "duplicate_key"], [8000, "atlas_operation_refused"],
  ["AuthenticationFailed", "authentication_failed"], ["Unauthorized", "unauthorized"],
  ["EACCES", "network_access_denied"], ["EPERM", "network_access_denied"],
  ["ECONNREFUSED", "connection_refused"], ["ECONNRESET", "connection_reset"],
  ["ETIMEDOUT", "network_timeout"], ["ETIMEOUT", "network_timeout"],
  ["ENOTFOUND", "name_not_found"], ["ENODATA", "dns_no_records"], ["EAI_AGAIN", "dns_temporary_failure"],
  ["CERT_HAS_EXPIRED", "tls_certificate_expired"], ["ERR_TLS_CERT_ALTNAME_INVALID", "tls_hostname_mismatch"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "tls_certificate_untrusted"],
  ["MongoServerSelectionError", "server_selection_failed"], ["MongoNetworkTimeoutError", "network_timeout"],
  ["MongoNetworkError", "network_error"], ["MongoParseError", "uri_parse_failed"]
]);
const CATEGORY_ACTIONS = {
  unauthorized: "Verify the provisioner's scoped grant for this command and database, and check for Atlas tier restrictions.",
  authentication_failed: "Verify the provisioner's credentials and authSource without printing or rotating them here.",
  atlas_operation_refused: "Atlas refused the request. Check permissions, authentication or tier support for this stage before retrying.",
  network_access_denied: "Check the shell's network access and the Atlas network access list before retrying.",
  tls_hostname_mismatch: "Verify the approved hostname and certificate chain before retrying."
};

class ProvisionError extends Error {}

function refuse(message) {
  throw new ProvisionError(message);
}

function safeCatalogReason(error) {
  const messages = [error?.message, error?.errmsg, error?.errorResponse?.errmsg, error?.cause?.message]
    .filter((message) => typeof message === "string").join(" ");
  if (/not allowed in this atlas tier|not supported (?:on|in) (?:this atlas tier|atlas)/i.test(messages)) {
    return "atlas_tier_restriction";
  }
  if (/not authorized|unauthorized|requires authentication/i.test(messages)) return "authorization_denied";
  if (/can(?:not|'t) get regex from filter doc/i.test(messages)) return "catalog_filter_rejected";
  if (/unknown field|unrecognized (?:field|option)|unsupported (?:field|option)/i.test(messages)) return "unsupported_command_option";
  return null;
}

function classifyError(error) {
  const queue = [error];
  const seen = new Set();
  let outer;
  while (queue.length && seen.size < 24) {
    const next = queue.shift();
    if (!next || typeof next !== "object" || seen.has(next)) continue;
    seen.add(next);
    const code = SAFE_DRIVER_CODES.has(next.code) ? next.code :
      SAFE_DRIVER_CODES.has(next.codeName) ? next.codeName : null;
    if (code !== null) return { code, category: SAFE_DRIVER_CODES.get(next.codeName) || SAFE_DRIVER_CODES.get(code) };
    if (!outer && SAFE_DRIVER_CODES.has(next.name)) outer = { code: next.name, category: SAFE_DRIVER_CODES.get(next.name) };
    queue.push(next.cause, next.reason, next.error);
    if (next.servers instanceof Map) queue.push(...[...next.servers.values()].slice(0, 12));
  }
  return outer || (error instanceof ProvisionError ?
    { category: "validation_refused", code: "VALIDATION_REFUSED" } :
    { category: "operation_failed", code: "UNCLASSIFIED" });
}

function parseCommand(args) {
  const [option, destination, mode, ...extra] = args;
  if (option !== "--confirm-destination" || destination !== DESTINATION ||
      (mode !== undefined && !["--check-only", "--catalog-only"].includes(mode)) || extra.length) {
    refuse("Pass --confirm-destination " + DESTINATION + " and optionally --check-only or --catalog-only.");
  }
  return { checkOnly: mode === "--check-only", catalogOnly: mode === "--catalog-only" };
}

function configuredUri(environment) {
  if (environment.MONGODB_URI !== undefined) return environment.MONGODB_URI;
  try {
    return parseEnv(fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8")).MONGODB_URI;
  } catch {
    refuse("The local MongoDB URI could not be read.");
  }
}

function memberAddress(value) {
  const match = MEMBER_PATTERN.exec(value || "");
  const port = Number(match?.[2]);
  if (!match || port < 1 || port > 65535) refuse("The replica set has an unsupported member address.");
  return match[1] + ":" + port;
}

function parseTarget(uri) {
  const parsed = /^(mongodb(?:\+srv)?):\/\/([^/?#]+)\/fyp_db(?:\?([^#]*))?$/.exec(uri || "");
  if (!parsed) refuse("Configure a MongoDB URI with the exact /fyp_db path.");
  const [, scheme, authority, query] = parsed;
  const at = authority.lastIndexOf("@");
  const credentials = authority.slice(0, at);
  if (at < 0 || !/^[^:@]+:[^:@]+$/.test(credentials)) refuse("The MongoDB URI must include provisioner credentials.");
  const rawHosts = authority.slice(at + 1);
  const options = new Map();
  for (const [rawKey, value] of new URLSearchParams(query)) {
    const key = rawKey.toLowerCase();
    if (!ALLOWED_OPTIONS.has(key) || options.has(key) ||
        ((key === "tls" || key === "ssl") && value !== "true") ||
        (key === "w" && value !== "majority")) {
      refuse("The MongoDB URI contains unsupported connection options.");
    }
    options.set(key, value);
  }
  if (scheme === "mongodb+srv") {
    if (rawHosts !== HOST) refuse("The MongoDB SRV hostname does not match the confirmed destination.");
    return { members: null, replicaSet: options.get("replicaset") };
  }
  const members = rawHosts.split(",").map(memberAddress);
  if (members.length !== new Set(members).size) refuse("The MongoDB URI repeats replica-set members.");
  return { members, replicaSet: options.get("replicaset") };
}

function sameMembers(left, right) {
  return left.length === right.length && new Set(left).size === left.length &&
    left.every((member) => right.includes(member));
}

async function approvedMembers(target, lookup) {
  const records = await lookup("_mongodb._tcp." + HOST);
  const members = records.map(({ name, port }) => memberAddress(name.toLowerCase().replace(/\.$/, "") + ":" + port));
  if (!members.length || new Set(members).size !== members.length ||
      (target.members && !sameMembers(target.members, members))) {
    refuse("The URI members do not match the confirmed destination's DNS records.");
  }
  return members;
}

async function assertConnectedTarget(client, target, members) {
  const hello = await client.db("admin").command({ hello: 1 });
  const connectedMembers = ["hosts", "passives", "arbiters"].flatMap((key) => hello[key] || []).map(memberAddress);
  if (!hello.isWritablePrimary || typeof hello.setName !== "string" || !hello.setName ||
      (target.replicaSet && target.replicaSet !== hello.setName) || !members.includes(hello.me) ||
      !sameMembers(connectedMembers, members)) {
    refuse("The connected primary does not match the confirmed replica set.");
  }
}

function matchesIndex(index, field, expected) {
  return Object.keys(index.key).length === 1 && index.key[field] === 1 &&
    index.expireAfterSeconds === expected.expireAfterSeconds &&
    Boolean(index.unique) === Boolean(expected.unique) && !index.partialFilterExpression &&
    !index.sparse && !index.hidden && (!index.collation || index.collation.locale === "simple");
}

async function controlInventory(db) {
  // The driver helper adds filter, nameOnly, and authorizedCollections on the wire.
  // The bare command requests full metadata and lets the driver drain the cursor.
  const catalog = await db.runCursorCommand({ listCollections: 1 }).toArray();
  const inventory = new Set();
  for (const entry of catalog) {
    if (!COLLECTIONS.includes(entry.name)) continue;
    if (entry.type !== "collection" || !entry.options || typeof entry.options !== "object" ||
        Array.isArray(entry.options) || entry.options.capped || entry.options.timeseries) {
      refuse("A recovery-control collection has unsupported storage options.");
    }
    inventory.add(entry.name);
  }
  return inventory;
}

async function gateState(db, inventory) {
  const gateName = CONTROL_COLLECTIONS.gate;
  const initial = createInitialGate();
  if (inventory.has(gateName)) {
    const gateRows = await db.collection(gateName).find({}, { projection: { _id: 1, mode: 1 } }).limit(2).toArray();
    if (gateRows.length > 1 || (gateRows.length === 1 && gateRows[0]._id !== initial._id)) {
      refuse("The maintenance gate collection is not empty and does not contain a single expected gate.");
    }
    if (gateRows.length === 1) {
      if (!GATE_MODES.has(gateRows[0].mode)) refuse("The existing maintenance gate has an unsupported mode.");
      return { status: "existing", mode: gateRows[0].mode };
    }
  }
  for (const name of inventory) {
    if (name !== gateName && await db.collection(name).findOne({}, { projection: { _id: 1 } })) {
      refuse("Recovery-control evidence exists without a maintenance gate. Leave it closed for operator review.");
    }
  }
  return { status: "empty", mode: null };
}

async function ensureGate(db, inventory) {
  const existing = await gateState(db, inventory);
  if (existing.status === "existing") return existing;
  try {
    await db.collection(CONTROL_COLLECTIONS.gate).insertOne(createInitialGate(), { writeConcern: MAJORITY });
    const inserted = await gateState(db, inventory);
    if (inserted.status !== "existing") refuse("Maintenance gate insertion could not be verified.");
    return { ...inserted, status: "inserted" };
  } catch (error) {
    // Other provisioning processes insert the same fixed _id. Never replace the winner.
    if (error?.code === 11000) {
      const concurrent = await gateState(db, inventory);
      if (concurrent.status === "existing") return concurrent;
    }
    throw error;
  }
}

async function missingControlIndexes(db, inventory) {
  const missing = [];
  for (const spec of INDEXES) {
    const [collection, name, field, options] = spec;
    const indexes = inventory.has(collection) ? await db.collection(collection).listIndexes().toArray() : [];
    if (indexes.some((index) => matchesIndex(index, field, options))) continue;
    if (indexes.some((index) => index.name === name ||
        (Object.keys(index.key).length === 1 && index.key[field] === 1))) {
      refuse("A recovery-control index has incompatible options. Review it before provisioning.");
    }
    missing.push(spec);
  }
  return missing;
}

async function provisionControl(db, { checkOnly, catalogOnly, stage }) {
  stage("collection-inventory");
  const original = await controlInventory(db);
  const missingCollections = COLLECTIONS.filter((name) => !original.has(name));
  if (catalogOnly) {
    return { destination: DESTINATION, database: CONTROL_DATABASE, existingCollections: COLLECTIONS.filter((name) => original.has(name)),
      missingCollections };
  }
  stage("gate-inspect");
  const gate = await gateState(db, original);
  stage("index-inventory");
  const missingIndexes = await missingControlIndexes(db, original);
  if (checkOnly) {
    return { destination: DESTINATION, database: CONTROL_DATABASE, gate: gate.status, gateMode: gate.mode, missingCollections,
      missingIndexes: missingIndexes.map(([collection, name]) => ({ collection, name })) };
  }
  if (gate.status === "existing" && gate.mode !== "OPEN" && (missingCollections.length || missingIndexes.length)) {
    stage("gate-inspect");
    refuse("The existing maintenance gate is closed. Do not provision missing metadata while an operation is active.");
  }

  if (missingCollections.length) stage("collection-create");
  for (const name of missingCollections) {
    try {
      await db.createCollection(name, { writeConcern: MAJORITY });
    } catch (error) {
      if (error?.code !== 48) throw error;
    }
  }
  stage("collection-inventory");
  const inventory = await controlInventory(db);
  if (COLLECTIONS.some((name) => !inventory.has(name))) refuse("Recovery-control collection creation could not be verified.");
  if (missingIndexes.length) stage("index-create");
  for (const [collection, name, field, options] of missingIndexes) {
    await db.collection(collection).createIndex({ [field]: 1 }, { name, ...options, writeConcern: MAJORITY });
  }
  stage("index-inventory");
  if ((await missingControlIndexes(db, inventory)).length) refuse("Recovery-control index creation could not be verified.");
  stage(gate.status === "empty" ? "gate-initialize" : "gate-inspect");
  const resultingGate = await ensureGate(db, inventory);
  return { destination: DESTINATION, database: CONTROL_DATABASE, collections: COLLECTIONS.length,
    verifiedIndexes: INDEXES.length, gate: resultingGate.status, gateMode: resultingGate.mode };
}

async function main(args, { environment = process.env,
  lookup = (name) => new Resolver({ timeout: 2500, tries: 2 }).resolveSrv(name),
  report = () => {},
  makeClient = (uri) => new MongoClient(uri, {
    tls: true, readPreference: "primary", serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000
  }) } = {}) {
  let currentStage;
  let source = null;
  let format = null;
  function stage(next) {
    currentStage = next;
    report({ status: "running", stage: currentStage, source, format });
  }
  let client;
  try {
    stage("arguments");
    const { checkOnly, catalogOnly } = parseCommand(args);
    source = environment.MONGODB_URI === undefined ? "local_dotenv" : "process_environment";
    stage("configuration");
    const uri = configuredUri(environment);
    format = typeof uri === "string" && uri.startsWith("mongodb+srv://") ? "srv" :
      typeof uri === "string" && uri.startsWith("mongodb://") ? "standard" : "unknown";
    stage("uri-validation");
    const target = parseTarget(uri);
    stage("dns-srv");
    const members = await approvedMembers(target, lookup);
    stage("mongo-connect-auth");
    client = makeClient(uri);
    await client.connect();
    stage("replica-hello");
    await assertConnectedTarget(client, target, members);
    const db = client.db(CONTROL_DATABASE, { readConcern: { level: "majority" }, writeConcern: MAJORITY });
    return await provisionControl(db, { checkOnly, catalogOnly, stage });
  } catch (error) {
    const message = error instanceof ProvisionError ? error.message : "Recovery-control provisioning stopped at the reported stage.";
    const classification = classifyError(error);
    const diagnostic = {
      status: "failed", stage: currentStage, source, format, ...classification,
      message, action: CATEGORY_ACTIONS[classification.category] || STAGE_ACTIONS[currentStage]
    };
    if (currentStage === "collection-inventory") {
      diagnostic.command = "listCollections";
      diagnostic.database = CONTROL_DATABASE;
      diagnostic.commandShape = "minimal_full_metadata";
      diagnostic.reason = error instanceof ProvisionError ? "namespace_metadata_rejected" : safeCatalogReason(error);
    }
    report(diagnostic);
    throw Object.assign(new ProvisionError(message), { diagnostic });
  } finally {
    await client?.close().catch(() => {});
  }
}

if (require.main === module) {
  main(process.argv.slice(2), { report: (diagnostic) => console.error(JSON.stringify(diagnostic)) })
    .then((result) => console.log(JSON.stringify(result, null, 2))).catch((error) => {
      if (!(error instanceof ProvisionError)) console.error("Recovery-control provisioning refused or failed.");
      process.exitCode = 1;
    });
}

module.exports = { main };
