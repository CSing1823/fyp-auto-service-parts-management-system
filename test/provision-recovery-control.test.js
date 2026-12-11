"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { main } = require("../scripts/provision-recovery-control");
const { createInitialGate } = require("../scripts/maintenance-control");

const HOST = "fyp-cluster.xlmrcgz.mongodb.net";
const ARGS = ["--confirm-destination", HOST + "/fyp_db"];
const HOSTS = ["a", "b", "c"].map((name) => name + ".xlmrcgz.mongodb.net");
const MEMBERS = HOSTS.map((name) => name + ":27017");
const SRV_URI = "mongodb+srv://fixture:synthetic@" + HOST + "/fyp_db?w=majority";
const STANDARD_URI = "mongodb://fixture:synthetic@" + MEMBERS.join(",") +
  "/fyp_db?ssl=true&replicaSet=fixture&authSource=admin&appName=legacy";

function fixture({ uri = SRV_URI, hello = {}, gate, preexisting = {}, duplicateGate = false,
  lostIndex = false, errors = {} } = {}) {
  const catalog = new Map();
  const added = [];
  const namespace = (name) => ({
    type: "collection", name, options: {}, documents: [], indexes: [{ name: "_id_", key: { _id: 1 } }]
  });
  for (const [name, properties] of Object.entries(preexisting)) {
    catalog.set(name, { ...namespace(name), ...properties });
  }
  if (gate) catalog.set("maintenanceGate", { ...namespace("maintenanceGate"), documents: [gate] });
  const control = {
    runCursorCommand(command) {
      assert.deepEqual(command, { listCollections: 1 });
      if (errors.collections) throw errors.collections;
      return { toArray: async () => [...catalog.values()] };
    },
    async createCollection(name) {
      added.push(["collection", name]);
      catalog.set(name, namespace(name));
    },
    collection(name) {
      const collection = catalog.get(name);
      assert.ok(collection, "the collection must exist before it is accessed: " + name);
      return {
        find: () => ({ limit: () => ({ toArray: async () => collection.documents.slice(0, 2) }) }),
        findOne: async () => collection.documents[0] || null,
        listIndexes: () => ({ toArray: async () => [...collection.indexes] }),
        async createIndex(key, { writeConcern, ...options }) {
          if (errors.index) throw errors.index;
          assert.equal(writeConcern.w, "majority");
          added.push(["index", name, options.name]);
          if (!lostIndex) collection.indexes.push({ key, ...options });
        },
        async insertOne(doc, options) {
          if (errors.gate) throw errors.gate;
          assert.equal(name, "maintenanceGate");
          assert.equal(options.writeConcern.w, "majority");
          if (duplicateGate) {
            collection.documents.push({ ...doc, sequence: 42 });
            throw Object.assign(new Error("fixture duplicate"), { code: 11000 });
          }
          assert.equal(collection.documents.length, 0);
          added.push(["gate", doc._id]);
          collection.documents.push(doc);
        }
      };
    }
  };
  const scopes = [];
  const options = {
    environment: { MONGODB_URI: uri },
    lookup: async (name) => {
      assert.equal(name, "_mongodb._tcp." + HOST);
      return HOSTS.map((name) => ({ name, port: 27017 }));
    },
    makeClient(input) {
      assert.equal(input, uri);
      return {
        connect: async () => { if (errors.connect) throw errors.connect; },
        close: async () => {},
        db(name) {
          scopes.push(name);
          if (name === "admin") return {
            command: async (command) => {
              if (errors.hello) throw errors.hello;
              assert.deepEqual(command, { hello: 1 });
              return { isWritablePrimary: true, setName: "fixture", hosts: MEMBERS, me: MEMBERS[0], ...hello };
            }
          };
          assert.equal(name, "fyp_recovery_control");
          return control;
        }
      };
    }
  };
  return { options, added, catalog, scopes };
}

test("provisioner rejects a different database or SRV hostname before DNS or connection", async () => {
  const rejectExternalCall = () => assert.fail("external call occurred");
  for (const uri of [
    SRV_URI.replace("/fyp_db", "/tutorial9_db"),
    SRV_URI.replace(HOST, "unapproved.mongodb.net"),
    STANDARD_URI.replace("ssl=true", "ssl=false")
  ]) {
    await assert.rejects(main(ARGS, { environment: { MONGODB_URI: uri }, lookup: rejectExternalCall, makeClient: rejectExternalCall }),
      /exact|confirmed destination|unsupported connection options/);
  }
  await assert.rejects(main(["--confirm-destination", HOST + "/tutorial9_db"], {
    environment: { MONGODB_URI: SRV_URI }, lookup: rejectExternalCall, makeClient: rejectExternalCall
  }), /confirm-destination/);
});

test("provisioner rejects an unmatched standard seed list before connection and a mismatched hello before control access", async () => {
  const badSeeds = fixture({ uri: STANDARD_URI.replace(MEMBERS[1], "other.mongodb.net:27017") });
  await assert.rejects(main(ARGS, badSeeds.options), /members do not match/);
  assert.deepEqual(badSeeds.scopes, []);
  const badPrimary = fixture({ hello: { hosts: [MEMBERS[0], MEMBERS[1], "other.mongodb.net:27017"] } });
  await assert.rejects(main(ARGS, badPrimary.options), /primary does not match/);
  assert.deepEqual(badPrimary.scopes, ["admin"]);
});

test("check-only inspects exact namespaces without writing and provisioning is idempotent", async () => {
  const f = fixture({ uri: STANDARD_URI });
  const check = await main([...ARGS, "--check-only"], f.options);
  assert.equal(check.gate, "empty");
  assert.equal(check.gateMode, null);
  assert.equal(check.missingCollections.length, 10);
  assert.equal(check.missingIndexes.length, 4);
  assert.deepEqual(f.added, []);
  const result = await main(ARGS, f.options);
  assert.equal(result.gate, "inserted");
  assert.equal(result.gateMode, "OPEN");
  assert.equal(result.verifiedIndexes, 4);
  assert.equal(f.added.filter(([kind]) => kind === "collection").length, 10);
  assert.equal(f.added.filter(([kind]) => kind === "index").length, 4);
  assert.deepEqual(f.catalog.get("maintenanceGate").documents, [createInitialGate()]);
  f.catalog.get("maintenanceGate").documents[0].sequence = 99;
  f.added.length = 0;
  assert.equal((await main(ARGS, f.options)).gate, "existing");
  assert.deepEqual(f.added, []);
  assert.equal(f.catalog.get("maintenanceGate").documents[0].sequence, 99);
});

test("catalog-only requests full metadata with the minimal command and filters unapproved namespaces locally", async () => {
  const f = fixture({ preexisting: {
    productionSmsHolds: {},
    privateCollection: { type: "view" }
  } });
  const stages = [];
  const result = await main([...ARGS, "--catalog-only"], {
    ...f.options, report: (entry) => stages.push(entry.stage)
  });
  assert.deepEqual(result.existingCollections, ["productionSmsHolds"]);
  assert.equal(result.missingCollections.length, 9);
  assert.ok(!JSON.stringify(result).includes("privateCollection"));
  assert.equal(stages.at(-1), "collection-inventory");
  assert.ok(!stages.includes("gate-inspect"));
  assert.deepEqual(f.added, []);

  const incomplete = fixture({ preexisting: { productionSmsHolds: { options: undefined } } });
  await assert.rejects(main([...ARGS, "--catalog-only"], incomplete.options), /unsupported storage options/);
});

test("catalog refusal diagnostics keep fixed command details and an allowlisted reason", async () => {
  const secret = "mongodb://account:secret@internal.example/fyp_db";
  const rejection = Object.assign(new Error("command listCollections is not allowed in this Atlas tier " + secret), { code: 8000 });
  const f = fixture({ errors: { collections: rejection } });
  await assert.rejects(main([...ARGS, "--catalog-only"], f.options), ({ diagnostic }) => {
    assert.equal(diagnostic.stage, "collection-inventory");
    assert.equal(diagnostic.command, "listCollections");
    assert.equal(diagnostic.commandShape, "minimal_full_metadata");
    assert.equal(diagnostic.database, "fyp_recovery_control");
    assert.equal(diagnostic.reason, "atlas_tier_restriction");
    assert.ok(!JSON.stringify(diagnostic).includes(secret));
    return true;
  });
});

test("closed gates remain closed and failed index verification prevents initial gate insertion", async () => {
  const closed = fixture({ gate: { ...createInitialGate(), mode: "MAINTENANCE" } });
  const check = await main([...ARGS, "--check-only"], closed.options);
  assert.equal(check.gateMode, "MAINTENANCE");
  await assert.rejects(main(ARGS, closed.options), /gate is closed/);
  assert.deepEqual(closed.added, []);

  const lost = fixture({ lostIndex: true });
  await assert.rejects(main(ARGS, lost.options), /index creation could not be verified/);
  assert.deepEqual(lost.catalog.get("maintenanceGate").documents, []);
});

test("provisioner preserves a concurrent initializer and refuses missing-gate incident evidence", async () => {
  const concurrent = fixture({ duplicateGate: true });
  assert.equal((await main(ARGS, concurrent.options)).gate, "existing");
  assert.equal(concurrent.catalog.get("maintenanceGate").documents[0].sequence, 42);

  const incident = fixture({ preexisting: { productionRestoreJobs: { documents: [{ _id: "prior" }] } } });
  await assert.rejects(main(ARGS, incident.options), /evidence exists without a maintenance gate/);
  assert.deepEqual(incident.added, []);
});

test("incompatible retention indexes fail before writes and driver errors are sanitized", async () => {
  const f = fixture({ preexisting: {
    productionRecoveryChallenges: { indexes: [{ name: "custom", key: { expiresAt: 1 }, expireAfterSeconds: 600 }] }
  } });
  await assert.rejects(main(ARGS, f.options), /incompatible options/);
  assert.deepEqual(f.added, []);
  const sensitive = "fixture-secret-with-connection-details";
  await assert.rejects(main(ARGS, {
    ...f.options, makeClient: () => { throw new Error(sensitive); }
  }), (error) => error.diagnostic.stage === "mongo-connect-auth" && !error.message.includes(sensitive));
});

test("diagnostics show the failing stage and safe code without serializing driver errors", async () => {
  const secret = "mongodb://username:password@internal.example";
  const nested = Object.assign(new Error(secret), { code: "EACCES" });
  const reason = { servers: new Map([[secret, { error: { cause: nested } }]]) };
  const failureCases = [
    ["mongo-connect-auth", "network_access_denied", "EACCES", { connect: Object.assign(new Error(secret), { name: "MongoServerSelectionError", reason }) }],
    ["mongo-connect-auth", "authentication_failed", 18, { connect: Object.assign(new Error(secret), { cause: { code: 18 } }) }],
    ["replica-hello", "unauthorized", 13, { hello: Object.assign(new Error(secret), { code: 13 }) }],
    ["collection-inventory", "unauthorized", "Unauthorized", { collections: Object.assign(new Error(secret), { codeName: "Unauthorized" }) }],
    ["index-create", "operation_failed", "UNCLASSIFIED", { index: Object.assign(new Error(secret), { code: secret }) }],
    ["gate-initialize", "atlas_operation_refused", 8000, { gate: Object.assign(new Error(secret), { code: 8000 }) }]
  ];
  for (const [stage, category, code, errors] of failureCases) {
    const diagnostics = [];
    const { options } = fixture({ uri: STANDARD_URI, errors });
    await assert.rejects(main(ARGS, { ...options, report: (entry) => diagnostics.push(entry) }),
      (error) => error.diagnostic.stage === stage && error.diagnostic.category === category && error.diagnostic.code === code);
    const last = diagnostics.at(-1);
    assert.equal(last.status, "failed");
    assert.equal(last.source, "process_environment");
    assert.equal(last.format, "standard");
    assert.ok(last.action);
    assert.ok(!JSON.stringify(diagnostics).includes(secret));
  }
  const diagnostics = [];
  const { options } = fixture();
  await assert.rejects(main([...ARGS, "--check-only"], {
    ...options, report: (entry) => diagnostics.push(entry),
    lookup: async () => { throw Object.assign(new Error(secret), { code: "ENOTFOUND" }); }
  }), (error) => error.diagnostic.stage === "dns-srv" &&
    error.diagnostic.category === "name_not_found" && error.diagnostic.code === "ENOTFOUND");
  assert.ok(!JSON.stringify(diagnostics).includes(secret));
  assert.equal(diagnostics.at(-1).format, "srv");
});
