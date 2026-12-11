"use strict";

const test = require("node:test");
// The Atlas role plan is intentionally untracked (unused Phase 6.3.6 pipeline); skip when it is absent.
if (!require("node:fs").existsSync(require("node:path").join(__dirname, "..", "production-recovery-atlas-roles.plan.json"))) {
  test("Phase 6.3.6 Atlas role plan tests", { skip: "production-recovery-atlas-roles.plan.json is not present (intentionally untracked; unused Phase 6.3.6 pipeline)" }, () => {});
  return;
}
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { generatePayloads } = require("../scripts/generate-atlas-recovery-roles");
const plan = require("../production-recovery-atlas-roles.plan.json");

const actionNames = {
  find: "FIND", insert: "INSERT", update: "UPDATE", remove: "REMOVE",
  listCollections: "LIST_COLLECTIONS", listIndexes: "LIST_INDEXES"
};

test("offline generator translates every exact grant to one Atlas resource without inheritance or database widening", () => {
  const result = generatePayloads(plan);
  assert.equal(result.cluster, "fyp-cluster");
  assert.equal(result.hostname, "fyp-cluster.xlmrcgz.mongodb.net");
  assert.equal(result.roleBodies.length, 9);
  for (const { roleName, actions, inheritedRoles } of result.roleBodies) {
    assert.deepEqual(inheritedRoles, []);
    assert.equal(actions.length, new Set(actions.map((entry) => entry.action)).size);
    const emitted = [];
    for (const { action, resources } of actions) {
      for (const resource of resources) {
        assert.equal(resource.cluster, false);
        emitted.push(action + "@" + resource.db + "." + (resource.collection || "*"));
      }
    }
    const expected = Object.entries(plan.roles[roleName].grants)
      .flatMap(([namespace, allowed]) => allowed.map((action) => actionNames[action] + "@" + namespace));
    assert.deepEqual(emitted.sort(), expected.sort());
  }
});

test("generated payloads preserve independent privileges and credential-free cluster assignments", () => {
  const { roleBodies, userAssignments } = generatePayloads(plan);
  const byRole = Object.fromEntries(roleBodies.map((role) => [role.roleName, role.actions]));
  assert.deepEqual(byRole.fyp_restore_monitor.map(({ action }) => action), ["FIND"]);
  assert.deepEqual(byRole.fyp_restore_verifier.filter(({ action }) => ["INSERT", "UPDATE", "REMOVE"].includes(action)), [{
    action: "INSERT", resources: [{ db: "fyp_recovery_control", collection: "productionRestoreVerifications", cluster: false }]
  }]);
  assert.ok(byRole.fyp_restore_executor.every(({ resources }) =>
    resources.every(({ collection }) => collection !== "productionRestoreVerifications")));
  assert.ok(byRole.fyp_restore_publisher.filter(({ action }) => ["INSERT", "UPDATE", "REMOVE"].includes(action))
    .every(({ resources }) => resources.every(({ db }) => db === "fyp_recovery_control")));
  assert.equal(userAssignments.length, 8);
  for (const user of userAssignments) {
    assert.deepEqual(Object.keys(user).sort(), ["databaseName", "roles", "scopes", "username"]);
    assert.equal(user.databaseName, "admin");
    assert.deepEqual(user.scopes, [{ name: "fyp-cluster", type: "CLUSTER" }]);
    assert.deepEqual(user.roles, plan.users[user.username].map((roleName) => ({ databaseName: "admin", roleName })));
  }
  assert.deepEqual(userAssignments.find(({ username }) => username === "fyp_backup_pin").roles,
    [{ databaseName: "admin", roleName: "fyp_backup_source" }]);
});

test("generator refuses unsafe role, user and namespace changes", () => {
  const variants = [
    (copy) => { copy.cluster = "different-cluster"; },
    (copy) => { copy.hostname = "different.mongodb.net"; },
    (copy) => { copy.roles.fyp_restore_monitor.inheritedRoles = [{ roleName: "atlasAdmin", databaseName: "admin" }]; },
    (copy) => { copy.roles.fyp_restore_executor.grants["tutorial9_db.*"] = ["find"]; },
    (copy) => { copy.roles.fyp_restore_executor.grants["fyp_recovery_control.*"] = ["find"]; },
    (copy) => { copy.roles.fyp_restore_executor.grants["fyp_db.*"].push("find"); },
    (copy) => { copy.roles.fyp_restore_executor.grants["fyp_db.*"].push("remove"); },
    (copy) => { copy.roles.fyp_restore_executor.grants["fyp_db.Customers"].push("dropCollection"); },
    (copy) => { copy.roles.fyp_restore_executor.grants["fyp_db.Customers"].push("find"); },
    (copy) => { copy.roles.fyp_restore_executor.grants["fyp_db.Customers"].push("listCollections"); },
    (copy) => { delete copy.roles.fyp_runtime_app; },
    (copy) => { delete copy.users.fyp_restore_monitor; },
    (copy) => { copy.users.fyp_restore_verifier.push("fyp_restore_executor"); },
    (copy) => { copy.users.fyp_backup_pin.push("fyp_backup_admission"); },
    (copy) => { copy.users.fyp_backup_pin = { password: "placeholder", roles: copy.users.fyp_backup_pin }; }
  ];
  for (const mutate of variants) {
    const changed = structuredClone(plan);
    mutate(changed);
    assert.throws(() => generatePayloads(changed));
  }
});

test("default CLI and --dry-run emit identical JSON without requiring environment configuration", () => {
  const script = path.join(__dirname, "..", "scripts", "generate-atlas-recovery-roles.js");
  const expected = generatePayloads(plan);
  for (const args of [[], ["--dry-run"], ["--json"]]) {
    assert.deepEqual(JSON.parse(execFileSync(process.execPath, [script, ...args], { encoding: "utf8", env: {} })), expected);
  }
});
