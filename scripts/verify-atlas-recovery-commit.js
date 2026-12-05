"use strict";

const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { Resolver } = require("node:dns").promises;
const { join } = require("node:path");
const { BSON, MongoClient, ObjectId } = require("mongoose").mongo;
const { approvedPlan } = require("./provision-atlas-recovery-roles");
const { failure, requestCredential, dnsMembers, matchesTopology } = require("./verify-atlas-recovery-permissions");

const PROJECT_ID = "69e0cf68e7e3fa7b55322bab";
const CLUSTER = "fyp-cluster";
const CONFIRMATION = "VERIFY COMMIT AND CLEANUP " + PROJECT_ID + "/" + CLUSTER;
const DIRECTORY = join(__dirname, "..", ".fyp-recovery");
const JOURNAL_PATH = join(DIRECTORY, "stage-c-commit-journal.jsonl");
const LOCK_PATH = join(DIRECTORY, "stage-c-commit.lock");
const JOURNAL_LIMIT = 1024 * 1024;
const TIMEOUT_MS = 8000;
const ACTORS = ["fyp_runtime", "fyp_restore_executor"];
const EVENTS = new Set(["run_started", "phase_intent", "commit_requested", "phase_verified", "run_unresolved", "run_completed"]);
const COMMIT_STATES = new Set(["server_acknowledged_majority", "unconfirmed", "not_requested"]);
const SYNTHETIC_STATES = new Set(["absent", "matches", "different", "unverified"]);
const ROLES = new Set(ACTORS);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

class CommitVerificationError extends Error {
  constructor(code, category) {
    super(category);
    this.reason = { code, category };
  }
}

function refuse(code, category) {
  throw new CommitVerificationError(code, category);
}

function safeFailure(error) {
  return error instanceof CommitVerificationError ? error.reason : failure(error);
}

function authorizeJournal() {
  const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const helper = join(__dirname, "atlas-recovery-user-vault.ps1");
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", helper], {
    input: JSON.stringify({ operation: "verify-journal", projectId: PROJECT_ID, cluster: CLUSTER }) + "\n",
    encoding: "utf8", windowsHide: true, timeout: 20000, maxBuffer: 16384
  });
  if (result.error || result.status !== 0) refuse("JOURNAL_NOT_PROTECTED", "journal_protection_unverified");
  try {
    const output = JSON.parse(result.stdout.replace(/^\uFEFF/, ""));
    if (Object.keys(output).length === 1 && output.status === "verified") return;
  } catch {
    // Never forward output from the vault helper.
  }
  refuse("JOURNAL_NOT_PROTECTED", "journal_protection_unverified");
}

function statDirect(path, directory = false) {
  try {
    const stat = fs.lstatSync(path);
    const compare = (value) => process.platform === "win32" ? value.toLowerCase() : value;
    if (!(directory ? stat.isDirectory() : stat.isFile()) || stat.isSymbolicLink() ||
        compare(fs.realpathSync(path)) !== compare(path)) refuse("JOURNAL_UNSAFE_PATH", "journal_protection_unverified");
    return stat;
  } catch (error) {
    if (error?.code === "ENOENT" && !directory) return null;
    throw error;
  }
}

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function safeSynthetic(entry, runId) {
  return entry && ROLES.has(entry.username) && typeof entry.probeId === "string" && /^[a-f0-9]{24}$/.test(entry.probeId) &&
    entry.marker === "fyp-stage-c:" + runId + ":" + entry.username &&
    typeof entry.documentSha256 === "string" && /^[a-f0-9]{64}$/.test(entry.documentSha256);
}

function isDigest(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function plannedJournalEvents(sequence) {
  return ACTORS.flatMap((username) => ["insert", "cleanup"].flatMap((phase) => {
    const expectedSequence = ++sequence;
    return ["phase_intent", "commit_requested", "phase_verified"].map((event) => ({ event, username, phase, expectedSequence }));
  }));
}

function readJournal() {
  const stat = statDirect(JOURNAL_PATH);
  if (!stat) return [];
  if (!stat.size || stat.size > JOURNAL_LIMIT) refuse("JOURNAL_INVALID", "journal_review_required");
  const text = fs.readFileSync(JOURNAL_PATH, "utf8");
  if (!text.endsWith("\n")) refuse("JOURNAL_INVALID", "journal_review_required");
  let records;
  try {
    records = text.slice(0, -1).split(/\r?\n/).map(JSON.parse);
  } catch {
    refuse("JOURNAL_INVALID", "journal_review_required");
  }
  const runs = new Set();
  let active;
  let ended = true;
  let previousEvent;
  let planned;
  let cursor;
  for (const entry of records) {
    if (!entry || typeof entry.runId !== "string" || !UUID.test(entry.runId) || !EVENTS.has(entry.event)) {
      refuse("JOURNAL_INVALID", "journal_review_required");
    }
    if (entry.event === "run_started") {
      if (!ended || runs.has(entry.runId) || !Array.isArray(entry.synthetic) || entry.synthetic.length !== 2 ||
          new Set(entry.synthetic.map((item) => item?.username)).size !== 2 ||
          new Set(entry.synthetic.map((item) => item?.probeId)).size !== 2 ||
          !entry.synthetic.every((item) => safeSynthetic(item, entry.runId)) ||
          !Number.isSafeInteger(entry.baselineSequence) || entry.baselineSequence < 0 ||
          entry.baselineSequence > Number.MAX_SAFE_INTEGER - 4 || !isDigest(entry.gateInvariantSha256)) {
        refuse("JOURNAL_INVALID", "journal_review_required");
      }
      active = entry;
      planned = plannedJournalEvents(entry.baselineSequence);
      cursor = 0;
      runs.add(active.runId);
      ended = false;
    } else if (active?.runId !== entry.runId || ended || previousEvent === "run_unresolved") {
      refuse("JOURNAL_INVALID", "journal_review_required");
    } else if (entry.event === "run_completed") {
      if (cursor !== planned.length || entry.finalSequence !== active.baselineSequence + 4) {
        refuse("JOURNAL_INVALID", "journal_review_required");
      }
      ended = true;
    } else if (entry.event !== "run_unresolved") {
      const expected = planned[cursor++];
      if (!expected || Object.entries(expected).some(([field, value]) => entry[field] !== value)) {
        refuse("JOURNAL_INVALID", "journal_review_required");
      }
    }
    previousEvent = entry.event;
  }
  return records;
}

function inspectJournal() {
  authorizeJournal();
  statDirect(DIRECTORY, true);
  const lock = Boolean(statDirect(LOCK_PATH));
  const entries = readJournal();
  if (!entries.length) return { mode: "inspect", state: lock ? "unresolved_lock" : "no_journal" };
  const last = entries.at(-1);
  const start = entries.find((entry) => entry.runId === last.runId && entry.event === "run_started");
  return {
    mode: "inspect", state: !lock && last.event === "run_completed" ? "completed" : "unresolved",
    runId: last.runId, lastEvent: last.event, lock,
    baselineSequence: Number.isSafeInteger(start.baselineSequence) ? start.baselineSequence : null,
    gateInvariantSha256: isDigest(start.gateInvariantSha256) ? start.gateInvariantSha256 : null,
    unresolvedObservation: last.event === "run_unresolved" && last.observation ? {
      commit: COMMIT_STATES.has(last.observation.commit) ? last.observation.commit : null,
      gateSequence: Number.isSafeInteger(last.observation.gateSequence) ? last.observation.gateSequence : null,
      noActivePermits: typeof last.observation.noActivePermits === "boolean" ? last.observation.noActivePermits : null,
      synthetic: SYNTHETIC_STATES.has(last.observation.synthetic) ? last.observation.synthetic : null
    } : null,
    synthetic: start.synthetic.map(({ username, probeId, marker, documentSha256 }) => ({ username, probeId, marker, documentSha256 })),
    progress: entries.filter((entry) => entry.runId === last.runId && ROLES.has(entry.username) && ["insert", "cleanup"].includes(entry.phase))
      .map(({ event, username, phase, expectedSequence }) => ({
        event, username, phase, expectedSequence: Number.isSafeInteger(expectedSequence) ? expectedSequence : null
      }))
  };
}

function fileJournal() {
  let lockIdentity;
  return {
    acquire() {
      authorizeJournal();
      statDirect(DIRECTORY, true);
      if (statDirect(LOCK_PATH)) refuse("JOURNAL_LOCKED", "journal_review_required");
      const previous = readJournal().at(-1);
      if (previous && previous.event !== "run_completed") refuse("JOURNAL_UNRESOLVED", "journal_review_required");
      let descriptor;
      try {
        descriptor = fs.openSync(LOCK_PATH, "wx", 0o600);
        lockIdentity = randomUUID();
        fs.writeFileSync(descriptor, lockIdentity + "\n");
        fs.fsyncSync(descriptor);
      } catch {
        refuse("JOURNAL_LOCK_FAILED", "journal_review_required");
      } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
      }
    },
    append(record) {
      if (!lockIdentity || !statDirect(LOCK_PATH) || fs.readFileSync(LOCK_PATH, "utf8") !== lockIdentity + "\n") {
        refuse("JOURNAL_LOCK_LOST", "journal_review_required");
      }
      const current = statDirect(JOURNAL_PATH);
      const bytes = Buffer.from(JSON.stringify(record) + "\n");
      if ((current?.size ?? 0) + bytes.length > JOURNAL_LIMIT) refuse("JOURNAL_FULL", "journal_review_required");
      const fd = fs.openSync(JOURNAL_PATH, "a+", 0o600);
      try {
        if (current?.size) {
          const tail = Buffer.alloc(1);
          if (fs.readSync(fd, tail, 0, 1, current.size - 1) !== 1 || tail[0] !== 0x0a) {
            refuse("JOURNAL_INVALID", "journal_review_required");
          }
        }
        if (fs.writeSync(fd, bytes) !== bytes.length) refuse("JOURNAL_WRITE_INCOMPLETE", "journal_review_required");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    },
    release() {
      if (!lockIdentity || !statDirect(LOCK_PATH) || fs.readFileSync(LOCK_PATH, "utf8") !== lockIdentity + "\n") {
        refuse("JOURNAL_LOCK_LOST", "journal_review_required");
      }
      fs.unlinkSync(LOCK_PATH);
    }
  };
}

function scoped(client, db, collection, majority = false) {
  return client.db(db, majority ? { readConcern: { level: "majority" }, readPreference: "primary" } : undefined).collection(collection);
}

function bytes(document) {
  return Buffer.isBuffer(document) ? document : BSON.serialize(document);
}

function gateFields(gate) {
  const { _id, version, mode, epoch, permitEpoch, permitCount, sequence, operation } = gate;
  return { _id, version, mode, epoch, permitEpoch, permitCount, sequence, operation };
}

async function gateSnapshot(client, session) {
  const raw = await scoped(client, "fyp_recovery_control", "maintenanceGate", !session).findOne({ _id: "production" }, {
    ...(session && { session }), raw: true, timeoutMS: TIMEOUT_MS
  });
  if (!raw) refuse("GATE_NOT_OPEN", "gate_baseline_unavailable");
  const full = bytes(raw);
  const document = Buffer.isBuffer(raw) ? BSON.deserialize(raw) : raw;
  if (document._id !== "production" || document.version !== 1 || document.mode !== "OPEN" ||
      document.operation !== null || document.permitCount !== 0 ||
      ![document.epoch, document.permitEpoch, document.sequence].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    refuse("GATE_NOT_OPEN", "gate_baseline_unavailable");
  }
  // Preserve the BSON type and byte order of every field except the one incremented by this rehearsal.
  const invariant = BSON.deserialize(full, { promoteValues: false, promoteLongs: false, bsonRegExp: true });
  invariant.sequence = null;
  return { full, document, sequence: document.sequence, invariantHash: hash(BSON.serialize(invariant)) };
}

async function observe(open, synthetic) {
  const [gateResult, permitResult, customerResult] = await Promise.allSettled([
    (async () => gateSnapshot(await open("fyp_restore_monitor", "observer")))(),
    (async () => scoped(await open("fyp_maintenance_admin", "observer"), "fyp_recovery_control", "maintenancePermits", true)
      .findOne({ state: { $in: ["PENDING", "STARTED"] } }, { projection: { _id: 1 }, timeoutMS: TIMEOUT_MS }))(),
    (async () => synthetic ? scoped(await open("fyp_restore_verifier", "observer"), "fyp_db", "Customers", true)
      .findOne({ _id: synthetic.document._id }, { raw: true, timeoutMS: TIMEOUT_MS }) : null)()
  ]);
  const evidence = { gateSequence: null, noActivePermits: null, synthetic: "unverified", issues: [] };
  for (const [target, result] of Object.entries({ gate: gateResult, permits: permitResult, synthetic: customerResult })) {
    if (result.status === "rejected") evidence.issues.push({ target, ...safeFailure(result.reason) });
  }
  if (gateResult.status === "fulfilled") evidence.gateSequence = gateResult.value.sequence;
  if (permitResult.status === "fulfilled") evidence.noActivePermits = !permitResult.value;
  if (customerResult.status === "fulfilled") evidence.synthetic = !customerResult.value ? "absent" :
    (hash(bytes(customerResult.value)) === synthetic.documentSha256 ? "matches" : "different");
  return { gate: gateResult.value, evidence };
}

function observedState(observation, baseline, sequence, syntheticState) {
  return observation.evidence.issues.length === 0 && observation.evidence.noActivePermits === true &&
    observation.gate.invariantHash === baseline.invariantHash && observation.gate.sequence === sequence &&
    observation.evidence.synthetic === syntheticState;
}

function observeCommit(client, session) {
  let txnNumber;
  let anchored = false;
  let anchorRequest;
  const commits = new Set();
  let acknowledged = false;
  let attempted = 0;
  function started({ commandName, requestId, command }) {
    if (!command?.lsid || !session.id || !BSON.serialize(command.lsid).equals(BSON.serialize(session.id)) ||
        command.autocommit !== false || command.txnNumber === undefined) return;
    const number = String(command.txnNumber);
    if (commandName === "find" && command.startTransaction === true && txnNumber === undefined) {
      txnNumber = number;
      anchorRequest = requestId;
    }
    if (commandName === "commitTransaction" && number === txnNumber) {
      attempted++;
      if (command.writeConcern?.w === "majority") commits.add(requestId);
    }
  }
  function succeeded({ requestId, reply }) {
    if (reply?.ok !== 1 || reply.writeConcernError) return;
    if (requestId === anchorRequest) anchored = true;
    if (commits.has(requestId)) acknowledged = true;
  }
  client.on("commandStarted", started);
  client.on("commandSucceeded", succeeded);
  return {
    anchored: () => anchored,
    confirmed: () => attempted === 1 && acknowledged,
    close() {
      client.off("commandStarted", started);
      client.off("commandSucceeded", succeeded);
    }
  };
}

function makeSynthetic(runId, username) {
  const id = new ObjectId();
  const probeId = id.toHexString();
  const marker = "fyp-stage-c:" + runId + ":" + username;
  const date = new Date();
  const document = {
    _id: id, phaseVerification: marker, customerName: "Phase Six Majority Verification", phoneNumber: "0100000000",
    vehicleBrand: "Toyota", vehicleModel: "Vios", carPlateNumber: "ZZ" + probeId.slice(-12).toUpperCase(),
    createdAt: date, updatedAt: date
  };
  return { username, probeId, marker, documentSha256: hash(BSON.serialize(document)), document };
}

async function commitPhase(actor, phase, synthetic, precheck, markCommitRequested) {
  const session = actor.startSession();
  const monitor = observeCommit(actor, session);
  let requested = false;
  try {
    session.startTransaction({ readPreference: "primary", readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
    const gate = await gateSnapshot(actor, session);
    if (!monitor.anchored() || !gate.full.equals(precheck.gate.full)) refuse("ANCHOR_UNVERIFIED", "transaction_anchor_unverified");
    const options = { session, timeoutMS: TIMEOUT_MS };
    const customers = scoped(actor, "fyp_db", "Customers");
    const filter = { _id: synthetic.document._id };
    const customer = await customers.findOne(filter, { ...options, raw: true });
    if (phase === "insert" ? Boolean(customer) : !customer || hash(bytes(customer)) !== synthetic.documentSha256) {
      refuse("SYNTHETIC_PRECONDITION_FAILED", "synthetic_identity_unverified");
    }
    const advanced = await scoped(actor, "fyp_recovery_control", "maintenanceGate").updateOne(gateFields(gate.document),
      { $inc: { sequence: 1 } }, { ...options, upsert: false });
    if (!advanced.acknowledged || advanced.matchedCount !== 1 || advanced.modifiedCount !== 1) {
      refuse("GATE_WRITE_UNVERIFIED", "transaction_gate_write_unverified");
    }
    if (phase === "insert") {
      const inserted = await customers.insertOne(synthetic.document, options);
      if (!inserted.acknowledged || !synthetic.document._id.equals(inserted.insertedId)) refuse("INSERT_UNVERIFIED", "synthetic_write_unverified");
    } else {
      const removed = await customers.deleteOne({ ...filter, phaseVerification: synthetic.marker }, options);
      if (!removed.acknowledged || removed.deletedCount !== 1) refuse("DELETE_UNVERIFIED", "synthetic_write_unverified");
    }
    await markCommitRequested();
    requested = true;
    // RunCommandOperation has no retry aspect. ClientSession.commitTransaction() retries itself.
    const reply = await actor.db("admin").command({ commitTransaction: 1, writeConcern: { w: "majority" } }, {
      ...options, readPreference: "primary"
    });
    if (reply?.ok !== 1 || reply.writeConcernError || !monitor.confirmed()) {
      refuse("COMMIT_UNCONFIRMED", "majority_commit_unverified");
    }
    return { commit: "server_acknowledged_majority" };
  } catch (error) {
    if (!requested) {
      try { await session.abortTransaction({ timeoutMS: TIMEOUT_MS }); } catch { /* Outside readback follows. */ }
    }
    return { commit: requested ? "unconfirmed" : "not_requested", reason: safeFailure(error) };
  } finally {
    monitor.close();
    // The raw command leaves driver transaction state open. Session disposal can
    // send an abort against that same session; it never resubmits the commit.
    try { await session.endSession(); } catch { /* Outside readback follows. */ }
  }
}

async function verifyCommits(confirmation, {
  lookup = (name) => new Resolver({ timeout: 2500, tries: 2 }).resolveSrv(name),
  readCredential = requestCredential,
  makeClient = (uri, credentials, purpose) => new MongoClient(uri, {
    ...credentials, tls: true, readPreference: "primary", serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000,
    retryWrites: false, monitorCommands: purpose === "actor",
    mongodbLogComponentSeverities: {
      default: "off", command: "off", topology: "off", serverSelection: "off", connection: "off", client: "off"
    }
  }),
  matchTopology = matchesTopology, journal = fileJournal()
} = {}) {
  if (confirmation !== CONFIRMATION) refuse("CONFIRMATION_REQUIRED", "exact_commit_cleanup_confirmation_required");
  const plan = approvedPlan();
  const clients = new Map();
  const runId = randomUUID();
  const output = { mode: "commit-cleanup", projectId: PROJECT_ID, cluster: plan.cluster, hostname: plan.hostname,
    runId, status: "unverified", verifiedCommits: 0, probes: [] };
  let acquired = false;
  let started = false;
  let startRecorded = false;
  let completed = false;
  try {
    await journal.acquire();
    acquired = true;
    const members = await dnsMembers(plan.hostname, lookup);
    if (!members) refuse("DNS_MEMBERS_UNVERIFIED", "destination_unverified");
    async function open(username, purpose) {
      const key = JSON.stringify([username, purpose]);
      if (clients.has(key)) return clients.get(key);
      let password;
      let client;
      try {
        password = await readCredential({ projectId: PROJECT_ID, cluster: plan.cluster, username });
        if (!Buffer.isBuffer(password) || password.length !== 64 || !/^[a-f0-9]{64}$/.test(password.toString("utf8"))) {
          refuse("VAULT_UNAVAILABLE", "credential_unavailable");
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
        if (!matchTopology(hello, members)) refuse("TOPOLOGY_MISMATCH", "destination_unverified");
      } catch (error) {
        await client.close().catch(() => {});
        throw error;
      }
      clients.set(key, client);
      return client;
    }

    const initial = await observe(open, null);
    if (initial.evidence.issues.length || initial.evidence.noActivePermits !== true) {
      output.initialObservation = initial.evidence;
      refuse("UNSAFE_GATE_BASELINE", "gate_baseline_unavailable");
    }
    const baseline = initial.gate;
    if (baseline.sequence > Number.MAX_SAFE_INTEGER - 4) refuse("GATE_SEQUENCE_UNSAFE", "gate_baseline_unavailable");
    output.baselineSequence = baseline.sequence;
    const { mode, epoch, permitEpoch, permitCount, operation } = baseline.document;
    output.gateBaseline = { mode, epoch, permitEpoch, permitCount, operation, sequence: baseline.sequence };
    const synthetic = ACTORS.map((username) => makeSynthetic(runId, username));
    for (const target of synthetic) {
      if (!observedState(await observe(open, target), baseline, baseline.sequence, "absent")) {
        refuse("INITIAL_SYNTHETIC_PRECHECK_FAILED", "synthetic_identity_unverified");
      }
    }
    let sequence = baseline.sequence;
    started = true;
    await journal.append({
      event: "run_started", runId, baselineSequence: sequence, gateInvariantSha256: baseline.invariantHash,
      synthetic: synthetic.map(({ username, probeId, marker, documentSha256 }) => ({ username, probeId, marker, documentSha256 }))
    });
    startRecorded = true;
    for (const target of synthetic) {
      const actor = await open(target.username, "actor");
      for (const phase of ["insert", "cleanup"]) {
        const expectedBefore = phase === "insert" ? "absent" : "matches";
        const expectedAfter = phase === "insert" ? "matches" : "absent";
        const precheck = await observe(open, target);
        const result = { username: target.username, probeId: target.probeId, phase, expectedSequence: sequence + 1,
          before: precheck.evidence, status: "unverified" };
        output.probes.push(result);
        if (!observedState(precheck, baseline, sequence, expectedBefore)) refuse("PRECHECK_FAILED", "outside_integrity_changed");
        const metadata = { runId, username: target.username, phase, expectedSequence: sequence + 1 };
        await journal.append({ event: "phase_intent", ...metadata });
        Object.assign(result, await commitPhase(actor, phase, target, precheck,
          () => journal.append({ event: "commit_requested", ...metadata })));
        const after = await observe(open, target);
        result.after = after.evidence;
        if (result.commit !== "server_acknowledged_majority" ||
            !observedState(after, baseline, sequence + 1, expectedAfter)) {
          refuse("PHASE_UNVERIFIED", "manual_recovery_review_required");
        }
        await journal.append({ event: "phase_verified", ...metadata });
        result.status = "verified";
        output.verifiedCommits++;
        sequence++;
      }
    }
    for (const target of synthetic) {
      if (!observedState(await observe(open, target), baseline, sequence, "absent")) {
        refuse("FINAL_READBACK_UNVERIFIED", "manual_recovery_review_required");
      }
    }
    await journal.append({ event: "run_completed", runId, finalSequence: sequence });
    output.finalSequence = sequence;
    completed = true;
    output.status = "verified";
  } catch (error) {
    output.reason = safeFailure(error);
    if (startRecorded) {
      const last = output.probes.at(-1);
      const evidence = last?.after || last?.before;
      try {
        await journal.append({ event: "run_unresolved", runId, ...(evidence && { observation: {
          commit: last.commit ?? null, gateSequence: evidence.gateSequence,
          noActivePermits: evidence.noActivePermits, synthetic: evidence.synthetic
        } }) });
      } catch { /* Retain the lock if the journal cannot be written. */ }
    }
  } finally {
    await Promise.allSettled([...clients.values()].map((client) => client.close()));
    if (acquired && (!started || completed)) {
      try { await journal.release(); } catch (error) {
        output.status = "unverified";
        output.reason = safeFailure(error);
      }
    }
  }
  return output;
}

async function main(args) {
  if (args.length === 1 && args[0] === "--inspect") return inspectJournal();
  if (args.length !== 1 || args[0] !== "--commit-cleanup" || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" || process.stdin.isTTY) {
    refuse("COMMIT_CLEANUP_REQUIRED", "supply_exact_mode_and_confirmation_with_tls_enabled");
  }
  let text = "";
  for await (const chunk of process.stdin) {
    text += chunk.toString("utf8");
    if (text.length > 256) refuse("CONFIRMATION_REQUIRED", "exact_commit_cleanup_confirmation_required");
  }
  return verifyCommits(text.replace(/\r?\n$/, ""));
}

if (require.main === module) {
  main(process.argv.slice(2)).then((result) => {
    console.log(JSON.stringify(result, null, 2));
    if (result.status === "unverified") process.exitCode = 1;
  }).catch((error) => {
    console.error(JSON.stringify(safeFailure(error)));
    process.exitCode = 1;
  });
}

module.exports = { CONFIRMATION, verifyCommits, verifyCommittedTransactions: verifyCommits };
