"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
// The Atlas role plan is intentionally untracked (unused Phase 6.3.6 pipeline); skip when it is absent.
if (!require("node:fs").existsSync(require("node:path").join(__dirname, "..", "production-recovery-atlas-roles.plan.json"))) {
  test("Phase 6.3.6 Atlas role plan tests", { skip: "production-recovery-atlas-roles.plan.json is not present (intentionally untracked; unused Phase 6.3.6 pipeline)" }, () => {});
  return;
}
const { provisionUsers } = require("../scripts/provision-atlas-recovery-users");
const { generatePayloads } = require("../scripts/generate-atlas-recovery-roles");
const plan = generatePayloads(require("../production-recovery-atlas-roles.plan.json"));

const projectId = "69e0cf68e7e3fa7b55322bab";
const clientId = "mdb_sa_id_" + projectId;
const clientSecret = "mdb_sa_sk_only-in-test-fixture";
const token = "test-fixture-token";
const input = { projectId, clientId, clientSecret, confirmation: null };
const approval = { ...input, confirmation: "CREATE ATLAS USERS " + projectId + "/fyp-cluster" };
const projectPath = "/api/atlas/v2/groups/" + projectId;
const usersPath = projectPath + "/databaseUsers";

function fixture({ initial = [], states = {}, roles = plan.roleBodies, post, refusePrepare, final } = {}) {
  const users = new Map(initial.map((user) => [user.username, structuredClone(user)]));
  const stored = new Map(Object.entries(states));
  const passwords = new Map();
  const events = [];
  let listCount = 0;
  const json = (body, status = 200) => Response.json(body, { status });
  const options = {
    wait: async () => {},
    async store({ operation, projectId: actualProject, cluster, username, password }) {
      assert.equal(actualProject, projectId);
      assert.equal(cluster, plan.cluster);
      events.push([operation, username]);
      if (operation === "status") {
        assert.equal(password, undefined);
        return stored.get(username) || "missing";
      }
      if (operation === "prepare") {
        if (refusePrepare) throw new Error("vault acquired by another process " + password);
        assert.equal(stored.has(username), false);
        assert.match(password, /^[a-f0-9]{64}$/);
        passwords.set(username, password);
        stored.set(username, "pending");
        return "pending";
      }
      assert.equal(operation, "confirm");
      assert.equal(password, undefined);
      assert.equal(stored.get(username), "pending");
      stored.set(username, "confirmed");
      return "confirmed";
    },
    async fetchImpl(address, options) {
      const url = new URL(address);
      assert.equal(url.origin, "https://cloud.mongodb.com");
      assert.equal(options.redirect, "error");
      if (url.pathname === "/api/oauth/token") return json({ token_type: "Bearer", access_token: token });
      assert.equal(options.headers.authorization, "Bearer " + token);
      if (url.pathname === projectPath) return json({ id: projectId });
      if (url.pathname === projectPath + "/clusters/" + plan.cluster) {
        return json({ name: plan.cluster, groupId: projectId, connectionStrings: { standardSrv: "mongodb+srv://" + plan.hostname } });
      }
      if (url.pathname === projectPath + "/customDBRoles/roles") return json(roles);
      if (url.pathname === usersPath && options.method === "GET") {
        const page = Number(url.searchParams.get("pageNum"));
        assert.equal(url.searchParams.get("includeCount"), "true");
        assert.equal(url.searchParams.get("itemsPerPage"), "500");
        if (page === 1) listCount++;
        const entries = [...users.values()];
        const inventory = listCount > 1 && final ? final(entries) : entries;
        events.push(["list", page]);
        return json({ totalCount: inventory.length, results: inventory.slice((page - 1) * 500, page * 500) });
      }
      if (url.pathname === usersPath && options.method === "POST") {
        const { password, groupId, ...actual } = JSON.parse(options.body);
        const expected = plan.userAssignments.find(({ username }) => username === actual.username);
        assert.equal(groupId, projectId);
        assert.deepEqual(actual, expected);
        assert.equal(stored.get(actual.username), "pending");
        assert.equal(password, passwords.get(actual.username));
        events.push(["post", actual.username]);
        if (post) return post(actual, users, json);
        users.set(actual.username, actual);
        return json(actual, 201);
      }
      assert.equal(options.method, "GET");
      assert.ok(url.pathname.startsWith(usersPath + "/admin/"));
      const username = url.pathname.split("/").at(-1);
      events.push(["readback", username]);
      return users.has(username) ? json(users.get(username)) : json({ detail: clientSecret }, 404);
    }
  };
  return { options, stored, passwords, events };
}

test("preflight verifies roles, paginates Atlas users and reports pending and unknown credentials without writes", async () => {
  const [first, second] = plan.userAssignments;
  const filler = Array.from({ length: 500 }, (_, index) => ({ username: "existing_" + index, databaseName: "admin" }));
  const f = fixture({ initial: [...filler, first], states: { [second.username]: "pending" } });
  const result = await provisionUsers("--preflight", input, f.options);
  assert.equal(result.verifiedRoles, 9);
  assert.equal(result.verifiedGrants, 165);
  assert.deepEqual(result.users[0], { username: first.username, status: "matching", vault: "missing" });
  assert.deepEqual(result.blockers, [{ username: second.username, status: "missing", vault: "pending" }]);
  assert.deepEqual(f.events.filter(([operation]) => operation === "list"), [["list", 1], ["list", 2]]);
  assert.equal(f.events.some(([operation]) => ["post", "prepare", "confirm"].includes(operation)), false);
});

test("apply prepares before each POST, confirms only after exact readback, and reports a preexisting unknown password", async () => {
  const first = plan.userAssignments[0];
  const f = fixture({ initial: [first] });
  const result = await provisionUsers("--apply", approval, f.options);
  assert.equal(result.verifiedUsers, 8);
  assert.equal(result.users[0].status, "matching_password_unknown");
  assert.equal(f.passwords.size, 7);
  assert.equal(new Set(f.passwords.values()).size, 7);
  for (const { username } of plan.userAssignments.slice(1)) {
    assert.deepEqual(f.events.filter(([, name]) => name === username).map(([operation]) => operation),
      ["status", "prepare", "post", "readback", "confirm"]);
    assert.equal(f.stored.get(username), "confirmed");
    assert.ok(!JSON.stringify(result).includes(f.passwords.get(username)));
  }
});

test("wrong project, unverified role, scope changes and existing vault states block any POST", async () => {
  const first = plan.userAssignments[0];
  const cases = [
    { ...fixture({ roles: plan.roleBodies.slice(1) }), stage: "role-verification" },
    { ...fixture({ initial: [{ ...first, scopes: [] }] }), stage: "user-inventory" },
    { ...fixture({ initial: [{ ...first, databaseName: "$external" }] }), stage: "user-inventory" },
    { ...fixture({ initial: [{ ...first, oidcAuthType: "USER" }] }), stage: "user-inventory" },
    { ...fixture({ initial: [{ ...first, deleteAfterDate: "2026-12-06T00:00:00Z" }] }), stage: "user-inventory" },
    { ...fixture({ initial: [first], states: { [first.username]: "pending" } }), stage: "user-inventory" },
    { ...fixture({ states: { [first.username]: "confirmed" } }), stage: "user-inventory" },
    { ...fixture({ states: { [first.username]: "pending" } }), stage: "user-inventory" },
    { ...fixture({ refusePrepare: true }), stage: "vault" }
  ];
  for (const f of cases) {
    await assert.rejects(provisionUsers("--apply", approval, f.options), (error) => error.diagnostic.stage === f.stage);
    assert.equal(f.events.some(([operation]) => operation === "post"), false);
  }
  const wrongId = "0".repeat(24);
  await assert.rejects(provisionUsers("--apply", {
    ...approval, projectId: wrongId, confirmation: "CREATE ATLAS USERS " + wrongId + "/fyp-cluster"
  }, { fetchImpl: () => assert.fail("wrong project must fail before OAuth") }), /restricted to the approved Atlas project/);
});

test("ambiguous, malformed, and conflicting create acknowledgements retain pending and halt even when user settings match", async () => {
  for (const responseMode of ["dropped", "conflict", "malformed"]) {
    const f = fixture({ post(user, users, json) {
      users.set(user.username, user);
      if (responseMode === "dropped") throw new Error(clientSecret);
      return responseMode === "conflict" ? json({ detail: clientSecret }, 409) : new Response(clientSecret, { status: 201 });
    } });
    await assert.rejects(provisionUsers("--apply", approval, f.options), (error) => {
      assert.equal(error.diagnostic.status, "matching_pending_password_validation");
      assert.ok(!JSON.stringify(error.diagnostic).includes(clientSecret));
      return true;
    });
    const first = plan.userAssignments[0].username;
    assert.equal(f.stored.get(first), "pending");
    assert.deepEqual(f.events.filter(([operation]) => ["post", "readback", "confirm"].includes(operation)),
      [["post", first], ["readback", first]]);
  }
});

test("terminal inventory drift fails and an absent ambiguous outcome never triggers a second POST", async () => {
  const missing = fixture({ post: (_user, _users, json) => json({ detail: token }, 503) });
  await assert.rejects(provisionUsers("--apply", approval, missing.options), /outcome is unconfirmed/);
  assert.equal(missing.events.filter(([operation]) => operation === "post").length, 1);
  assert.equal(missing.events.filter(([operation]) => operation === "readback").length, 6);
  assert.equal(missing.events.some(([operation]) => operation === "confirm"), false);

  const drift = fixture({ final: (users) => users.slice(1) });
  await assert.rejects(provisionUsers("--apply", approval, drift.options), (error) => error.diagnostic.stage === "final-readback");
});
