"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createInitialGate, CONTROL_DATABASE, CONTROL_COLLECTIONS } = require("../scripts/maintenance-control");
const { createProductionRestoreDashboard, PREVIEWS } = require("../scripts/production-restore-dashboard");
const { issueViewToken } = require("../scripts/production-restore-view-token");
const { JOBS, PROOFS } = require("../scripts/production-restore-engine");

const operationId = "a06b080b-38f8-402f-8ebb-ea16fad41109";
const otherId = "907ff4f2-dc54-4214-b685-9bdf646d8e94";
const key = "v".repeat(43);
const deployment = "fixture";
const destination = "fixture.mongodb.net/fyp_db";
const archive = "fyp_db_backup_2026-01-01_120000.archive.gz";
const digest = "a".repeat(64);
const shadowSecret = "private-operator-detail";
const at = new Date("2026-01-01T12:00:00.000Z");
const environment = {
  FYP_PRODUCTION_DASHBOARD_ENABLED: "true",
  FYP_PRODUCTION_RESTORE_ENABLED: "true",
  FYP_MAINTENANCE_ENABLED: "true",
  FYP_MAINTENANCE_DEPLOYMENT_ID: deployment,
  FYP_PRODUCTION_ATLAS_HOST: "fixture.mongodb.net",
  FYP_PRODUCTION_DASHBOARD_VIEW_KEY: key,
  FYP_PRODUCTION_DASHBOARD_URI: "mongodb+srv://reader:fixture-secret@fixture.mongodb.net/fyp_db"
};

function makePreview(epoch = 1) {
  return {
    operationId, epoch, destination, action: "restore-production", publishedAt: at,
    archive: { filename: archive, sha256: digest, path: shadowSecret }, planDigest: digest,
    collections: [
      { name: "Customers", action: "replace", count: 0, digest: shadowSecret },
      { name: "Vehicles&Services", action: "preserve-absent" },
      { name: "customerEnquiries", action: "preserve-absent" },
      { name: "InventoryUsage", action: "preserve-absent" }
    ],
    excluded: [{ name: "staffUsers", classification: "preserve", credential: shadowSecret }]
  };
}

function activeGate(epoch = 1, extra = {}) {
  return {
    ...createInitialGate(), mode: "MAINTENANCE", epoch,
    operation: { id: operationId, epoch, startedBy: shadowSecret, writeRevision: 2 }, ...extra
  };
}

function createFixture(options = {}) {
  const store = new Map([
    [CONTROL_COLLECTIONS.gate, [activeGate()]], [PREVIEWS, [makePreview()]],
    [JOBS, []], [PROOFS, []], [CONTROL_COLLECTIONS.audit, []]
  ]);
  let connects = 0;
  let clientRequests = 0;
  function filtered(rows, query) {
    return rows.filter((row) => Object.entries(query).every(([name, criteria]) => {
      if (!criteria || typeof criteria !== "object") return row[name] === criteria;
      return Object.entries(criteria).every(([operator, value]) => {
        if (operator === "$in") return value.includes(row[name]);
        if (operator === "$gte") return row[name] >= value;
        if (operator === "$lte") return row[name] <= value;
        if (operator === "$lt") return row[name] < value;
        throw new Error(`Unexpected query operator ${operator}`);
      });
    }));
  }
  const client = {
    async connect() {
      connects += 1;
      if (options.unavailable) throw new Error(shadowSecret);
    },
    startSession: () => assert.fail("Monitoring must perform only read commands"),
    db(name) {
      assert.equal(name, CONTROL_DATABASE);
      return {
        collection(collectionName) {
          return {
            async findOne(query, queryOptions) {
              assert.equal(queryOptions.readConcern.level, "majority");
              const rows = filtered(store.get(collectionName) || [], query);
              if (queryOptions.sort) rows.sort((left, right) => right.epoch - left.epoch);
              return rows[0] || null;
            },
            find(query, queryOptions) {
              assert.equal(queryOptions.readConcern.level, "majority");
              const rows = filtered(store.get(collectionName) || [], query);
              return {
                sort() {
                  return { limit: (count) => ({ toArray: async () => rows.sort((a, b) => b.epoch - a.epoch || b.at - a.at).slice(0, count) }) };
                }
              };
            }
          };
        }
      };
    }
  };
  const service = createProductionRestoreDashboard({ environment: options.env ?? environment,
    allowOrigin: ({ origin }) => origin === "allowed", makeClient: (uri) => {
      assert.equal(uri, environment.FYP_PRODUCTION_DASHBOARD_URI);
      clientRequests += 1;
      return client;
    } });
  return { service, store, get connects() { return connects; }, get clientRequests() { return clientRequests; } };
}

function token(epoch = 1, options = {}) {
  return issueViewToken({ operationId, epoch, deployment, key, ...options });
}

async function invoke(handler, { bearer, id = operationId, origin = "allowed" } = {}) {
  const headers = {};
  const result = { statusCode: 200, headers };
  await handler({ params: { operationId: id }, get: () => bearer, origin }, {
    set: (name, value) => { headers[name] = value; },
    vary: (name) => { headers.Vary = name; },
    status(code) { result.statusCode = code; return this; },
    json(body) { result.body = body; }
  });
  return result;
}

test("the optional restore dashboard reports configuration without opening a connection", async () => {
  const disabled = createFixture({ env: {} });
  assert.deepEqual((await invoke(disabled.service.availability)).body, { enabled: false, reason: "disabled" });
  assert.equal((await invoke(disabled.service.monitor, { bearer: `Bearer ${token()}` })).statusCode, 404);
  assert.equal(disabled.clientRequests, 0);
  const invalid = createFixture({ env: { ...environment, FYP_PRODUCTION_DASHBOARD_VIEW_KEY: "short-secret" } });
  assert.deepEqual((await invoke(invalid.service.availability)).body, { enabled: false, reason: "configuration-required" });
  assert.equal(invalid.clientRequests, 0);
  const enabled = createFixture();
  assert.deepEqual((await invoke(enabled.service.availability)).body, { enabled: true });
  assert.equal(enabled.clientRequests, 0);
});

test("monitor checks origin, token deployment, scope, and expiry before connecting", async () => {
  const fixture = createFixture();
  const { monitor } = fixture.service;
  assert.equal((await invoke(monitor, { bearer: `Bearer ${token()}`, origin: "untrusted" })).statusCode, 403);
  assert.equal((await invoke(monitor, { bearer: `Bearer ${token()}`, id: otherId })).statusCode, 401);
  assert.equal((await invoke(monitor, { bearer: `Bearer ${token(1, { deployment: "wrong" })}` })).statusCode, 401);
  assert.equal((await invoke(monitor, { bearer: `Bearer ${token(1, { now: 0 })}` })).statusCode, 401);
  assert.equal((await invoke(monitor)).statusCode, 401);
  assert.equal(fixture.connects, 0);
});

test("monitor permits handoff only for a current sanitized plan without a claimed job", async () => {
  const fixture = createFixture();
  const params = { bearer: `Bearer ${token()}` };
  const first = await invoke(fixture.service.monitor, params);
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers["Cache-Control"], "no-store");
  assert.equal(first.headers.Vary, "Authorization");
  assert.equal(first.body.handoffReady, true);
  assert.deepEqual(first.body.preview.collections[0], { name: "Customers", action: "replace", count: 0 });
  assert.equal(first.body.preview.destination, "fyp_db");
  assert.doesNotMatch(JSON.stringify(first.body), /private-operator-detail|fixture\.mongodb\.net|fixture-secret/);

  fixture.store.set(JOBS, [{ operationId, epoch: 1, action: "restore-production", destination, stage: shadowSecret,
    actor: shadowSecret, pin: { filename: archive, sha256: digest, path: shadowSecret } }]);
  const started = (await invoke(fixture.service.monitor, params)).body;
  assert.equal(started.handoffReady, false);
  assert.equal(started.job.stage, null);
  assert.equal(started.job.preRestoreBackupVerified, true);
  assert.doesNotMatch(JSON.stringify(started), /private-operator-detail/);
  fixture.store.set(PREVIEWS, [{ ...makePreview(), archive: { filename: `D:\\${archive}`, sha256: digest } }]);
  assert.equal((await invoke(fixture.service.monitor, params)).body.preview, null);
});

test("a monitoring token cannot view prior epochs or a different operation, including after release", async () => {
  const fixture = createFixture();
  fixture.store.set(CONTROL_COLLECTIONS.gate, [activeGate(2)]);
  const newer = await invoke(fixture.service.monitor, { bearer: `Bearer ${token(2)}` });
  assert.equal(newer.body.preview, null);
  const earlier = await invoke(fixture.service.monitor, { bearer: `Bearer ${token(1)}` });
  assert.equal(earlier.body.preview.epoch, 1);
  assert.equal(earlier.body.handoffReady, false);

  fixture.store.set(CONTROL_COLLECTIONS.gate, [activeGate(4, { operation: { id: otherId, epoch: 4, startedBy: shadowSecret, writeRevision: 0 } })]);
  const missing = await invoke(fixture.service.monitor, { bearer: `Bearer ${token(2)}` });
  assert.equal(missing.statusCode, 404);
  fixture.store.set(CONTROL_COLLECTIONS.audit, [{ event: "RELEASED", operationId, epoch: 2, at, reportDigest: digest, writeRevision: 2, actor: shadowSecret }]);
  let released = (await invoke(fixture.service.monitor, { bearer: `Bearer ${token(2)}` })).body;
  assert.equal(released.mode, "RELEASED");
  assert.equal(released.verification, null);
  fixture.store.set(PROOFS, [{ _id: `${operationId}:2`, passed: true, reportDigest: digest, writeRevision: 2, report: shadowSecret }]);
  released = (await invoke(fixture.service.monitor, { bearer: `Bearer ${token(2)}` })).body;
  assert.deepEqual(released.verification, { passed: true, reportDigest: digest, releaseApproved: true });
  assert.deepEqual(released.timeline, [{ event: "RELEASED", epoch: 2, at: at.toISOString() }]);
  assert.doesNotMatch(JSON.stringify(released), /private-operator-detail/);
});

test("control store outages and invalid gate data produce a sanitized unavailable response", async () => {
  const params = { bearer: `Bearer ${token()}` };
  const outage = await invoke(createFixture({ unavailable: true }).service.monitor, params);
  assert.equal(outage.statusCode, 503);
  assert.doesNotMatch(JSON.stringify(outage), /private-operator-detail/);
  const fixture = createFixture();
  fixture.store.set(CONTROL_COLLECTIONS.gate, []);
  assert.equal((await invoke(fixture.service.monitor, params)).statusCode, 503);
});
