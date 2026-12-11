"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");
const { createMaintenanceControl } = require("./maintenance-control");

const writes = new Map([
  ["bulkWrite", 1], ["deleteMany", 1], ["deleteOne", 1], ["findOneAndUpdate", 2],
  ["insertOne", 1], ["replaceOne", 2], ["updateMany", 2], ["updateOne", 2]
]);
const reads = new Set(["find", "findOne", "countDocuments"]);

function maintenanceEnabled(environment = process.env) {
  const value = environment.FYP_MAINTENANCE_ENABLED;
  if (value === undefined || value === "false") return false;
  if (value === "true") return true;
  throw new Error("FYP_MAINTENANCE_ENABLED must be true or false.");
}

function createMaintenanceRuntime(connection, enabled) {
  const scope = new AsyncLocalStorage();
  const transaction = new AsyncLocalStorage();

  function sessionArguments(args, index, session) {
    const options = args[index] || {};
    if (options.session) throw new Error("Unexpected caller-provided database session.");
    const admitted = args.slice(0, index);
    admitted[index] = { ...options, session };
    return admitted;
  }

  function control() {
    if (connection.name !== "fyp_db" || connection.readyState !== 1) {
      throw Object.assign(new Error("Maintenance control is unavailable."), { statusCode: 503 });
    }
    return createMaintenanceControl({ client: connection.getClient() });
  }

  function collection(name, settlementPermit) {
    if (!enabled) return connection.collection(name);
    const native = connection.db.collection(name);
    const admitted = {};
    for (const method of reads) {
      admitted[method] = (...args) => {
        const session = transaction.getStore();
        if (!session) return native[method](...args);
        return native[method](...sessionArguments(args, 1, session));
      };
    }
    for (const [method, optionsIndex] of writes) {
      admitted[method] = (...args) => {
        const work = (session) => native[method](...sessionArguments(args, optionsIndex, session));
        const session = transaction.getStore();
        if (session) {
          if (settlementPermit) throw new Error("Permit settlement requires its own admission.");
          return work(session);
        }
        const gate = control();
        if (settlementPermit) return gate.withPermitWrite(settlementPermit, work, { settlement: true });
        return gate.withWrite(work, { expectedEpoch: scope.getStore() });
      };
    }
    return admitted;
  }

  async function start(kind) {
    if (!enabled) return null;
    if (transaction.getStore()) throw new Error("External work is forbidden inside a maintenance transaction.");
    const gate = control();
    const permit = await gate.acquirePermit(kind, { expectedEpoch: scope.getStore() });
    try {
      await gate.startPermit(permit);
    } catch (error) {
      // A failed acknowledgement can leave a started permit. Leave it for reconciliation.
      if (error.code === "MAINTENANCE_CLOSED") {
        await gate.completePermit(permit);
      }
      throw error;
    }
    return permit;
  }

  async function complete(permit) {
    if (permit) await control().completePermit(permit);
  }

  async function runEffect(kind, work, { completeOnError = false } = {}) {
    const permit = await start(kind);
    let finished = false;
    try {
      const result = await work();
      finished = true;
      return result;
    } finally {
      if (finished || completeOnError) await complete(permit);
    }
  }

  async function runOpen(work) {
    if (!enabled) return work();
    const state = await control().status();
    const expectedEpoch = scope.getStore();
    if (state.mode !== "OPEN" || (expectedEpoch !== undefined && state.epoch !== expectedEpoch)) {
      throw Object.assign(new Error("Scheduled maintenance is in progress."), { statusCode: 503 });
    }
    return scope.run(state.epoch, work);
  }

  function indexCollection(name) {
    const target = connection.collection(name);
    return {
      listIndexes: (...args) => target.listIndexes(...args),
      createIndex: (...args) => runEffect("migration", () => target.createIndex(...args))
    };
  }

  function writeUnit(work) {
    if (!enabled || transaction.getStore()) return work();
    return control().withWrite((session) => transaction.run(session, work), { expectedEpoch: scope.getStore() });
  }

  return { enabled, collection, indexCollection, start, complete, runEffect, runOpen, writeUnit, status: () => control().status() };
}

module.exports = { maintenanceEnabled, createMaintenanceRuntime };
