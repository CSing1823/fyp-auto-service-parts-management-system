"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { BSON } = require("mongoose").mongo;
const { createInitialGate } = require("../scripts/maintenance-control");
const { verifyCommits, CONFIRMATION } = require("../scripts/verify-atlas-recovery-commit");

const host = "fyp-cluster.xlmrcgz.mongodb.net";
const members = ["a.test.mongodb.net:27017", "b.test.mongodb.net:27017", "c.test.mongodb.net:27017"];
const password = "8".repeat(64);
const originalId = "existing-business-record";
const original = { _id: originalId, retained: true };

function fixture({ behavior, permits = false, gate = createInitialGate(), locked = false } = {}) {
  const events = [];
  const log = [];
  const commits = [];
  const customers = new Map([[originalId, { ...original }]]);
  const storedGate = { ...gate, extraControlEvidence: { intact: true } };
  const state = { locked, sequence: () => storedGate.sequence };
  let next = 0;
  const options = {
    journal: {
      acquire() {
        if (state.locked) throw new Error("fixture journal lock");
        state.locked = true;
      },
      append(record) { log.push(record); },
      release() { state.locked = false; }
    },
    lookup: async (name) => {
      assert.equal(name, "_mongodb._tcp." + host);
      return members.map((address) => ({ name: address.split(":")[0], port: 27017 }));
    },
    readCredential: async () => Buffer.from(password),
    makeClient(uri, { auth, authSource }, purpose) {
      assert.equal(uri, "mongodb+srv://" + host + "/fyp_db");
      assert.equal(authSource, "admin");
      assert.equal(auth.password, password);
      const actor = new EventEmitter();
      actor.connect = async () => {};
      actor.close = async () => {};
      actor.startSession = () => {
        assert.equal(purpose, "actor");
        assert.ok(["fyp_runtime", "fyp_restore_executor"].includes(auth.username));
        return {
          id: { id: ++next },
          gate: { ...storedGate },
          customers: new Map([...customers].map(([id, doc]) => [id, { ...doc }])),
          startTransaction(options) {
            assert.deepEqual(options, { readPreference: "primary", readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
            assert.equal(log.at(-1).event, "phase_intent");
          },
          commitTransaction() { assert.fail("driver helper would retry the commit"); },
          async abortTransaction() { events.push("abort"); },
          async endSession() {}
        };
      };
      actor.db = (db, settings) => {
        if (db === "admin") return {
          async command(command, { session } = {}) {
            if (command.hello) return { isWritablePrimary: true, setName: "fixture", me: members[0], hosts: members };
            assert.equal(purpose, "actor");
            assert.deepEqual(command, { commitTransaction: 1, writeConcern: { w: "majority" } });
            assert.equal(log.at(-1).event, "commit_requested");
            const count = commits.length + 1;
            commits.push(auth.username);
            const requestId = ++next;
            actor.emit("commandStarted", {
              commandName: "commitTransaction", requestId,
              command: { ...command, autocommit: false, lsid: session.id, txnNumber: 10 }
            });
            Object.assign(storedGate, session.gate);
            customers.clear();
            for (const [id, doc] of session.customers) customers.set(id, doc);
            if (behavior === "ambiguous" && count === 1) throw new Error("disconnected " + password);
            if (behavior === "changed_document" && count === 1) {
              const changed = [...customers.values()].find((doc) => doc.phaseVerification);
              changed.unexpected = true;
            }
            const reply = behavior === "write_concern_error" && count === 1 ?
              { ok: 1, writeConcernError: { code: 64, errmsg: password } } : { ok: 1 };
            actor.emit("commandSucceeded", { requestId, reply });
            return reply;
          }
        };
        assert.ok(["fyp_db", "fyp_recovery_control"].includes(db));
        if (purpose === "observer") assert.deepEqual(settings, { readConcern: { level: "majority" }, readPreference: "primary" });
        return {
          collection(collection) {
            return {
              async findOne(filter, { session, raw } = {}) {
                let entry;
                if (collection === "maintenanceGate") {
                  if (session) {
                    const requestId = ++next;
                    actor.emit("commandStarted", {
                      commandName: "find", requestId,
                      command: { autocommit: false, startTransaction: true, lsid: session.id, txnNumber: 10 }
                    });
                    actor.emit("commandSucceeded", { requestId, reply: { ok: 1 } });
                  }
                  entry = session?.gate || storedGate;
                } else if (collection === "maintenancePermits") {
                  assert.equal(purpose, "observer");
                  entry = permits ? { state: "STARTED" } : null;
                } else if (collection === "Customers") {
                  entry = (session?.customers || customers).get(String(filter._id));
                } else {
                  assert.fail("unexpected namespace");
                }
                return entry && raw ? BSON.serialize(entry) : entry || null;
              },
              async updateOne(filter, update, { session, upsert }) {
                assert.equal(collection, "maintenanceGate");
                assert.equal(upsert, false);
                assert.equal(filter._id, "production");
                assert.equal(filter.mode, "OPEN");
                assert.equal(filter.sequence, session.gate.sequence);
                session.gate.sequence += update.$inc.sequence;
                return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
              },
              async insertOne(doc, { session }) {
                assert.equal(collection, "Customers");
                assert.match(doc.phaseVerification, /^fyp-stage-c:/);
                assert.ok(!session.customers.has(String(doc._id)));
                session.customers.set(String(doc._id), doc);
                return { acknowledged: true, insertedId: doc._id };
              },
              async deleteOne(filter, { session }) {
                assert.equal(collection, "Customers");
                const doc = session.customers.get(String(filter._id));
                assert.match(filter.phaseVerification, /^fyp-stage-c:/);
                assert.equal(doc.phaseVerification, filter.phaseVerification);
                assert.notEqual(String(filter._id), originalId);
                return { acknowledged: true, deletedCount: Number(session.customers.delete(String(filter._id))) };
              }
            };
          }
        };
      };
      return actor;
    }
  };
  return { options, customers, commits, log, state };
}

test("four single-wire majority commits leave only the existing customer and advance gate sequence by four", async () => {
  const f = fixture();
  const result = await verifyCommits(CONFIRMATION, f.options);
  assert.equal(result.status, "verified");
  assert.equal(result.verifiedCommits, 4);
  assert.equal(result.finalSequence, result.baselineSequence + 4);
  assert.deepEqual(f.commits, ["fyp_runtime", "fyp_runtime", "fyp_restore_executor", "fyp_restore_executor"]);
  assert.deepEqual([...f.customers.values()], [original]);
  assert.deepEqual(result.probes.map(({ after }) => after.synthetic), ["matches", "absent", "matches", "absent"]);
  assert.equal(f.log.filter(({ event }) => event === "commit_requested").length, 4);
  assert.equal(f.log.at(-1).event, "run_completed");
  assert.equal(f.state.locked, false);
  assert.ok(!JSON.stringify({ result, log: f.log }).includes(password));
});

test("ambiguous commit and write concern errors are never retried or auto-cleaned even after visible data", async () => {
  for (const behavior of ["ambiguous", "write_concern_error"]) {
    const f = fixture({ behavior });
    const result = await verifyCommits(CONFIRMATION, f.options);
    assert.equal(result.status, "unverified");
    assert.equal(result.verifiedCommits, 0);
    assert.equal(result.probes[0].commit, "unconfirmed");
    assert.equal(result.probes[0].after.synthetic, "matches");
    assert.deepEqual(f.commits, ["fyp_runtime"]);
    assert.equal(f.log.at(-1).event, "run_unresolved");
    assert.equal(f.log.at(-1).observation.synthetic, "matches");
    assert.equal(f.state.locked, true);
    const repeated = await verifyCommits(CONFIRMATION, f.options);
    assert.equal(repeated.status, "unverified");
    assert.equal(f.commits.length, 1);
  }
});

test("unexpected synthetic BSON changes prevent automatic cleanup", async () => {
  const f = fixture({ behavior: "changed_document" });
  const result = await verifyCommits(CONFIRMATION, f.options);
  assert.equal(result.status, "unverified");
  assert.equal(result.probes[0].after.synthetic, "different");
  assert.deepEqual(f.commits, ["fyp_runtime"]);
  assert.equal(f.state.locked, true);
});

test("closed gate, active permits, and wrong confirmation block before journaling intent or commit", async () => {
  for (const setup of [{ permits: true }, { gate: { ...createInitialGate(), mode: "MAINTENANCE" } }]) {
    const f = fixture(setup);
    const result = await verifyCommits(CONFIRMATION, f.options);
    assert.equal(result.status, "unverified");
    assert.equal(f.log.length, 0);
    assert.equal(f.commits.length, 0);
    assert.equal(f.state.locked, false);
  }
  await assert.rejects(verifyCommits("wrong", { lookup: () => assert.fail("do not connect") }), /confirmation_required/);
});
