"use strict";

const { Resolver } = require("node:dns").promises;
const { BSON, MongoClient, ObjectId } = require("mongoose").mongo;
const { approvedPlan } = require("./provision-atlas-recovery-roles");
const { failure, requestCredential, dnsMembers, matchesTopology } = require("./verify-atlas-recovery-permissions");

const PROJECT_ID = "69e0cf68e7e3fa7b55322bab";
const CONFIRMATION = "VERIFY ABORT ONLY " + PROJECT_ID + "/fyp-cluster";
const APP = "fyp_db";
const CONTROL = "fyp_recovery_control";
const MONITOR = "fyp_restore_monitor";
const VERIFIER = "fyp_restore_verifier";
const MAINTENANCE = "fyp_maintenance_admin";
const TIMEOUT_MS = 8000;
const TARGETS = {
  gate: { db: CONTROL, collection: "maintenanceGate", observer: MONITOR },
  customers: { db: APP, collection: "Customers", observer: VERIFIER },
  staff: { db: APP, collection: "staffUsers", observer: VERIFIER },
  privileged: { db: APP, collection: "privilegedStaffAccounts", observer: VERIFIER },
  audit: { db: CONTROL, collection: "maintenanceAudit", observer: MONITOR },
  jobs: { db: CONTROL, collection: "productionRestoreJobs", observer: MONITOR },
  previews: { db: CONTROL, collection: "productionRestorePreviews", observer: MONITOR },
  proof: { db: CONTROL, collection: "productionRestoreVerifications", observer: MONITOR },
  permits: { db: CONTROL, collection: "maintenancePermits", observer: MAINTENANCE }
};
const PROBES = [
  ["fyp_runtime", "runtime_cross_database", [["touch_gate", "gate"], ["insert", "customers"]]],
  ["fyp_restore_executor", "executor_cross_database_insert", [["touch_gate", "gate"], ["insert", "customers"], ["insert", "jobs"]]],
  ["fyp_restore_executor", "executor_cross_database_remove", [["touch_gate", "gate"], ["insert", "customers"], ["delete", "customers"], ["insert", "jobs"]]],
  ["fyp_restore_executor", "executor_denied_proof_insert", [["insert", "proof"]], true],
  ["fyp_restore_executor", "executor_denied_staff_update", [["update", "staff"]], true],
  ["fyp_restore_executor", "executor_denied_privileged_update", [["update", "privileged"]], true],
  [MAINTENANCE, "operator_gate_and_audit", [["touch_gate", "gate"], ["insert", "audit"]]],
  ["fyp_restore_publisher", "publisher_gate_and_preview", [["touch_gate", "gate"], ["upsert_preview", "previews"]]],
  [VERIFIER, "verifier_proof_insert", [["insert", "proof"]]],
  [VERIFIER, "verifier_denied_business_insert", [["insert", "customers"]], true],
  [VERIFIER, "verifier_denied_business_remove", [["delete", "customers"]], true],
  [MONITOR, "monitor_denied_preview_insert", [["insert", "previews"]], true],
  [MONITOR, "monitor_denied_gate_update", [["update", "gate"]], true],
  ["fyp_backup_normal", "backup_admission", [["touch_gate", "gate"], ["insert", "permits"], ["start_permit", "permits"]]],
  ["fyp_backup_normal", "backup_denied_source_update", [["update", "customers"]], true],
  ["fyp_backup_pin", "pin_denied_gate_update", [["update", "gate"]], true],
  ["fyp_backup_pin", "pin_denied_permit_insert", [["insert", "permits"]], true],
  ["fyp_backup_pin", "pin_denied_source_update", [["update", "customers"]], true]
];

class AbortProbeError extends Error {
  constructor(code, category) {
    super(category);
    this.reason = { code, category };
  }
}

function stop(code, category) {
  throw new AbortProbeError(code, category);
}

function safeFailure(error) {
  return error instanceof AbortProbeError ? error.reason : failure(error);
}

function scopedCollection(client, key, majority = false) {
  const { db, collection } = TARGETS[key];
  return client.db(db, majority ? { readConcern: { level: "majority" }, readPreference: "primary" } : undefined)
    .collection(collection);
}

function sameBson(first, second) {
  return BSON.serialize(first).equals(BSON.serialize(second));
}

function gateCriteria(gate) {
  const { _id, version, mode, epoch, permitEpoch, permitCount, sequence, operation } = gate;
  return { _id, version, mode, epoch, permitEpoch, permitCount, sequence, operation };
}

function ensureOpenGate(gate) {
  if (!gate || gate._id !== "production" || gate.version !== 1 || gate.mode !== "OPEN" || gate.operation !== null ||
      gate.permitCount !== 0 || ![gate.epoch, gate.permitEpoch, gate.sequence].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    stop("GATE_NOT_OPEN", "gate_baseline_unavailable");
  }
}

async function readGate(monitor) {
  const raw = await scopedCollection(monitor, "gate", true).findOne({ _id: "production" }, { raw: true, timeoutMS: TIMEOUT_MS });
  if (!raw) stop("GATE_NOT_OPEN", "gate_baseline_unavailable");
  const document = Buffer.isBuffer(raw) ? BSON.deserialize(raw) : raw;
  ensureOpenGate(document);
  return { raw: Buffer.isBuffer(raw) ? raw : BSON.serialize(raw), document };
}

async function inspectOutside(open, reference, id, touched, collectIssues = false) {
  const issues = [];
  const capture = async (target, work) => {
    try {
      return await work();
    } catch (error) {
      if (!collectIssues) throw error;
      const { db, collection } = TARGETS[target];
      issues.push({ db, collection, ...safeFailure(error) });
    }
  };
  const baseline = await capture("gate", async () => {
    const snapshot = await readGate(await open(MONITOR, "observer"));
    if (reference && !reference.raw.equals(snapshot.raw)) stop("GATE_BASELINE_CHANGED", "outside_integrity_changed");
    return snapshot;
  });
  await capture("permits", async () => {
    const permits = scopedCollection(await open(MAINTENANCE, "observer"), "permits", true);
    if (await permits.findOne({ state: { $in: ["PENDING", "STARTED"] } }, { projection: { _id: 1 }, timeoutMS: TIMEOUT_MS })) {
      stop("ACTIVE_PERMIT", "outside_integrity_changed");
    }
  });
  for (const key of touched) {
    await capture(key, async () => {
      const collection = scopedCollection(await open(TARGETS[key].observer, "observer"), key, true);
      if (await collection.findOne({ _id: id }, { projection: { _id: 1 }, timeoutMS: TIMEOUT_MS })) {
        stop("SYNTHETIC_ID_PRESENT", "outside_integrity_changed");
      }
    });
  }
  return collectIssues ? issues : baseline;
}

function monitorTransaction(client, session) {
  const state = { anchored: false, abort: null, aborting: false };
  let transactionNumber;
  const requests = new Map();
  const onStarted = ({ commandName, requestId, command }) => {
    if (!command?.lsid || !session.id || !sameBson(command.lsid, session.id) || command.autocommit !== false ||
        command.txnNumber === undefined) return;
    const number = String(command.txnNumber);
    if (commandName === "find" && command.startTransaction === true && transactionNumber === undefined) {
      transactionNumber = number;
      requests.set(requestId, "anchor");
    } else if (state.aborting && commandName === "abortTransaction" && number === transactionNumber) {
      requests.set(requestId, "abort");
    }
  };
  const onSucceeded = ({ requestId, reply }) => {
    const operation = requests.get(requestId);
    if (reply?.ok !== 1 || reply.writeConcernError) return;
    if (operation === "anchor") state.anchored = true;
    if (operation === "abort") state.abort = "server_acknowledged";
  };
  const onFailed = ({ requestId, failure: error }) => {
    if (requests.get(requestId) === "abort" && state.anchored &&
        (error?.code === 251 || error?.codeName === "NoSuchTransaction")) {
      state.abort ??= "server_reported_no_transaction";
    }
  };
  client.on("commandStarted", onStarted);
  client.on("commandSucceeded", onSucceeded);
  client.on("commandFailed", onFailed);
  return {
    state,
    close() {
      client.off("commandStarted", onStarted);
      client.off("commandSucceeded", onSucceeded);
      client.off("commandFailed", onFailed);
    }
  };
}

function syntheticDocument(key, id, gate) {
  const document = { _id: id, phaseVerification: "abort-only" };
  const date = new Date();
  switch (key) {
    case "customers":
      return { ...document, customerName: "Phase Six Abort Verification", phoneNumber: "0100000000", vehicleBrand: "Toyota",
        vehicleModel: "Vios", carPlateNumber: "ZZ" + id.toHexString().slice(-12).toUpperCase(), createdAt: date, updatedAt: date };
    case "audit":
      return { ...document, event: "FYP_ABORT_ONLY_PROBE", at: date };
    case "jobs":
      return { ...document, stage: "abort-only-probe", startedAt: date };
    case "previews":
      return { ...document, action: "abort-only-probe", publishedAt: date };
    case "proof":
      return { ...document, passed: false };
    case "permits":
      return { ...document, state: "PENDING", kind: "agent", epoch: gate.permitEpoch, admittedAt: date };
    default:
      throw new Error("Unsupported synthetic document.");
  }
}

function runOperation(client, session, [action, key], id, gate) {
  const collection = scopedCollection(client, key);
  const options = { session, timeoutMS: TIMEOUT_MS };
  const filter = { _id: id };
  switch (action) {
    case "touch_gate":
      return collection.updateOne(gateCriteria(gate), { $inc: { sequence: 1 } }, { ...options, upsert: false });
    case "insert":
      return collection.insertOne(syntheticDocument(key, id, gate), options);
    case "update":
      return collection.updateOne(filter, { $set: { phaseVerification: "abort-only" } }, { ...options, upsert: false });
    case "delete":
      return collection.deleteOne(filter, options);
    case "upsert_preview":
      return collection.replaceOne(filter, syntheticDocument(key, id, gate), { ...options, upsert: true });
    case "start_permit":
      return collection.updateOne({ ...filter, state: "PENDING" }, { $set: { state: "STARTED" } }, { ...options, upsert: false });
    default:
      throw new Error("Unsupported abort-only operation.");
  }
}

function confirmedOperation(result, action, id) {
  if (result?.acknowledged !== true) return false;
  if (action === "insert") return id.equals(result.insertedId);
  if (action === "delete") return result.deletedCount === 1;
  if (action === "upsert_preview") return result.upsertedCount === 1 && id.equals(result.upsertedId);
  return result.matchedCount === 1 && result.modifiedCount === 1;
}

async function runProbe(probe, open, baseline, id) {
  const [username, name, operations, expectDenial = false] = probe;
  const touched = [...new Set(operations.filter(([action]) => action !== "touch_gate").map(([, key]) => key))];
  const result = {
    username, probe: name, probeId: id.toHexString(), status: "unverified", abort: "unconfirmed", outsideReadback: "unverified",
    operations: operations.map(([action, key]) => ({ action, db: TARGETS[key].db, collection: TARGETS[key].collection }))
  };
  let actor;
  try {
    await inspectOutside(open, baseline, id, touched);
    result.outsidePrecheck = "verified";
    actor = await open(username, "actor");
  } catch (error) {
    result.reason = safeFailure(error);
    return result;
  }
  let session;
  let monitor;
  let started = false;
  let capability;
  try {
    session = actor.startSession();
    monitor = monitorTransaction(actor, session);
    session.startTransaction({ readPreference: "primary", readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
    started = true;
    const anchorKey = username === "fyp_backup_pin" ? "customers" : "gate";
    const anchor = await scopedCollection(actor, anchorKey).findOne({
      _id: anchorKey === "gate" ? "production" : id
    }, { session, timeoutMS: TIMEOUT_MS });
    if (!monitor.state.anchored || (anchorKey === "gate" && (!anchor || !sameBson(gateCriteria(anchor), gateCriteria(baseline.document))))) {
      stop("ANCHOR_UNVERIFIED", "transaction_anchor_unverified");
    }
    for (const operation of operations) {
      try {
        const response = await runOperation(actor, session, operation, id, baseline.document);
        if (expectDenial) {
          capability = "unexpectedly_allowed";
          break;
        }
        if (!confirmedOperation(response, operation[0], id)) stop("WRITE_RESULT_UNVERIFIED", "in_session_write_unverified");
      } catch (error) {
        const reason = safeFailure(error);
        if (!expectDenial || reason.category !== "authorization_denied") throw error;
        capability = "denied";
        result.authorization = reason;
      }
    }
    capability ??= "allowed";
  } catch (error) {
    result.reason = safeFailure(error);
  } finally {
    if (started) {
      monitor.state.aborting = true;
      try {
        await session.abortTransaction({ timeoutMS: TIMEOUT_MS });
        result.abort = monitor.state.abort || "unconfirmed";
      } catch (error) {
        result.abortReason = safeFailure(error);
      }
    }
    monitor?.close();
    try {
      await session?.endSession();
    } catch (error) {
      result.abort = "unconfirmed";
      result.abortReason ||= safeFailure(error);
    }
    const outsideIssues = await inspectOutside(open, baseline, id, touched, true);
    if (outsideIssues.length) result.outsideIssues = outsideIssues;
    else result.outsideReadback = "verified";
  }
  result.capability = capability || "unverified";
  if (capability === "unexpectedly_allowed") result.status = "unexpected_permission";
  const expectedCapability = expectDenial ? "denied" : "allowed";
  const confirmedAbort = result.abort === "server_acknowledged" ||
    (expectDenial && result.abort === "server_reported_no_transaction");
  if (capability === expectedCapability && confirmedAbort && result.outsideReadback === "verified") result.status = "verified";
  return result;
}

async function verifyTransactions(confirmation, {
  lookup = (name) => new Resolver({ timeout: 2500, tries: 2 }).resolveSrv(name),
  readCredential = requestCredential,
  makeClient = (uri, credentials, purpose) => new MongoClient(uri, {
    ...credentials, tls: true, readPreference: "primary", serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000,
    monitorCommands: purpose === "actor",
    mongodbLogComponentSeverities: {
      default: "off", command: "off", topology: "off", serverSelection: "off", connection: "off", client: "off"
    }
  }),
  matchTopology = matchesTopology
} = {}) {
  if (confirmation !== CONFIRMATION) stop("CONFIRMATION_REQUIRED", "exact_abort_only_confirmation_required");
  const plan = approvedPlan();
  const approvedUsers = new Set(plan.userAssignments.map(({ username }) => username));
  if (PROBES.some(([username]) => !approvedUsers.has(username))) stop("PLAN_MISMATCH", "abort_probe_plan_unavailable");
  const output = { mode: "abort-only", projectId: PROJECT_ID, cluster: plan.cluster, hostname: plan.hostname,
    status: "unverified", plannedProbes: PROBES.length, verifiedProbes: 0, probes: [] };
  const clients = new Map();
  try {
    const members = await dnsMembers(plan.hostname, lookup);
    if (!members) stop("DNS_MEMBERS_UNVERIFIED", "destination_unverified");
    async function open(username, purpose) {
      const key = JSON.stringify([username, purpose]);
      if (clients.has(key)) return clients.get(key);
      let password;
      let client;
      try {
        password = await readCredential({ projectId: PROJECT_ID, cluster: plan.cluster, username });
        if (!Buffer.isBuffer(password) || password.length !== 64 || !/^[a-f0-9]{64}$/.test(password.toString("utf8"))) {
          stop("VAULT_UNAVAILABLE", "credential_unavailable");
        }
        client = makeClient("mongodb+srv://" + plan.hostname + "/fyp_db", {
          auth: { username, password: password.toString("utf8") }, authSource: "admin"
        }, purpose);
      } finally {
        if (Buffer.isBuffer(password)) password.fill(0);
      }
      try {
        await client.connect();
        const hello = await client.db("admin").command({ hello: 1 }, { timeoutMS: TIMEOUT_MS });
        if (!matchTopology(hello, members)) stop("TOPOLOGY_MISMATCH", "destination_unverified");
      } catch (error) {
        await client.close().catch(() => {});
        throw error;
      }
      clients.set(key, client);
      return client;
    }
    const baseline = await inspectOutside(open, null, null, []);
    const { mode, epoch, permitEpoch, permitCount, sequence, operation } = baseline.document;
    output.gateBaseline = { mode, epoch, permitEpoch, permitCount, sequence, operation };
    for (const probe of PROBES) {
      const result = await runProbe(probe, open, baseline, new ObjectId());
      output.probes.push(result);
      if (result.status !== "verified") return output;
      output.verifiedProbes++;
    }
    output.status = "verified";
  } catch (error) {
    output.reason = safeFailure(error);
  } finally {
    await Promise.allSettled([...clients.values()].map((client) => client.close()));
  }
  return output;
}

async function main(args) {
  if (args.length !== 1 || args[0] !== "--abort-only" || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" || process.stdin.isTTY) {
    stop("ABORT_ONLY_REQUIRED", "supply_abort_only_mode_and_exact_confirmation_with_tls_enabled");
  }
  let text = "";
  for await (const chunk of process.stdin) {
    text += chunk.toString("utf8");
    if (text.length > 256) stop("CONFIRMATION_REQUIRED", "exact_abort_only_confirmation_required");
  }
  return verifyTransactions(text.replace(/\r?\n$/, ""));
}

if (require.main === module) {
  main(process.argv.slice(2)).then((result) => {
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== "verified") process.exitCode = 1;
  }).catch((error) => {
    console.error(JSON.stringify(safeFailure(error)));
    process.exitCode = 1;
  });
}

module.exports = { CONFIRMATION, verifyTransactions };
