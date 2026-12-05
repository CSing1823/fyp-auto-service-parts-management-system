"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { BSON } = require("mongoose").mongo;
const { verifyTransactions, CONFIRMATION } = require("../scripts/verify-atlas-recovery-transactions");
const { createInitialGate } = require("../scripts/maintenance-control");
const { approvedPlan } = require("../scripts/provision-atlas-recovery-roles");

const plan = approvedPlan();
const topology = ["a", "b", "c"].map((host) => host + ".test.mongodb.net:27017");
const password = "8".repeat(64);
const gateKey = "fyp_recovery_control.maintenanceGate";

function fixture({ abortMode, activePermit = false, gate = createInitialGate(), extraPermission } = {}) {
  const events = [];
  const writes = [];
  const buffers = [];
  let requestId = 0;
  const databaseState = new Map([[gateKey, new Map([["production", { ...gate }]])]]);
  const stateOf = (target) => databaseState.get(target) || new Map();
  if (activePermit) databaseState.set("fyp_recovery_control.maintenancePermits", new Map([["existing", { _id: "existing", state: "STARTED" }]]));

  const options = {
    lookup: async (query) => {
      assert.equal(query, "_mongodb._tcp." + plan.hostname);
      return topology.map((host) => ({ name: host.split(":")[0], port: 27017 }));
    },
    readCredential: async (context) => {
      assert.equal(context.projectId, "69e0cf68e7e3fa7b55322bab");
      assert.equal(context.cluster, "fyp-cluster");
      const buffer = Buffer.from(password);
      buffers.push(buffer);
      return buffer;
    },
    makeClient(uri, { auth, authSource }, purpose) {
      assert.equal(uri, "mongodb+srv://" + plan.hostname + "/fyp_db");
      assert.equal(authSource, "admin");
      assert.equal(auth.password, password);
      const { username } = auth;
      const user = plan.userAssignments.find((assignment) => assignment.username === username);
      assert.ok(user);
      const allowed = plan.roleBodies.filter(({ roleName }) => user.roles.some((role) => role.roleName === roleName))
        .flatMap(({ actions }) => actions).flatMap(({ action, resources }) =>
          resources.map(({ db, collection }) => action + "@" + db + "." + collection));
      const client = new EventEmitter();
      client.connect = async () => {};
      client.close = async () => events.push([purpose, username, "closed"]);
      client.startSession = () => {
        assert.equal(purpose, "actor");
        const session = {
          major: false,
          id: { id: ++requestId },
          txnNumber: 1,
          overlay: new Map(),
          command(name, fields) {
            const id = ++requestId;
            client.emit("commandStarted", {
              commandName: name, requestId: id,
              command: { lsid: session.id, txnNumber: session.txnNumber, autocommit: false, ...fields }
            });
            return id;
          },
          startTransaction(settings) {
            assert.deepEqual(settings, {
              readPreference: "primary", readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }
            });
            events.push([purpose, username, "started"]);
          },
          commitTransaction() { assert.fail("commit is prohibited"); },
          async abortTransaction() {
            events.push([purpose, username, "abort"]);
            if (abortMode === "silent") return;
            const fields = abortMode === "wrong_transaction" ? { txnNumber: 2 } : {};
            const id = session.command("abortTransaction", fields);
            if (abortMode === "gate_drift") stateOf(gateKey).get("production").sequence++;
            if (abortMode === "persist_probe") {
              for (const [ns, overlay] of session.overlay) {
                if (ns !== gateKey) databaseState.set(ns, overlay);
              }
            }
            if (session.denied) client.emit("commandFailed", { requestId: id, failure: { code: 251 } });
            else client.emit("commandSucceeded", { requestId: id, reply: { ok: 1 } });
          },
          async endSession() { events.push([purpose, username, "ended"]); }
        };
        return session;
      };
      client.db = (db, settings) => {
        if (db === "admin") return {
          async command(cmd) {
            assert.deepEqual(cmd, { hello: 1 });
            return { isWritablePrimary: true, setName: "isolated", me: topology[0], hosts: topology };
          }
        };
        assert.ok(["fyp_db", "fyp_recovery_control"].includes(db));
        if (purpose === "observer") assert.deepEqual(settings, { readConcern: { level: "majority" }, readPreference: "primary" });
        return {
          collection(collection) {
            const target = db + "." + collection;
            function sessionState(session) {
              if (!session.overlay.has(target)) session.overlay.set(target, new Map([...stateOf(target)].map(([id, doc]) => [id, { ...doc }])));
              return session.overlay.get(target);
            }
            function permission(action, session) {
              if (allowed.includes(action + "@" + target) || allowed.includes(action + "@" + db + ".") ||
                  extraPermission?.({ username, action, target })) return;
              if (session) session.denied = true;
              throw Object.assign(new Error("Not authorized " + password), { code: 13 });
            }
            function record(action, session) {
              assert.equal(purpose, "actor");
              assert.ok(session?.major);
              writes.push([username, action, target]);
              permission(action, session);
              return sessionState(session);
            }
            return {
              async findOne(filter, { session, raw } = {}) {
                permission("FIND", session);
                if (session) {
                  const id = session.command("find", { startTransaction: true });
                  client.emit("commandSucceeded", { requestId: id, reply: { ok: 1 } });
                  session.major = true;
                  return sessionState(session).get(String(filter._id)) || null;
                }
                assert.equal(purpose, "observer");
                events.push([purpose, username, "read", target]);
                const row = filter.state ? [...stateOf(target).values()].find((row) => filter.state.$in.includes(row.state)) :
                  stateOf(target).get(String(filter._id));
                return row && raw ? BSON.serialize(row) : row || null;
              },
              async insertOne(document, { session }) {
                record("INSERT", session).set(String(document._id), document);
                return { acknowledged: true, insertedId: document._id };
              },
              async updateOne(filter, update, { session, upsert }) {
                assert.equal(upsert, false);
                const document = record("UPDATE", session).get(String(filter._id));
                if (document && update.$inc) {
                  assert.equal(String(filter._id), "production");
                  assert.equal(filter.mode, "OPEN");
                  document.sequence += update.$inc.sequence;
                }
                if (document && update.$set) Object.assign(document, update.$set);
                return { acknowledged: true, matchedCount: Number(Boolean(document)), modifiedCount: Number(Boolean(document)) };
              },
              async deleteOne(filter, { session }) {
                const count = Number(record("REMOVE", session).delete(String(filter._id)));
                return { acknowledged: true, deletedCount: count };
              },
              async replaceOne(filter, document, { session, upsert }) {
                assert.equal(upsert, true);
                const rows = record("UPDATE", session);
                permission("INSERT", session);
                rows.set(String(filter._id), document);
                return { acknowledged: true, upsertedCount: 1, upsertedId: filter._id };
              }
            };
          }
        };
      };
      return client;
    }
  };
  return { options, events, writes, buffers };
}

test("abort-only runner verifies all 18 probes using anchored sessions and scoped independent observers", async () => {
  const f = fixture();
  const result = await verifyTransactions(CONFIRMATION, f.options);
  assert.equal(result.status, "verified");
  assert.equal(result.verifiedProbes, 18);
  assert.equal(new Set(result.probes.map(({ probeId }) => probeId)).size, 18);
  assert.deepEqual(result.gateBaseline, { mode: "OPEN", epoch: 0, permitEpoch: 0, permitCount: 0, sequence: 0, operation: null });
  assert.equal(result.probes.filter(({ abort }) => abort === "server_acknowledged").length, 7);
  assert.equal(result.probes.filter(({ abort }) => abort === "server_reported_no_transaction").length, 11);
  assert.ok(result.probes.every(({ outsideReadback }) => outsideReadback === "verified"));
  assert.equal(f.events.filter(([, , action]) => action === "abort").length, 18);
  assert.ok(f.buffers.every((buffer) => buffer.equals(Buffer.alloc(64))));
  assert.ok(!JSON.stringify(result).includes(password));
});

test("resolved abort without matching server acknowledgement stops after the first probe", async () => {
  for (const mode of ["silent", "wrong_transaction"]) {
    const f = fixture({ abortMode: mode });
    const result = await verifyTransactions(CONFIRMATION, f.options);
    assert.equal(result.status, "unverified");
    assert.equal(result.verifiedProbes, 0);
    assert.equal(result.probes[0].abort, "unconfirmed");
    assert.equal(result.probes[0].outsideReadback, "verified");
    assert.equal(result.probes.length, 1);
  }
});

test("independent readback detects surviving synthetic rows and gate drift before another probe", async () => {
  for (const [abortMode, code, collection] of [
    ["persist_probe", "SYNTHETIC_ID_PRESENT", "Customers"], ["gate_drift", "GATE_BASELINE_CHANGED", "maintenanceGate"]
  ]) {
    const f = fixture({ abortMode });
    const result = await verifyTransactions(CONFIRMATION, f.options);
    assert.equal(result.status, "unverified");
    assert.equal(result.probes.length, 1);
    assert.deepEqual(result.probes[0].outsideIssues.map((issue) => [issue.code, issue.collection]), [[code, collection]]);
    assert.equal(f.events.filter(([purpose, , type, ns]) => purpose === "observer" && type === "read" && ns === "fyp_db.Customers").length, 2);
  }
});

test("workspace safety checks deny a wrong confirmation, a closed gate and an active permit before writing", async () => {
  await assert.rejects(verifyTransactions("wrong", { lookup: () => assert.fail("do not connect") }), /confirmation_required/);
  for (const [fixtureOptions, code] of [
    [{ gate: { ...createInitialGate(), mode: "MAINTENANCE" } }, "GATE_NOT_OPEN"],
    [{ activePermit: true }, "ACTIVE_PERMIT"]
  ]) {
    const f = fixture(fixtureOptions);
    const result = await verifyTransactions(CONFIRMATION, f.options);
    assert.equal(result.reason.code, code);
    assert.deepEqual(f.writes, []);
    assert.equal(result.probes.length, 0);
  }
});

test("an unexpectedly accepted forbidden action still aborts, verifies isolation and halts", async () => {
  const f = fixture({ extraPermission: ({ username, action, target }) =>
    username === "fyp_restore_executor" && action === "INSERT" && target.endsWith(".productionRestoreVerifications") });
  const result = await verifyTransactions(CONFIRMATION, f.options);
  assert.equal(result.verifiedProbes, 3);
  assert.equal(result.probes.length, 4);
  assert.equal(result.probes[3].status, "unexpected_permission");
  assert.equal(result.probes[3].abort, "server_acknowledged");
  assert.equal(result.probes[3].outsideReadback, "verified");
});
