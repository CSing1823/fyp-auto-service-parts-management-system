"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
// The Atlas role plan is intentionally untracked (unused Phase 6.3.6 pipeline); skip when it is absent.
if (!require("node:fs").existsSync(require("node:path").join(__dirname, "..", "production-recovery-atlas-roles.plan.json"))) {
  test("Phase 6.3.6 Atlas role plan tests", { skip: "production-recovery-atlas-roles.plan.json is not present (intentionally untracked; unused Phase 6.3.6 pipeline)" }, () => {});
  return;
}
const { provisionRoles } = require("../scripts/provision-atlas-recovery-roles");
const { generatePayloads } = require("../scripts/generate-atlas-recovery-roles");
const plan = generatePayloads(require("../production-recovery-atlas-roles.plan.json"));

const projectId = "1234567890abcdef12345678";
const clientId = "mdb_sa_id_" + projectId;
const clientSecret = "mdb_sa_sk_fixture-do-not-print";
const token = "fixture-token-do-not-print";
const credentials = { projectId, clientId, clientSecret, confirmation: null };
const authorized = { ...credentials, confirmation: "CREATE ATLAS ROLES " + projectId + "/" + plan.cluster };
const group = "/api/atlas/v2/groups/" + projectId;
const rolesPath = group + "/customDBRoles/roles";

function fixture({ initial = [], changePost, changeCluster = {}, changeProject = {}, changeFinal } = {}) {
  const roles = new Map(initial.map((role) => [role.roleName, structuredClone(role)]));
  const requests = [];
  const newPosts = [];
  let roleLists = 0;
  const json = (body, status = 200) => Response.json(body, { status });
  const options = {
    wait: async () => {},
    fetchImpl: async (address, options) => {
      const url = new URL(address);
      assert.equal(url.origin, "https://cloud.mongodb.com");
      assert.equal(url.search, "");
      assert.equal(options.redirect, "error");
      assert.ok(options.signal instanceof AbortSignal);
      requests.push([options.method, url.pathname]);
      if (url.pathname === "/api/oauth/token") {
        assert.equal(options.method, "POST");
        assert.equal(options.headers.authorization, "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"));
        assert.equal(options.body, "grant_type=client_credentials");
        return json({ token_type: "Bearer", access_token: token });
      }
      assert.equal(options.headers.authorization, "Bearer " + token);
      assert.equal(options.headers.accept, "application/vnd.atlas.2025-03-12+json");
      if (url.pathname === group) return json({ id: projectId, ...changeProject });
      if (url.pathname === group + "/clusters/" + plan.cluster) {
        return json({
          groupId: projectId, name: plan.cluster, connectionStrings: { standardSrv: "mongodb+srv://" + plan.hostname },
          ...changeCluster
        });
      }
      if (url.pathname === rolesPath && options.method === "GET") {
        roleLists++;
        const observed = [...roles.values()];
        return json(roleLists === 2 && changeFinal ? changeFinal(observed) : observed);
      }
      if (url.pathname === rolesPath && options.method === "POST") {
        const body = JSON.parse(options.body);
        assert.equal(options.headers["content-type"], "application/json");
        assert.deepEqual(body, plan.roleBodies.find((role) => role.roleName === body.roleName));
        assert.equal(roleLists, 1);
        newPosts.push(body.roleName);
        if (changePost) {
          const replacement = await changePost(body, roles, json, newPosts.length);
          if (replacement) return replacement;
        }
        roles.set(body.roleName, body);
        // A complete read-back, rather than a create response body, is the proof.
        return new Response("malformed acknowledgement", { status: 202 });
      }
      assert.equal(options.method, "GET");
      assert.ok(url.pathname.startsWith(rolesPath + "/"));
      const role = roles.get(url.pathname.slice(rolesPath.length + 1));
      return role ? json(role) : json({ detail: clientSecret }, 404);
    }
  };
  return { options, requests, newPosts };
}

test("preflight inventories only after project and SRV identity checks and normalizes role resources", async () => {
  const first = structuredClone(plan.roleBodies[0]);
  first.actions.reverse();
  for (const action of first.actions) {
    action.resources.reverse();
    action.resources.forEach((resource) => { delete resource.cluster; });
  }
  delete first.inheritedRoles;
  const f = fixture({ initial: [first] });
  const result = await provisionRoles("--preflight", credentials, f.options);
  assert.equal(result.plannedRoles, 9);
  assert.equal(result.plannedGrants, 165);
  assert.deepEqual(result.roles[0], { roleName: first.roleName, status: "matching" });
  assert.deepEqual(f.requests, [
    ["POST", "/api/oauth/token"], ["GET", group], ["GET", group + "/clusters/" + plan.cluster], ["GET", rolesPath]
  ]);
  assert.deepEqual(f.newPosts, []);
});

test("apply only posts missing roles sequentially, then verifies the full matrix", async () => {
  const first = plan.roleBodies[0];
  const f = fixture({ initial: [first] });
  const progress = [];
  const result = await provisionRoles("--apply", authorized, { ...f.options, report: (row) => progress.push(row) });
  assert.equal(result.verifiedRoles, 9);
  assert.equal(result.verifiedGrants, 165);
  assert.deepEqual(f.newPosts, plan.roleBodies.slice(1).map(({ roleName }) => roleName));
  assert.deepEqual(result.roles[0], { roleName: first.roleName, status: "already_matching" });
  assert.deepEqual(result.roles, progress);
  const expected = plan.roleBodies.slice(1).flatMap(({ roleName }) =>
    [["POST", rolesPath], ["GET", rolesPath + "/" + roleName]]);
  assert.deepEqual(f.requests.slice(4), [...expected, ["GET", rolesPath]]);
});

test("confirmation, wrong project, wrong cluster and an existing conflict all prevent role POSTs", async () => {
  const noNetwork = () => assert.fail("invalid input cannot request an access token");
  await assert.rejects(provisionRoles("--apply", credentials, { fetchImpl: noNetwork }), /exactly match/);
  await assert.rejects(provisionRoles("--preflight", { ...credentials, clientId: clientId + "\n" }, { fetchImpl: noNetwork }),
    /standard input/);

  const badProject = fixture({ changeProject: { id: "0".repeat(24) } });
  await assert.rejects(provisionRoles("--apply", authorized, badProject.options), /approved destination/);
  assert.deepEqual(badProject.newPosts, []);
  const badCluster = fixture({ changeCluster: { connectionStrings: { standardSrv: "mongodb+srv://wrong.mongodb.net" } } });
  await assert.rejects(provisionRoles("--apply", authorized, badCluster.options), /approved destination/);
  assert.deepEqual(badCluster.newPosts, []);

  const conflict = fixture({ initial: [{ ...plan.roleBodies.at(-1), inheritedRoles: [{ db: "admin", role: "atlasAdmin" }] }] });
  await assert.rejects(provisionRoles("--apply", authorized, conflict.options), (error) =>
    error.diagnostic.stage === "role-inventory" && error.diagnostic.conflicts[0] === plan.roleBodies.at(-1).roleName);
  assert.deepEqual(conflict.newPosts, []);
});

test("conflict or dropped POST response reconciles by exact GET without a second POST", async () => {
  const f = fixture({ changePost(body, roles, json, count) {
    if (count > 2) return undefined;
    roles.set(body.roleName, body);
    if (count === 1) return json({ detail: clientSecret }, 409);
    throw new Error("Dropped response " + token);
  } });
  const result = await provisionRoles("--apply", authorized, f.options);
  assert.equal(result.roles[0].status, "verified_after_ambiguous_create");
  assert.equal(result.roles[1].status, "verified_after_ambiguous_create");
  assert.equal(new Set(f.newPosts).size, 9);
  assert.equal(f.newPosts.length, 9);
  assert.doesNotMatch(JSON.stringify(result), /do-not-print/);
});

test("unverified creation halts after bounded GET-only polling and final drift cannot report success", async () => {
  const missing = fixture({ changePost: (_body, _roles, json) => json({ detail: clientSecret }, 409) });
  await assert.rejects(provisionRoles("--apply", authorized, missing.options), (error) =>
    error.diagnostic.stage === "role-readback" && !JSON.stringify(error.diagnostic).includes(clientSecret));
  assert.equal(missing.newPosts.length, 1);
  assert.equal(missing.requests.filter(([method, route]) => method === "GET" && route.startsWith(rolesPath + "/")).length, 6);

  const changed = fixture({ changeFinal: (roles) => roles.slice(1) });
  await assert.rejects(provisionRoles("--apply", authorized, changed.options), (error) =>
    error.diagnostic.stage === "final-readback" && error.diagnostic.unverified[0] === plan.roleBodies[0].roleName);
});

test("API errors expose only stage and HTTP status, and reject redirect behavior", async () => {
  await assert.rejects(provisionRoles("--preflight", credentials, {
    fetchImpl: async (_url, options) => {
      assert.equal(options.redirect, "error");
      return Response.json({ detail: clientSecret, errorCode: token }, { status: 401 });
    }
  }), (error) => {
    assert.equal(error.diagnostic.stage, "oauth-token");
    assert.equal(error.diagnostic.httpStatus, 401);
    assert.doesNotMatch(JSON.stringify(error.diagnostic), /do-not-print/);
    return true;
  });
});
