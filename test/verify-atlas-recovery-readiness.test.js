"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { BSON } = require("mongoose").mongo;
const { verifyReadiness } = require("../scripts/verify-atlas-recovery-readiness");
const { createInitialGate } = require("../scripts/maintenance-control");
const { APPLICATION_INDEXES } = require("../scripts/runtime-schema");
const { BUSINESS_COLLECTIONS, PRESERVED_COLLECTIONS, TEMPORARY_COLLECTIONS, inspectDatabase } =
  require("../scripts/production-restore-preflight");

const host = "fyp-cluster.xlmrcgz.mongodb.net";
const members = ["one.test.mongodb.net:27017", "two.test.mongodb.net:27017"];
const password = "c".repeat(64);
const appNames = [...BUSINESS_COLLECTIONS, ...PRESERVED_COLLECTIONS, ...TEMPORARY_COLLECTIONS];

function fixture({ active = false, mutateCatalog, runtimeError, gateChange, gateSequence = 4 } = {}) {
  const namespaces = appNames.map((name) => ({ name, type: "collection", options: {} }));
  const indexes = new Map(appNames.map((name) => [name, [{ name: "_id_", key: { _id: 1 }, v: 2 }]]));
  for (const [collection, name, field, options] of APPLICATION_INDEXES) {
    indexes.get(collection).push({
      name: options ? name : name + "_legacy", key: { [field]: 1 }, v: 2,
      ...(options ?? { expireAfterSeconds: 180 })
    });
  }
  if (mutateCatalog) mutateCatalog(namespaces, indexes);
  const calls = [];
  let snapshots = 0;
  const credentials = [];
  const options = {
    async lookup(query) {
      assert.equal(query, "_mongodb._tcp." + host);
      return members.map((member) => ({ name: member.split(":")[0], port: 27017 }));
    },
    async readCredential(context) {
      assert.equal(context.projectId, "69e0cf68e7e3fa7b55322bab");
      assert.equal(context.cluster, "fyp-cluster");
      calls.push("vault:" + context.username);
      const bytes = Buffer.from(password);
      credentials.push(bytes);
      return bytes;
    },
    makeClient(uri, { auth, authSource }) {
      assert.equal(uri, "mongodb+srv://" + host + "/fyp_db");
      assert.equal(authSource, "admin");
      assert.equal(auth.password, password);
      return {
        async connect() {},
        startSession() { assert.fail("Readiness must not open a transaction."); },
        async close() { calls.push("close:" + auth.username); },
        db(name) {
          if (name === "admin") return {
            async command(body) {
              assert.deepEqual(body, { hello: 1 });
              return { hosts: members, me: members[0], setName: "fixture-replica", isWritablePrimary: true };
            }
          };
          if (auth.username === "fyp_maintenance_admin" && name === "fyp_recovery_control") {
            return {
              databaseName: name,
              collection(collection) {
                return {
                  async findOne(filter, options) {
                    assert.equal(collection, "maintenanceGate");
                    assert.deepEqual(filter, { _id: "production" });
                    const gate = { ...createInitialGate(), sequence: gateSequence };
                    if (!options.raw) return gate;
                    if (gateChange && snapshots > 0) gate.sequence++;
                    snapshots++;
                    return BSON.serialize(gate);
                  },
                  find(filter) {
                    assert.equal(collection, "maintenancePermits");
                    assert.deepEqual(filter.state.$in, ["PENDING", "STARTED"]);
                    return { toArray: async () => active ? [{ _id: "fixture", state: "STARTED" }] : [] };
                  }
                };
              }
            };
          }
          if (auth.username === "fyp_backup_pin" && name === "fyp_db") return {
            databaseName: name,
            runCursorCommand(command) {
              assert.deepEqual(command, { listCollections: 1 });
              calls.push("catalog:fyp_db");
              return { toArray: async () => namespaces };
            },
            collection(collection) {
              return {
                listIndexes: () => ({ toArray: async () => indexes.get(collection) }),
                find() { assert.fail("Catalog-only inspection cannot read documents."); }
              };
            }
          };
          assert.equal(auth.username, "fyp_runtime");
          assert.ok(["fyp_db", "fyp_recovery_control"].includes(name));
          return {
            databaseName: name,
            async command({ explain, verbosity }) {
              assert.equal(verbosity, "queryPlanner");
              calls.push("plan:" + name + "." + explain.find);
              if (runtimeError) throw new Error(password);
              const hint = explain.hint;
              const source = indexes.get(explain.find);
              const observed = source?.find((index) => typeof hint === "string" ? index.name === hint :
                JSON.stringify(index.key) === JSON.stringify(hint)) ??
                (name === "fyp_recovery_control" ? { name: "_id_", key: { _id: 1 } } : null);
              if (!observed) return {};
              return { queryPlanner: { winningPlan: {
                stage: "IXSCAN", keyPattern: observed.key, indexName: observed.name,
                isPartial: Boolean(observed.partialFilterExpression), isUnique: observed.name === "_id_" || Boolean(observed.unique),
                isSparse: Boolean(observed.sparse)
              } } };
            }
          };
        }
      };
    }
  };
  return { options, calls, credentials };
}

test("readiness checks exact app metadata, scoped runtime planner access and unchanged open gate without document reads", async () => {
  const f = fixture();
  const report = await verifyReadiness(f.options);
  assert.equal(report.status, "verified_in_scope");
  assert.equal(report.gate.status, "verified");
  assert.deepEqual(report.gate.before, report.gate.after);
  assert.equal(report.application.canonicalCollections.length, 13);
  assert.equal(report.application.indexChecks.length, 24);
  assert.equal(report.application.restoreBusinessSchemas.length, 4);
  assert.equal(report.application.observedIndexes, 24);
  assert.deepEqual(f.calls.filter((call) => call.startsWith("vault:")), [
    "vault:fyp_maintenance_admin", "vault:fyp_backup_pin", "vault:fyp_runtime"
  ]);
  assert.equal(f.calls.filter((call) => call.startsWith("plan:")).length, 27);
  assert.equal(f.calls.filter((call) => call.startsWith("close:")).length, 3);
  assert.equal(report.coverage.recoveryControlCatalog, "not_verified_with_existing_scoped_grants");
  assert.ok(!JSON.stringify(report).includes(password));
  assert.ok(f.credentials.every((buffer) => buffer.equals(Buffer.alloc(64))));
});

test("low TTL and unsupported or unknown namespaces cannot pass catalog readiness", async () => {
  const lowTtl = fixture({
    mutateCatalog(namespaces, indexes) {
      namespaces.push({ name: "unclassified", type: "collection", options: {} });
      indexes.get("privilegedAccessChallenges").find(({ key }) => key.expiresAt === 1).expireAfterSeconds = 15;
    }
  });
  const report = await verifyReadiness(lowTtl.options);
  assert.equal(report.status, "unverified");
  assert.equal(report.runtimeSchema.status, "verified");
  assert.deepEqual(report.application.unknownNamespaces, ["unclassified"]);
  const bad = report.application.indexChecks.find(({ name }) => name === "privileged_challenges_expiry");
  assert.equal(bad.status, "unverified");
  assert.equal(bad.expectedExpireAfterSeconds, 180);
  assert.equal(bad.observedExpireAfterSeconds, 15);

  const unsupported = fixture({
    mutateCatalog(_namespaces, indexes) { indexes.get("Customers").push({ name: "by_hash", key: { vehicle: "hashed" }, v: 2 }); }
  });
  const rejected = await verifyReadiness(unsupported.options);
  assert.equal(rejected.failure.stage, "application-catalog");
  assert.equal(rejected.failure.category, "recovery_catalog_unsupported");

  const legacy = await verifyReadiness(fixture({
    mutateCatalog(namespaces) { namespaces.push({ name: "customers", type: "collection", options: {} }); }
  }).options);
  assert.equal(legacy.status, "unverified");
  assert.deepEqual(legacy.application.legacyNamespaces, ["customers"]);
});

test("active permits short-circuit scope, while gate drift and planner failures prevent verified status", async () => {
  const active = fixture({ active: true });
  const blocked = await verifyReadiness(active.options);
  assert.equal(blocked.failure.code, "GATE_BASELINE_DRIFT");
  assert.equal(blocked.gate.before.activePermits, 1);
  assert.ok(!active.calls.includes("vault:fyp_backup_pin"));
  const priorSequence = await verifyReadiness(fixture({ gateSequence: 3 }).options);
  assert.equal(priorSequence.failure.code, "GATE_BASELINE_DRIFT");
  assert.equal(priorSequence.gate.expected.sequence, 4);
  assert.equal(priorSequence.gate.before.sequence, 3);

  const drift = await verifyReadiness(fixture({ gateChange: true }).options);
  assert.equal(drift.status, "unverified");
  assert.equal(drift.gate.status, "unverified");

  const failedPlanner = await verifyReadiness(fixture({ runtimeError: true }).options);
  assert.equal(failedPlanner.status, "unverified");
  assert.equal(failedPlanner.runtimeSchema.failure.code, "FYP_RUNTIME_SCHEMA_UNAVAILABLE");
  assert.ok(!JSON.stringify(failedPlanner).includes(password));
});

test("metadata-only preflight is restricted to the destination and preserves ordinary digest behavior", async () => {
  let queried = false;
  const db = {
    runCursorCommand: () => ({ toArray: async () => [{ name: "Customers", type: "collection", options: {} }] }),
    collection: () => ({
      listIndexes: () => ({ toArray: async () => [{ name: "_id_", key: { _id: 1 }, v: 2 }] }),
      find() {
        queried = true;
        return { sort: () => ({ close: async () => {}, async *[Symbol.asyncIterator]() {
          yield BSON.serialize({ _id: "synthetic" });
        } }) };
      }
    })
  };
  const catalog = await inspectDatabase(db, { metadataOnly: true });
  assert.equal(queried, false);
  assert.ok(catalog.Customers.schemaDigest);
  assert.equal(catalog.Customers.digest, undefined);
  await assert.rejects(inspectDatabase(db, { mode: "archive", metadataOnly: true }), /restricted to the destination/);
  const original = await inspectDatabase(db);
  assert.equal(queried, true);
  assert.equal(original.Customers.count, 1);
  assert.ok(original.Customers.digest);
});
