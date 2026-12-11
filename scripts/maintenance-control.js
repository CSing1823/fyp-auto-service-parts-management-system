"use strict";

const { randomUUID } = require("node:crypto");

const CONTROL_DATABASE = "fyp_recovery_control";
const CONTROL_COLLECTIONS = Object.freeze({ gate: "maintenanceGate", permits: "maintenancePermits", audit: "maintenanceAudit" });
const GATE_ID = "production";
const MODES = new Set(["OPEN", "DRAINING", "MAINTENANCE", "RECOVERY_REQUIRED", "VERIFIED_AWAITING_RELEASE"]);
const PERMIT_KINDS = new Set(["sms", "email", "migration", "agent"]);
const CONTROL_TIMEOUT_MS = 8000;
const TRANSACTION_OPTIONS = Object.freeze({
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
  readPreference: "primary",
  maxCommitTimeMS: 5000
});
const RETRY_TRANSACTION_OPTIONS = Object.freeze({ ...TRANSACTION_OPTIONS, timeoutMS: 5000 });

class MaintenanceError extends Error {
  constructor(code, statusCode, message) {
    super(message);
    this.name = "MaintenanceError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function unavailable() {
  return new MaintenanceError("MAINTENANCE_UNAVAILABLE", 503, "Maintenance control is unavailable.");
}

function closed() {
  return new MaintenanceError("MAINTENANCE_CLOSED", 503, "The system is temporarily closed for maintenance.");
}

function conflict(message) {
  return new MaintenanceError("MAINTENANCE_CONFLICT", 409, message);
}

function denied() {
  return new MaintenanceError("MAINTENANCE_FORBIDDEN", 403, "This maintenance action is not authorized.");
}

function createInitialGate() {
  return {
    _id: GATE_ID, version: 1, mode: "OPEN", epoch: 0, permitEpoch: 0,
    permitCount: 0, sequence: 0, operation: null
  };
}

function isNaturalNumber(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validGate(gate) {
  return gate && gate.version === 1 && MODES.has(gate.mode) && isNaturalNumber(gate.sequence) &&
    isNaturalNumber(gate.epoch) && isNaturalNumber(gate.permitEpoch) && isNaturalNumber(gate.permitCount) &&
    (gate.mode === "OPEN" ? gate.operation === null :
      gate.operation && typeof gate.operation.id === "string" && gate.operation.epoch === gate.epoch &&
      typeof gate.operation.startedBy === "string" && isNaturalNumber(gate.operation.writeRevision) &&
      (gate.mode !== "VERIFIED_AWAITING_RELEASE" ||
        (/^[a-f0-9]{64}$/.test(gate.operation.verification?.digest) && typeof gate.operation.verification.by === "string" &&
          gate.operation.verification.writeRevision === gate.operation.writeRevision)));
}

function exactOperation(gate, operation) {
  if (!operation || !gate.operation || operation.id !== gate.operation.id || operation.epoch !== gate.epoch) {
    throw conflict("The maintenance operation or execution epoch is no longer current.");
  }
}

function openAdmission(gate, expectedEpoch) {
  if (gate.mode !== "OPEN" || (expectedEpoch !== undefined && gate.epoch !== expectedEpoch)) throw closed();
}

function boundedLabel(value, maxLength = 128) {
  return typeof value === "string" && value.trim() && value === value.trim() &&
    value.length <= maxLength && !/[\x00-\x1f\x7f]/.test(value);
}

function createMaintenanceControl({ client, authorize, now = () => new Date() } = {}) {
  if (!client || typeof client.db !== "function" || typeof client.startSession !== "function") throw unavailable();
  const db = client.db(CONTROL_DATABASE);
  const gates = db.collection(CONTROL_COLLECTIONS.gate);
  const permits = db.collection(CONTROL_COLLECTIONS.permits);
  const audit = db.collection(CONTROL_COLLECTIONS.audit);

  async function transact(work, { retryBody = true } = {}) {
    let session;
    let callbackError;
    async function run() {
      callbackError = undefined;
      return work(session, (error) => { callbackError = error; });
    }
    try {
      session = client.startSession({ defaultTimeoutMS: CONTROL_TIMEOUT_MS });
      if (retryBody) return await session.withTransaction(run, RETRY_TRANSACTION_OPTIONS);
      session.startTransaction(TRANSACTION_OPTIONS);
      const result = await run();
      await session.commitTransaction();
      return result;
    } catch (error) {
      if (session?.inTransaction()) {
        try { await session.abortTransaction(); } catch { /* A commit with an uncertain outcome requires reconciliation. */ }
      }
      if (error instanceof MaintenanceError || error === callbackError) throw error;
      throw unavailable();
    } finally {
      if (session) {
        try { await session.endSession(); } catch { /* The durable gate remains authoritative. */ }
      }
    }
  }

  async function touchGate(session) {
    // A write to this same document serializes admission, drain and every fenced commit.
    const gate = await gates.findOneAndUpdate(
      { _id: GATE_ID }, { $inc: { sequence: 1 } }, { session, returnDocument: "after", includeResultMetadata: false }
    );
    if (!validGate(gate)) throw unavailable();
    return gate;
  }

  async function changeGate(session, fields) {
    const result = await gates.updateOne({ _id: GATE_ID }, { $set: fields }, { session });
    if (result.matchedCount !== 1) throw unavailable();
  }

  async function guardNoPermits(session, gate) {
    const record = await permits.findOne({ state: { $in: ["PENDING", "STARTED"] } }, { session, projection: { _id: 1 } });
    if (gate.permitCount !== 0 || record) throw conflict("Admitted operations have not drained.");
  }

  async function actorFor(action, authorization, context = {}) {
    if (!authorization || typeof authorize !== "function") throw denied();
    let actor;
    try { actor = await authorize({ action, authorization, ...context }); } catch { throw denied(); }
    if (!boundedLabel(actor)) throw denied();
    return actor;
  }

  async function recordEvent(session, event, operation, actor, details = {}) {
    await audit.insertOne({ _id: randomUUID(), event, operationId: operation.id, epoch: operation.epoch, actor, at: now(), ...details }, { session });
  }

  async function findPermit(session, gate, permit, states) {
    if (!permit || typeof permit.id !== "string" || permit.epoch !== gate.permitEpoch || !PERMIT_KINDS.has(permit.kind)) {
      throw conflict("The maintenance permit is no longer current.");
    }
    const record = await permits.findOne(
      { _id: permit.id, epoch: permit.epoch, kind: permit.kind, state: { $in: states } }, { session }
    );
    if (!record) throw conflict("The maintenance permit is no longer active.");
    return record;
  }

  async function closePermit(session, gate, record, disposition) {
    if (gate.permitCount < 1) throw unavailable();
    const result = await permits.updateOne({ _id: record._id, state: record.state },
      { $set: { state: disposition, closedAt: now() } }, { session });
    if (result.matchedCount !== 1) throw unavailable();
    await changeGate(session, { permitCount: gate.permitCount - 1 });
  }

  async function callWrite(work, session, rememberError) {
    try { return await work(session); } catch (error) {
      rememberError(error);
      throw error;
    }
  }

  return {
    async status() {
      let gate;
      try { gate = await gates.findOne({ _id: GATE_ID }, { readConcern: { level: "majority" }, readPreference: "primary", timeoutMS: CONTROL_TIMEOUT_MS }); }
      catch { throw unavailable(); }
      if (!validGate(gate)) throw unavailable();
      const result = { mode: gate.mode, epoch: gate.epoch, permitCount: gate.permitCount, operation: gate.operation };
      if (gate.smsRecoveryRequired === true) result.smsRecoveryRequired = true;
      return result;
    },

    async listActivePermits() {
      try {
        const records = await permits.find({ state: { $in: ["PENDING", "STARTED"] } }, {
          readConcern: { level: "majority" }, readPreference: "primary", timeoutMS: CONTROL_TIMEOUT_MS
        }).toArray();
        return records.map(({ _id, epoch, kind, state, admittedAt, startedAt }) =>
          ({ id: _id, epoch, kind, state, admittedAt, startedAt }));
      } catch { throw unavailable(); }
    },

    withWrite(work, { expectedEpoch } = {}) {
      return transact(async (session, rememberError) => {
        const gate = await touchGate(session);
        openAdmission(gate, expectedEpoch);
        return callWrite(work, session, rememberError);
      });
    },

    acquirePermit(kind, { expectedEpoch } = {}) {
      if (!PERMIT_KINDS.has(kind)) throw conflict("Unknown maintenance permit kind.");
      return transact(async (session) => {
        const gate = await touchGate(session);
        openAdmission(gate, expectedEpoch);
        const id = randomUUID();
        await permits.insertOne({ _id: id, kind, epoch: gate.permitEpoch, state: "PENDING", admittedAt: now() }, { session });
        await changeGate(session, { permitCount: gate.permitCount + 1 });
        return { id, kind, epoch: gate.permitEpoch };
      });
    },

    startPermit(permit) {
      return transact(async (session) => {
        const gate = await touchGate(session);
        if (gate.mode !== "OPEN") throw closed();
        const record = await findPermit(session, gate, permit, ["PENDING"]);
        const result = await permits.updateOne({ _id: record._id, state: "PENDING" },
          { $set: { state: "STARTED", startedAt: now() } }, { session });
        if (result.matchedCount !== 1) throw unavailable();
      });
    },

    withPermitWrite(permit, work, { settlement = false } = {}) {
      return transact(async (session, rememberError) => {
        const gate = await touchGate(session);
        if (gate.mode !== "OPEN" && !(settlement && ["DRAINING", "RECOVERY_REQUIRED"].includes(gate.mode))) throw closed();
        await findPermit(session, gate, permit, ["STARTED"]);
        return callWrite(work, session, rememberError);
      });
    },

    completePermit(permit) {
      return transact(async (session) => {
        const gate = await touchGate(session);
        const record = await findPermit(session, gate, permit, ["PENDING", "STARTED"]);
        await closePermit(session, gate, record, "COMPLETED");
      });
    },

    async beginDrain({ expectedEpoch, authorization } = {}) {
      if (!isNaturalNumber(expectedEpoch)) throw conflict("A valid predecessor epoch is required.");
      const actor = await actorFor("drain", authorization, { expectedEpoch });
      return transact(async (session) => {
        const gate = await touchGate(session);
        if (gate.mode !== "OPEN" || gate.epoch !== expectedEpoch) throw conflict("The predecessor epoch is no longer open.");
        const operation = { id: randomUUID(), epoch: gate.epoch + 1, startedBy: actor, startedAt: now(), writeRevision: 0 };
        await changeGate(session, { mode: "DRAINING", epoch: operation.epoch, operation });
        await recordEvent(session, "DRAIN_STARTED", operation, actor);
        return { id: operation.id, epoch: operation.epoch };
      }, { retryBody: false });
    },

    async enterMaintenance(operation, { authorization } = {}) {
      const actor = await actorFor("enter", authorization, { operation });
      return transact(async (session) => {
        const gate = await touchGate(session);
        exactOperation(gate, operation);
        if (gate.mode !== "DRAINING") throw conflict("The maintenance operation is not draining.");
        await guardNoPermits(session, gate);
        await changeGate(session, { mode: "MAINTENANCE" });
        await recordEvent(session, "MAINTENANCE_ENTERED", operation, actor);
      }, { retryBody: false });
    },

    withExecutionWrite(operation, work, { requireProductionVerification = false } = {}) {
      return transact(async (session, rememberError) => {
        const gate = await touchGate(session);
        exactOperation(gate, operation);
        if (gate.mode !== "MAINTENANCE") throw closed();
        const result = await callWrite(work, session, rememberError);
        const nextOperation = { ...gate.operation, writeRevision: gate.operation.writeRevision + 1 };
        const fields = { operation: nextOperation };
        if (requireProductionVerification) {
          nextOperation.productionVerificationRequired = true;
          fields.smsRecoveryRequired = true;
        }
        await changeGate(session, fields);
        return result;
      }, { retryBody: false });
    },

    async markFailed(operation, { stage, authorization } = {}) {
      if (!boundedLabel(stage)) throw conflict("A valid failed stage is required.");
      const actor = await actorFor("fail", authorization, { operation, stage });
      return transact(async (session) => {
        const gate = await touchGate(session);
        exactOperation(gate, operation);
        const nextOperation = { ...gate.operation, epoch: gate.epoch + 1, verification: null, failedStage: stage };
        await changeGate(session, { mode: "RECOVERY_REQUIRED", epoch: nextOperation.epoch, operation: nextOperation });
        await recordEvent(session, "MAINTENANCE_FAILED", nextOperation, actor, { stage });
        return { id: nextOperation.id, epoch: nextOperation.epoch };
      }, { retryBody: false });
    },

    async reconcilePermit(operation, permit, { reason, authorization } = {}) {
      if (!boundedLabel(reason, 300)) throw conflict("Evidence of stopped work is required for permit reconciliation.");
      const actor = await actorFor("reconcile-permit", authorization, { operation, permit, reason });
      return transact(async (session) => {
        const gate = await touchGate(session);
        exactOperation(gate, operation);
        if (!["DRAINING", "RECOVERY_REQUIRED"].includes(gate.mode)) throw conflict("There is no interrupted drain to reconcile.");
        const record = await findPermit(session, gate, permit, ["PENDING", "STARTED"]);
        await closePermit(session, gate, record, "RECONCILED");
        await recordEvent(session, "PERMIT_RECONCILED", operation, actor, { permitId: permit.id, reason });
      }, { retryBody: false });
    },

    async recover(operation, { authorization } = {}) {
      const actor = await actorFor("recover", authorization, { operation });
      return transact(async (session) => {
        const gate = await touchGate(session);
        exactOperation(gate, operation);
        if (gate.mode !== "RECOVERY_REQUIRED") throw conflict("The maintenance operation does not require recovery.");
        await guardNoPermits(session, gate);
        const nextOperation = { ...gate.operation, epoch: gate.epoch + 1, recoveredBy: actor };
        await changeGate(session, { mode: "MAINTENANCE", epoch: nextOperation.epoch, operation: nextOperation });
        await recordEvent(session, "RECOVERY_ENTERED", nextOperation, actor);
        return { id: nextOperation.id, epoch: nextOperation.epoch };
      }, { retryBody: false });
    },

    async recordVerification(operation, { reportDigest, writeRevision, authorization } = {}) {
      if (typeof reportDigest !== "string" || !/^[a-f0-9]{64}$/.test(reportDigest)) throw conflict("A valid verification report digest is required.");
      if (!isNaturalNumber(writeRevision)) throw conflict("The verified execution revision is required.");
      const actor = await actorFor("verify", authorization, { operation, reportDigest, writeRevision });
      return transact(async (session) => {
        const gate = await touchGate(session);
        exactOperation(gate, operation);
        if (gate.mode !== "MAINTENANCE") throw conflict("Only an active maintenance operation can be verified.");
        if (gate.operation.writeRevision !== writeRevision) throw conflict("Execution writes changed after verification began.");
        if (actor === gate.operation.startedBy || actor === gate.operation.recoveredBy) throw denied();
        await guardNoPermits(session, gate);
        if (gate.operation.productionVerificationRequired) {
          const proof = await db.collection("productionRestoreVerifications").findOne({
            _id: `${operation.id}:${operation.epoch}`, writeRevision, reportDigest, passed: true
          }, { session });
          if (!proof) throw conflict("Production recovery data verification is required before release.");
        }
        const nextOperation = { ...gate.operation, verification: { digest: reportDigest, writeRevision, by: actor, at: now() } };
        await changeGate(session, { mode: "VERIFIED_AWAITING_RELEASE", operation: nextOperation });
        await recordEvent(session, "VERIFIED", operation, actor, { reportDigest, writeRevision });
      }, { retryBody: false });
    },

    async release(operation, { reportDigest, writeRevision, authorization } = {}) {
      const actor = await actorFor("release", authorization, { operation, reportDigest, writeRevision });
      return transact(async (session) => {
        const gate = await touchGate(session);
        exactOperation(gate, operation);
        if (gate.mode !== "VERIFIED_AWAITING_RELEASE" || gate.operation.verification.digest !== reportDigest ||
            gate.operation.verification.writeRevision !== writeRevision) {
          throw conflict("Release requires a passing verification report for the current execution epoch.");
        }
        if (actor === gate.operation.verification.by) throw denied();
        await guardNoPermits(session, gate);
        await changeGate(session, { mode: "OPEN", epoch: gate.epoch + 1, permitEpoch: gate.permitEpoch + 1, operation: null });
        await recordEvent(session, "RELEASED", operation, actor, { reportDigest, writeRevision });
      }, { retryBody: false });
    }
  };
}

module.exports = { createMaintenanceControl, createInitialGate, MaintenanceError, CONTROL_DATABASE, CONTROL_COLLECTIONS };
