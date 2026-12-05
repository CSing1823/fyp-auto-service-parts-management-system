"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { CONTROL_DATABASE, CONTROL_COLLECTIONS, createInitialGate, createMaintenanceControl } = require("../scripts/maintenance-control");

const digest = "a".repeat(64);
const operator = { drain: "operator", enter: "operator", fail: "operator", recover: "operator", release: "operator", "reconcile-permit": "operator" };
const verifier = { verify: "independent-verifier" };

function deferred() {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
}

function createStore() {
  let committed = new Map();
  let tail = Promise.resolve();
  let reachable = true;

  function checkReachable() {
    if (!reachable) throw new Error("Private connection details should never reach the client.");
  }

  function supportsFilter(row, filter) {
    return Object.entries(filter).every(([key, value]) => value?.$in ? value.$in.includes(row[key]) : row[key] === value);
  }

  function collection(key) {
    function data(session) {
      checkReachable();
      const store = session ? session.snapshot : committed;
      if (!store.has(key)) store.set(key, []);
      return store.get(key);
    }

    return {
      async findOne(filter, { session } = {}) {
        return structuredClone(data(session).find((item) => supportsFilter(item, filter)) ?? null);
      },
      find(filter, { session } = {}) {
        return { toArray: async () => structuredClone(data(session).filter((item) => supportsFilter(item, filter))) };
      },
      async findOneAndUpdate(filter, { $inc }, { session }) {
        const row = data(session).find((item) => supportsFilter(item, filter));
        if (!row) return null;
        for (const [field, amount] of Object.entries($inc)) row[field] += amount;
        return structuredClone(row);
      },
      async insertOne(row, { session } = {}) {
        const rows = data(session);
        assert.ok(!rows.some((item) => item._id === row._id));
        rows.push(structuredClone(row));
      },
      async updateOne(filter, { $set }, { session } = {}) {
        const row = data(session).find((item) => supportsFilter(item, filter));
        if (row) Object.assign(row, structuredClone($set));
        return { matchedCount: row ? 1 : 0 };
      }
    };
  }

  function startSession() {
    const session = {
      active: false,
      inTransaction: () => session.active,
      async withTransaction(run, options) {
        session.startTransaction(options);
        const result = await run();
        await session.commitTransaction();
        return result;
      },
      startTransaction(options) {
        assert.equal(options.writeConcern.w, "majority");
        assert.equal(options.readConcern.level, "snapshot");
        assert.equal(options.readPreference, "primary");
        session.active = true;
        const previous = tail;
        const end = deferred();
        tail = previous.then(() => end.promise);
        session.unlock = end.resolve;
        session.ready = previous.then(() => { session.snapshot = structuredClone(committed); });
      },
      async commitTransaction() {
        checkReachable();
        committed = session.snapshot;
        session.active = false;
        session.unlock();
      },
      async abortTransaction() {
        session.active = false;
        session.unlock();
      },
      async endSession() {}
    };
    return session;
  }

  const client = {
    startSession,
    db(database) {
      return { collection: (name) => Object.fromEntries(Object.entries(collection(`${database}.${name}`)).map(([key, method]) => [key, key === "find" ? method : async (...args) => {
        await args.at(-1)?.session?.ready;
        return method(...args);
      }])) };
    }
  };
  return { client, unavailable: () => { reachable = false; }, available: () => { reachable = true; } };
}

async function setup({ initialize = true } = {}) {
  const store = createStore();
  if (initialize) {
    await store.client.db(CONTROL_DATABASE).collection(CONTROL_COLLECTIONS.gate).insertOne(createInitialGate());
  }
  const newInstance = () => createMaintenanceControl({ client: store.client, authorize: ({ action, authorization }) => authorization[action] });
  return { ...store, first: newInstance(), second: newInstance(), newInstance };
}

test("separate app instances serialize write visibility with drain and admit only one operation", async () => {
  const { client, first, second } = await setup();
  const customers = client.db("fyp_db").collection("Customers");
  const inside = deferred();
  const canCommit = deferred();
  const write = first.withWrite(async (session) => {
    await customers.insertOne({ _id: "customer" }, { session });
    inside.resolve();
    await canCommit.promise;
  }, { expectedEpoch: 0 });
  await inside.promise;

  const requested = second.beginDrain({ expectedEpoch: 0, authorization: operator });
  const simultaneous = first.beginDrain({ expectedEpoch: 0, authorization: operator });
  canCommit.resolve();
  await write;
  const operation = await requested;
  await assert.rejects(simultaneous, { code: "MAINTENANCE_CONFLICT" });
  assert.ok(await customers.findOne({ _id: "customer" }));
  await assert.rejects(first.withWrite(() => assert.fail("closed write ran")), { statusCode: 503 });
  await second.enterMaintenance(operation, { authorization: operator });
  assert.equal((await first.status()).mode, "MAINTENANCE");
});

test("drain blocks new effects, waits for a started permit, and allows settlement only", async () => {
  const { first, second } = await setup();
  const sms = await first.acquirePermit("sms", { expectedEpoch: 0 });
  const email = await second.acquirePermit("email", { expectedEpoch: 0 });
  await first.startPermit(sms);
  await assert.rejects(first.startPermit(sms), { code: "MAINTENANCE_CONFLICT" });
  const operation = await second.beginDrain({ expectedEpoch: 0, authorization: operator });

  await assert.rejects(second.acquirePermit("agent"), { statusCode: 503 });
  await assert.rejects(second.startPermit(email), { statusCode: 503 });
  await assert.rejects(first.withPermitWrite(sms, () => assert.fail("new work ran")), { statusCode: 503 });
  await assert.rejects(second.withPermitWrite(email, () => assert.fail("unstarted write ran"), { settlement: true }), { statusCode: 409 });
  await assert.rejects(second.enterMaintenance(operation, { authorization: operator }), { statusCode: 409 });
  assert.equal(await first.withPermitWrite(sms, () => "provider outcome", { settlement: true }), "provider outcome");
  await first.completePermit(sms);
  await second.completePermit(email);
  await second.enterMaintenance(operation, { authorization: operator });
  assert.equal((await first.status()).permitCount, 0);
});

test("stale started permits survive process loss and require explicit reconciliation", async () => {
  const { first, second, newInstance } = await setup();
  const agent = await first.acquirePermit("agent");
  await first.startPermit(agent);
  const operation = await second.beginDrain({ expectedEpoch: 0, authorization: operator });
  const restarted = newInstance();
  const active = await restarted.listActivePermits();
  assert.equal(active.length, 1);
  assert.equal(active[0].id, agent.id);
  assert.equal(active[0].state, "STARTED");
  await assert.rejects(restarted.enterMaintenance(operation, { authorization: operator }), { statusCode: 409 });
  await assert.rejects(restarted.reconcilePermit(operation, agent, { authorization: operator }), { statusCode: 409 });
  await assert.rejects(restarted.reconcilePermit(operation, agent, { reason: "Process ended", authorization: verifier }), { statusCode: 403 });
  await restarted.reconcilePermit(operation, agent, { reason: "Agent process termination independently confirmed", authorization: operator });
  assert.deepEqual(await restarted.listActivePermits(), []);
  await assert.rejects(first.completePermit(agent), { statusCode: 409 });
  await restarted.enterMaintenance(operation, { authorization: operator });
});

test("unavailable, missing and malformed control state fail closed without running writes", async () => {
  const { first, client, unavailable, available } = await setup({ initialize: false });
  const write = () => assert.fail("fail-closed callback ran");
  await assert.rejects(first.withWrite(write), { code: "MAINTENANCE_UNAVAILABLE", statusCode: 503 });
  const gates = client.db(CONTROL_DATABASE).collection(CONTROL_COLLECTIONS.gate);
  await gates.insertOne({ ...createInitialGate(), mode: "malformed" });
  await assert.rejects(first.status(), { code: "MAINTENANCE_UNAVAILABLE" });
  await gates.updateOne({ _id: "production" }, { $set: { mode: "OPEN" } });
  unavailable();
  await assert.rejects(first.withWrite(write), { code: "MAINTENANCE_UNAVAILABLE", message: "Maintenance control is unavailable." });
  await assert.rejects(first.acquirePermit("migration"), { code: "MAINTENANCE_UNAVAILABLE" });
  available();
  assert.equal((await first.status()).mode, "OPEN");
  const customers = client.db("fyp_db").collection("Customers");
  await assert.rejects(first.withWrite(async (session) => {
    await customers.insertOne({ _id: "unacknowledged" }, { session });
    unavailable();
  }), { code: "MAINTENANCE_UNAVAILABLE" });
  available();
  assert.equal(await customers.findOne({ _id: "unacknowledged" }), null);
});

test("failed execution remains closed after interruption and fences obsolete execution epochs", async () => {
  const { first, second, newInstance } = await setup();
  const operation = await first.beginDrain({ expectedEpoch: 0, authorization: operator });
  await second.enterMaintenance(operation, { authorization: operator });
  assert.equal(await first.withExecutionWrite(operation, () => 42), 42);
  const failed = await second.markFailed(operation, { stage: "manual-check", authorization: operator });
  const restarted = newInstance();
  assert.equal((await restarted.status()).mode, "RECOVERY_REQUIRED");
  await assert.rejects(first.withExecutionWrite(operation, () => assert.fail("stale executor ran")), { statusCode: 409 });
  await assert.rejects(first.recordVerification(failed, { reportDigest: digest, writeRevision: 1, authorization: verifier }), { statusCode: 409 });
  const recovered = await restarted.recover(failed, { authorization: operator });
  await assert.rejects(first.withExecutionWrite(failed, () => assert.fail("failed executor ran")), { statusCode: 409 });
  assert.equal(await restarted.withExecutionWrite(recovered, () => "new execution"), "new execution");
});

test("release requires independent verification for the current revision plus separate approval", async () => {
  const { first, second, newInstance } = await setup();
  const operation = await first.beginDrain({ expectedEpoch: 0, authorization: operator });
  await second.enterMaintenance(operation, { authorization: operator });
  await first.withExecutionWrite(operation, () => {});
  await assert.rejects(first.release(operation, { reportDigest: digest, writeRevision: 1, authorization: operator }), { statusCode: 409 });
  await assert.rejects(first.recordVerification(operation, { reportDigest: digest, writeRevision: 0, authorization: verifier }), { statusCode: 409 });
  await assert.rejects(first.recordVerification(operation, { reportDigest: digest, writeRevision: 1, authorization: { verify: "operator" } }), { statusCode: 403 });
  await first.recordVerification(operation, { reportDigest: digest, writeRevision: 1, authorization: verifier });
  assert.equal((await newInstance().status()).mode, "VERIFIED_AWAITING_RELEASE");
  await assert.rejects(first.withExecutionWrite(operation, () => assert.fail("verified executor ran")), { statusCode: 503 });
  await assert.rejects(first.release(operation, { reportDigest: digest, writeRevision: 1 }), { statusCode: 403 });
  await assert.rejects(first.release(operation, { reportDigest: digest, writeRevision: 1, authorization: { release: "independent-verifier" } }), { statusCode: 403 });
  await assert.rejects(first.release(operation, { reportDigest: "b".repeat(64), writeRevision: 1, authorization: operator }), { statusCode: 409 });
  await assert.rejects(first.release(operation, { reportDigest: digest, writeRevision: 0, authorization: operator }), { statusCode: 409 });
  await second.release(operation, { reportDigest: digest, writeRevision: 1, authorization: operator });
  assert.equal((await first.status()).mode, "OPEN");
  await assert.rejects(first.withWrite(() => assert.fail("old request ran"), { expectedEpoch: 0 }), { statusCode: 503 });
  await assert.rejects(first.acquirePermit("sms", { expectedEpoch: 0 }), { statusCode: 503 });
  await assert.rejects(first.beginDrain({ expectedEpoch: 0, authorization: operator }), { statusCode: 409 });
});
