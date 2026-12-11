"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
// The Atlas role plan is intentionally untracked (unused Phase 6.3.6 pipeline); skip when it is absent.
if (!require("node:fs").existsSync(require("node:path").join(__dirname, "..", "production-recovery-atlas-roles.plan.json"))) {
  test("Phase 6.3.6 Atlas role plan tests", { skip: "production-recovery-atlas-roles.plan.json is not present (intentionally untracked; unused Phase 6.3.6 pipeline)" }, () => {});
  return;
}
const { verifyPermissions } = require("../scripts/verify-atlas-recovery-permissions");
const { generatePayloads } = require("../scripts/generate-atlas-recovery-roles");
const plan = generatePayloads(require("../production-recovery-atlas-roles.plan.json"));

const projectId = "69e0cf68e7e3fa7b55322bab";
const names = ["a", "b", "c"].map((label) => label + ".xlmrcgz.mongodb.net");
const members = names.map((name) => name + ":27017");
const opaque = "b".repeat(64);
const privateDocument = "fixture-document-must-not-be-visible";
const rootFilter = { _id: { $in: [] } };

function fixture({ denyWith = 13, deniedMessage, mutate, authFailures = {}, unavailableCredential, unexpectedTopology } = {}) {
  const events = [];
  const buffers = [];
  const userMap = new Map(plan.userAssignments.map((user) => [user.username, user]));
  const options = {
    lookup: async (name) => {
      assert.equal(name, "_mongodb._tcp." + plan.hostname);
      return names.map((name) => ({ name, port: 27017 }));
    },
    async readCredential(context) {
      assert.equal(context.projectId, projectId);
      assert.equal(context.cluster, plan.cluster);
      if (context.username === unavailableCredential) return null;
      const buffer = Buffer.from(opaque);
      buffers.push(buffer);
      return buffer;
    },
    makeClient(uri, { auth, authSource }) {
      const parsed = new URL(uri);
      assert.equal(parsed.protocol, "mongodb+srv:");
      assert.equal(parsed.hostname, plan.hostname);
      assert.equal(parsed.pathname, "/fyp_db");
      assert.equal(parsed.username, "");
      assert.equal(parsed.password, "");
      assert.equal(authSource, "admin");
      assert.equal(auth.password, opaque);
      const user = userMap.get(auth.username);
      assert.ok(user);
      const grants = plan.roleBodies.filter((role) => user.roles.some(({ roleName }) => role.roleName === roleName))
        .flatMap(({ actions }) => actions);
      async function operation(action, db, collection = "") {
        const allowed = grants.some((entry) => entry.action === action &&
          entry.resources.some((resource) => resource.db === db &&
            (!resource.collection || resource.collection === collection)));
        events.push([user.username, action, db, collection, allowed]);
        const alternate = mutate?.({ username: user.username, action, db, collection, allowed });
        if (alternate instanceof Error) throw alternate;
        if (alternate === true || allowed) return [{ data: privateDocument }];
        throw Object.assign(new Error((deniedMessage || "not authorized") + " " + opaque), { code: denyWith });
      }
      return {
        async connect() {
          if (authFailures[user.username]) throw authFailures[user.username];
        },
        async close() { events.push([user.username, "close"]); },
        db(db) {
          if (db === "admin") return {
            async command(command) {
              assert.deepEqual(command, { hello: 1 });
              return { setName: "fixture", hosts: members, me: members[0], isWritablePrimary: user.username !== unexpectedTopology };
            }
          };
          assert.ok(["fyp_db", "fyp_recovery_control"].includes(db));
          return {
            collection(collection) {
              return {
                async findOne(filter, options) {
                  assert.deepEqual(filter, rootFilter);
                  assert.deepEqual(options.projection, { _id: 1 });
                  assert.ok(options.timeoutMS > 0);
                  return operation("FIND", db, collection);
                },
                listIndexes() { return { toArray: () => operation("LIST_INDEXES", db, collection) }; }
              };
            },
            runCursorCommand(command) {
              assert.deepEqual(command, { listCollections: 1 });
              return { toArray: () => operation("LIST_COLLECTIONS", db) };
            }
          };
        }
      };
    }
  };
  return { options, events, buffers };
}

test("verifier checks all eight vault users with exact granted reads and bounded forbidden finds", async () => {
  const f = fixture();
  const result = await verifyPermissions(f.options);
  assert.equal(result.status, "verified");
  assert.equal(result.verifiedUsers, 8);
  assert.equal(result.users.length, 8);
  for (const user of result.users) {
    assert.ok(user.positive.passed > 0);
    assert.equal(user.positive.passed, user.positive.total);
    assert.equal(Object.values(user.positive.actions).reduce((sum, action) => sum + action.passed, 0), user.positive.passed);
    assert.equal(user.negative.status, "denied");
    assert.equal(user.negative.code, 13);
  }
  assert.equal(f.events.filter(([username, action]) => username === "fyp_backup_pin" && action === "LIST_INDEXES").length, 13);
  assert.equal(f.events.filter((entry) => entry.length === 5 && !entry[4]).length, 8);
  assert.equal(f.events.filter(([, action]) => action === "close").length, 8);
  assert.ok(f.buffers.every((buffer) => buffer.equals(Buffer.alloc(64))));
  assert.ok(!JSON.stringify(result).includes(opaque));
  assert.ok(!JSON.stringify(result).includes(privateDocument));
});

test("an unexpectedly allowed read, unavailable namespace and nested connection failures are distinct", async () => {
  const f = fixture({
    unavailableCredential: "fyp_backup_pin",
    unexpectedTopology: "fyp_restore_publisher",
    authFailures: {
      fyp_runtime: Object.assign(new Error("auth info " + opaque), { code: 18 }),
      fyp_backup_normal: Object.assign(new Error("network wrapper"), {
        name: "MongoServerSelectionError",
        reason: { servers: new Map([["secret host", { error: { cause: { code: "EACCES" } } }]]) }
      })
    },
    mutate({ username, action, allowed }) {
      if (username === "fyp_restore_monitor" && !allowed) return true;
      if (username === "fyp_restore_verifier" && action === "LIST_INDEXES") {
        return Object.assign(new Error(privateDocument), { code: 26 });
      }
    }
  });
  const result = await verifyPermissions(f.options);
  assert.equal(result.status, "unverified");
  const users = new Map(result.users.map((user) => [user.username, user]));
  assert.equal(users.get("fyp_runtime").connection.category, "authentication_failed");
  assert.equal(users.get("fyp_backup_normal").connection.category, "network_access_denied");
  assert.equal(users.get("fyp_backup_pin").connection.category, "credential_unavailable");
  assert.equal(users.get("fyp_restore_publisher").connection.category, "destination_unverified");
  assert.equal(users.get("fyp_restore_monitor").status, "unexpected_permission");
  assert.equal(users.get("fyp_restore_verifier").positive.issues[0].category, "namespace_unavailable");
  assert.ok(!JSON.stringify(result).includes(opaque));
});

test("Atlas code 8000 counts as denial only with an authorization reason", async () => {
  for (const [message, category, verified] of [
    ["not authorized on fyp_db", "authorization_denied", 8],
    ["user is not allowed to do action [find]", "authorization_denied", 8],
    ["command find is not allowed in this Atlas tier (Unauthorized)", "command_unsupported", 0],
    ["bad auth: Authentication failed.", "authentication_failed", 0],
    ["unclassified server refusal", "atlas_operation_refused", 0]
  ]) {
    const f = fixture({ denyWith: 8000, deniedMessage: message });
    const result = await verifyPermissions(f.options);
    assert.equal(result.verifiedUsers, verified);
    assert.ok(result.users.every(({ negative }) => negative.code === 8000 && negative.category === category));
    assert.ok(!JSON.stringify(result).includes(message));
  }
});

test("a failed initial SRV check never asks the vault or connects", async () => {
  const result = await verifyPermissions({
    lookup: async () => { throw Object.assign(new Error(opaque), { code: "ENOTFOUND" }); },
    readCredential: () => assert.fail("DNS must pass first"),
    makeClient: () => assert.fail("DNS must pass first")
  });
  assert.equal(result.verifiedUsers, 0);
  assert.equal(result.destinationCheck.code, "ENOTFOUND");
  assert.ok(!JSON.stringify(result).includes(opaque));
});
