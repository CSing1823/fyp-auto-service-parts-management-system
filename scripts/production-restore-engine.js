"use strict";

const { createHash } = require("node:crypto");
const { BSON } = require("mongoose").mongo;
const preflight = require("./production-restore-preflight");
const { restoredService, preserveEvidence, reminderHoldKeys, HOLDS, EVIDENCE } = require("./production-restore-sms");

const JOBS = "productionRestoreJobs";
const PROOFS = "productionRestoreVerifications";
const BATCH_COUNT = 50;
const BATCH_BYTES = 4 * 1024 * 1024;

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function jobId(operation) {
  return `${operation.id}:${operation.epoch}`;
}

async function* batches(documents) {
  let group = [];
  let bytes = 0;
  for await (const doc of documents) {
    const size = BSON.calculateObjectSize(doc);
    if (size > BATCH_BYTES) throw new Error("A document exceeds the production recovery batch limit.");
    if (group.length === BATCH_COUNT || bytes + size > BATCH_BYTES) {
      yield group;
      group = [];
      bytes = 0;
    }
    group.push(doc);
    bytes += size;
  }
  if (group.length) yield group;
}

function verifyBusinessRecord(name, doc) {
  if (!Object.hasOwn(doc, "_id")) throw new Error("A business record is missing its identifier.");
  const date = (field) => typeof doc[field] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(doc[field]);
  if (name === "Vehicles&Services" &&
      (!date("serviceDate") || !date("reminderDate") || !date("nextOilServiceDueDate") ||
        doc.serviceDate > doc.reminderDate || doc.reminderDate >= doc.nextOilServiceDueDate ||
        typeof doc.vehiclePlateNumber !== "string" || !doc.vehiclePlateNumber.trim())) {
    throw new Error("A service record has an unsupported vehicle or reminder relationship.");
  }
  if (name === "customerEnquiries" && (!date("date") || !date("followUpDate"))) {
    throw new Error("An enquiry has an unsupported follow-up date.");
  }
}

async function* plannedDocuments(staged, name) {
  for await (const doc of preflight.orderedDocuments(staged.stagingDb.collection(name))) {
    verifyBusinessRecord(name, doc);
    const planned = name === "Vehicles&Services" ? restoredService(doc) : doc;
    if (BSON.calculateObjectSize(planned) > BATCH_BYTES) throw new Error("A planned record exceeds the batch size limit.");
    yield planned;
  }
}

async function expectMaintenance(gate, operation) {
  const state = await gate.status();
  if (state.mode !== "MAINTENANCE" || state.permitCount !== 0 || state.operation?.id !== operation.id ||
      state.epoch !== operation.epoch) throw new Error("The approved, fully drained maintenance epoch is required.");
  return state.operation;
}

async function prepareExecution({ staged, gate, operation, destination, recoveryOf }) {
  const active = await expectMaintenance(gate, operation);
  if (!recoveryOf && active.recoveredBy) throw new Error("An interrupted operation requires the recovery action.");
  if (recoveryOf && (!active.recoveredBy || recoveryOf.operationId !== operation.id || recoveryOf.epoch >= operation.epoch ||
      recoveryOf.destination !== destination || recoveryOf.pin?.sha256 !== staged.archive.sha256)) {
    throw new Error("Recovery requires the pinned archive and a separately opened recovery epoch.");
  }
  const entries = staged.plan.entries.filter((entry) => entry.action === "replace" &&
    (!recoveryOf || recoveryOf.targets.some(({ name }) => name === entry.name)));
  if (!entries.length || entries.some(({ name }) => !preflight.BUSINESS_COLLECTIONS.includes(name)) ||
      (recoveryOf && entries.length !== recoveryOf.targets.length)) throw new Error("No complete approved business recovery scope.");
  const targets = [];
  for (const entry of entries) {
    const expected = await preflight.digestDocuments(plannedDocuments(staged, entry.name));
    if (expected.count !== entry.count) throw new Error("Staging changed while planning recovery.");
    targets.push({ name: entry.name, ...expected, schemaDigest: entry.schemaDigest });
  }
  return {
    operationId: operation.id, epoch: operation.epoch, destination, archiveSha256: staged.archive.sha256,
    planDigest: digest({ plan: staged.planDigest, targets, recoveryOf: recoveryOf?._id || null }),
    action: recoveryOf ? "recover-production" : "restore-production", targets
  };
}

async function executeProductionRestore({ gate, operation, app, control, staged, intent, authenticate, pinBackup,
  revalidatePin, recoveryOf = null, assertHandoff = async () => {}, markFailure = async () => {} }) {
  const state = await expectMaintenance(gate, operation);
  if (app.databaseName !== "fyp_db" || !intent.destination || !state) throw new Error("Invalid production recovery target.");
  const recomputedIntent = await prepareExecution({ staged, gate, operation, destination: intent.destination, recoveryOf });
  if (digest(recomputedIntent) !== digest(intent)) throw new Error("The selected recovery plan has changed.");
  await staged.revalidateStaging();
  const approval = await authenticate(intent);
  const _id = jobId(operation);
  const jobs = control.collection(JOBS);
  const replaced = new Set(intent.targets.map(({ name }) => name));
  let stage = "authorization";
  let claimed = false;
  const write = (work) => gate.withExecutionWrite(operation, work);
  async function checkpoint(fields, session) {
    const result = await jobs.updateOne({ _id }, { $set: { ...fields, updatedAt: new Date() } }, { session });
    if (result.matchedCount !== 1) throw new Error("The durable restore job is unavailable.");
  }
  try {
    await gate.withExecutionWrite(operation, async (session) => {
      await assertHandoff(session);
      await approval.consume(session);
      await jobs.insertOne({
        _id, ...intent, stage, actor: approval.actor, device: approval.device,
        recoveryOf: recoveryOf?._id || null, startedAt: new Date()
      }, { session });
    }, { requireProductionVerification: true });
    claimed = true;

    stage = "pre-restore-backup";
    await write((session) => checkpoint({ stage }, session));
    const pin = recoveryOf ? recoveryOf.pin : await pinBackup(operation);
    const pinned = await revalidatePin(pin, intent);
    if (pinned.sha256 !== pin.sha256) throw new Error("The pinned pre-restore archive changed.");
    const preserved = {};
    for (const name of preflight.PRESERVED_COLLECTIONS) {
      preserved[name] = await preflight.digestCollection(app.collection(name));
    }
    const live = await preflight.inspectDatabase(app, { mode: "destination" });
    const untouched = {};
    for (const name of preflight.BUSINESS_COLLECTIONS) {
      const entry = live[name];
      const planned = staged.destinationInventory[name];
      if (entry?.schemaDigest !== planned?.schemaDigest || entry?.digest !== planned?.digest || entry?.count !== planned?.count) {
        throw new Error("The drained business baseline changed after archive inspection.");
      }
      if (!replaced.has(name)) untouched[name] = entry ? { digest: entry.digest, count: entry.count, schemaDigest: entry.schemaDigest } : null;
    }
    await write((session) => checkpoint({ pin, preserved, untouched, stage }, session));

    if (intent.targets.some(({ name }) => name === "Vehicles&Services")) {
      stage = "sms-evidence";
      for (const [source, database] of [["current", app], ["archive", staged.stagingDb]]) {
        let recorded = 0;
        for await (const group of batches(preflight.orderedDocuments(database.collection("Vehicles&Services")))) {
          await write(async (session) => {
            for (const record of group) await preserveEvidence(control, { operation, source, record, session });
            await checkpoint({ stage, [`smsEvidenceCounts.${source}`]: recorded + group.length }, session);
          });
          recorded += group.length;
        }
      }
    }

    await staged.revalidateStaging();
    for (const target of intent.targets) {
      const collection = app.collection(target.name);
      stage = `delete:${target.name}`;
      let removed = 0;
      for (;;) {
        const deleted = await write(async (session) => {
          const docs = await collection.find({}, { ...preflight.BSON_READ_OPTIONS, session, projection: { _id: 1 } })
            .limit(BATCH_COUNT).toArray();
          if (!docs.length) return 0;
          const filter = { _id: { $in: docs.map(({ _id }) => _id) } };
          if (BSON.calculateObjectSize(filter) > BATCH_BYTES) throw new Error("Destination identifiers exceed the batch byte limit.");
          const result = await collection.deleteMany(filter, { session });
          if (result.deletedCount !== docs.length) throw new Error("The destination changed during recovery.");
          await checkpoint({ stage, removed: removed + result.deletedCount }, session);
          return result.deletedCount;
        });
        if (!deleted) break;
        removed += deleted;
      }
      stage = `insert:${target.name}`;
      let inserted = 0;
      for await (const group of batches(plannedDocuments(staged, target.name))) {
        await write(async (session) => {
          const result = await collection.insertMany(group, { ordered: true, session });
          if (result.insertedCount !== group.length) throw new Error("A recovery batch was incomplete.");
          await checkpoint({ stage, inserted: inserted + group.length }, session);
        });
        inserted += group.length;
      }
      if (inserted !== target.count) throw new Error("Staging changed during recovery.");
    }

    for (const name of preflight.TEMPORARY_COLLECTIONS) {
      stage = `invalidate:${name}`;
      for (;;) {
        const count = await write(async (session) => {
          const collection = app.collection(name);
          const rows = await collection.find({}, { session, projection: { _id: 1 } }).limit(BATCH_COUNT).toArray();
          if (rows.length) await collection.deleteMany({ _id: { $in: rows.map(({ _id }) => _id) } }, { session });
          await checkpoint({ stage }, session);
          return rows.length;
        });
        if (!count) break;
      }
    }
    stage = "awaiting-verification";
    await write((session) => checkpoint({ stage }, session));
    return { id: _id, stage };
  } catch {
    // A failed claim can also have committed despite an unavailable acknowledgement.
    // The gate remains closed and an existing claim never authorizes another attempt.
    if (claimed) await markFailure(stage, approval).catch(() => {});
    throw new Error(`Production recovery stopped at ${stage}. Inspect the durable job and maintenance state.`);
  }
}

async function verifyProductionRestore({ gate, operation, app, control, deployment, destination }) {
  const active = await expectMaintenance(gate, operation);
  const _id = jobId(operation);
  const job = await control.collection(JOBS).findOne({ _id, stage: "awaiting-verification", destination });
  if (!job || app.databaseName !== "fyp_db") throw new Error("The restore job is not ready for independent verification.");
  const inventory = await preflight.inspectDatabase(app, { mode: "destination" });
  for (const { name, digest: expected, count, schemaDigest } of job.targets) {
    const actual = inventory[name];
    if (!actual || actual.count !== count || actual.digest !== expected || actual.schemaDigest !== schemaDigest) {
      throw new Error(`Recovery data or schema verification failed for ${name}.`);
    }
    for await (const doc of preflight.orderedDocuments(app.collection(name))) {
      verifyBusinessRecord(name, doc);
      if (name !== "Vehicles&Services") continue;
      const keys = reminderHoldKeys(doc);
      if (doc.productionSmsHold !== true || doc.smsReminderStatus !== "Unknown" ||
          await control.collection(HOLDS).countDocuments({ _id: { $in: keys } }) !== keys.length ||
          !(await control.collection(EVIDENCE).findOne({
            _id: `${operation.id}:${operation.epoch}:archive:${keys[0]}`
          }, { projection: { _id: 1 } }))) throw new Error("Restored reminder evidence or holds are incomplete.");
    }
  }
  for (const [name, expected] of Object.entries(job.untouched)) {
    const actual = inventory[name];
    if (expected ? !actual || actual.digest !== expected.digest || actual.count !== expected.count ||
        actual.schemaDigest !== expected.schemaDigest : Boolean(actual)) throw new Error(`An untouched business collection changed: ${name}.`);
  }
  if (job.targets.some(({ name }) => name === "Vehicles&Services")) {
    for (const source of ["current", "archive"]) {
      const evidenceCount = await control.collection(EVIDENCE).countDocuments({ operationId: operation.id, epoch: operation.epoch, source });
      if (evidenceCount !== (job.smsEvidenceCounts?.[source] || 0)) throw new Error("SMS evidence inventory is incomplete.");
    }
  }
  for (const name of preflight.PRESERVED_COLLECTIONS) {
    if (digest(await preflight.digestCollection(app.collection(name))) !== digest(job.preserved[name])) {
      throw new Error(`A preserved account collection changed: ${name}.`);
    }
  }
  for (const name of preflight.TEMPORARY_COLLECTIONS) {
    if (await app.collection(name).findOne({}, { projection: { _id: 1 } })) throw new Error("Temporary access artifacts remain.");
  }
  if ((await expectMaintenance(gate, operation)).writeRevision !== active.writeRevision) {
    throw new Error("The execution revision changed during verification.");
  }
  const report = JSON.stringify({
    result: "pass", deployment, operationId: operation.id, epoch: operation.epoch, writeRevision: active.writeRevision,
    job: _id, destination, planDigest: job.planDigest,
    evidence: { controlState: "active fenced epoch", drain: "zero durable permits", writerFencing: "stable gate revision",
      operationsReconciled: "BSON, schemas, accounts, temporary access and SMS holds verified" }
  }, null, 2);
  const reportDigest = createHash("sha256").update(report).digest("hex");
  const proofs = control.collection(PROOFS);
  const previous = await proofs.findOne({ _id });
  if (previous && previous.reportDigest !== reportDigest) throw new Error("A different verification proof already exists for this epoch.");
  if (!previous) await proofs.insertOne({
    _id, reportDigest, writeRevision: active.writeRevision, passed: true, report
  }, { writeConcern: { w: "majority" } });
  return report;
}

module.exports = { JOBS, PROOFS, jobId, prepareExecution, executeProductionRestore, verifyProductionRestore };
