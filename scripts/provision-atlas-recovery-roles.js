"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { generatePayloads } = require("./generate-atlas-recovery-roles");

const ATLAS = "https://cloud.mongodb.com";
const ATLAS_API_VERSION = "application/vnd.atlas.2025-03-12+json";
const PLAN_PATH = path.join(__dirname, "..", "production-recovery-atlas-roles.plan.json");
const REQUEST_TIMEOUT_MS = 12000;
const READBACK_DELAYS_MS = [0, 1000, 2000, 4000, 8000, 15000];
const MAX_INPUT_BYTES = 8192;

class ProvisioningError extends Error {
  constructor(stage, message, details) {
    super(message);
    this.diagnostic = { stage, message, ...details };
  }
}

function fail(stage, message, details) {
  throw new ProvisioningError(stage, message, details);
}

function parseInput(mode, input, cluster, approvalSubject = "ROLES") {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => !["projectId", "clientId", "clientSecret", "confirmation"].includes(key)) ||
      typeof input.projectId !== "string" || !/^[a-f0-9]{24}$/.test(input.projectId) || input.projectId.length !== 24 ||
      typeof input.clientId !== "string" || !/^mdb_sa_id_[a-fA-F0-9]{24}$/.test(input.clientId) || input.clientId.length !== 34 ||
      typeof input.clientSecret !== "string" || !/^mdb_sa_sk_[\x21-\x7e]{1,1024}$/.test(input.clientSecret) ||
      input.clientSecret.trim() !== input.clientSecret) {
    fail("input", "Provide the Atlas project ID and service-account credentials through standard input.");
  }
  const confirmation = "CREATE ATLAS " + approvalSubject;
  if (mode === "--apply" && input.confirmation !== confirmation + " " + input.projectId + "/" + cluster) {
    fail("input", "The apply confirmation must exactly match " + confirmation + " <projectId>/" + cluster + ".");
  }
  if (mode === "--preflight" && input.confirmation != null) {
    fail("input", "Preflight takes no apply confirmation.");
  }
  return input;
}

function grantKeys(role) {
  if (!Array.isArray(role?.actions) ||
      (role.inheritedRoles !== undefined && (!Array.isArray(role.inheritedRoles) || role.inheritedRoles.length))) {
    return null;
  }
  const grants = new Set();
  for (const entry of role.actions) {
    if (typeof entry?.action !== "string" || !Array.isArray(entry.resources) || !entry.resources.length ||
        Object.keys(entry).some((key) => !["action", "resources"].includes(key))) return null;
    for (const resource of entry.resources) {
      if (!resource || (resource.cluster !== undefined && resource.cluster !== false) ||
          typeof resource.db !== "string" || !resource.db ||
          (resource.collection !== undefined && typeof resource.collection !== "string") ||
          Object.keys(resource).some((key) => !["cluster", "db", "collection"].includes(key))) return null;
      grants.add(JSON.stringify([entry.action, resource.db, resource.collection ?? ""]));
    }
  }
  return [...grants].sort();
}

function exactRole(observed, expected) {
  return observed?.roleName === expected.roleName &&
    JSON.stringify(grantKeys(observed)) === JSON.stringify(grantKeys(expected));
}

function inventoryStatus(inventory, expectedRoles) {
  if (!Array.isArray(inventory)) fail("role-inventory", "Atlas did not return a complete custom-role array.");
  const observedByName = new Map();
  for (const role of inventory) {
    if (typeof role?.roleName !== "string" || !role.roleName || observedByName.has(role.roleName)) {
      fail("role-inventory", "Atlas returned malformed or duplicate custom roles.");
    }
    observedByName.set(role.roleName, role);
  }
  return expectedRoles.map((role) => ({
    roleName: role.roleName,
    status: observedByName.has(role.roleName) ?
      (exactRole(observedByName.get(role.roleName), role) ? "matching" : "conflict") : "missing"
  }));
}

async function request(fetchImpl, endpoint, stage, options) {
  try {
    return await fetchImpl(ATLAS + endpoint, { ...options, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch {
    fail(stage, "The Atlas request did not return an HTTP result.");
  }
}

async function discard(response) {
  await response.body?.cancel().catch(() => {});
}

async function responseJson(response, stage) {
  if (!response.ok) {
    await discard(response);
    fail(stage, "Atlas refused the request. Review its HTTP status and the service account's project access.", {
      httpStatus: response.status
    });
  }
  try {
    return await response.json();
  } catch {
    fail(stage, "Atlas did not return a complete JSON response.");
  }
}

async function accessToken(fetchImpl, { clientId, clientSecret }) {
  const response = await request(fetchImpl, "/api/oauth/token", "oauth-token", {
    method: "POST",
    headers: {
      accept: "application/json",
      authorization: "Basic " + Buffer.from(clientId + ":" + clientSecret, "utf8").toString("base64"),
      "content-type": "application/x-www-form-urlencoded",
      "cache-control": "no-cache"
    },
    body: "grant_type=client_credentials"
  });
  const payload = await responseJson(response, "oauth-token");
  if (typeof payload?.access_token !== "string" || !/^[A-Za-z0-9._~+\/=-]{1,16384}$/.test(payload.access_token) ||
      typeof payload.token_type !== "string" || payload.token_type.toLowerCase() !== "bearer") {
    fail("oauth-token", "Atlas did not return a valid Bearer token response.");
  }
  return payload.access_token;
}

function verifyCluster(projectId, project, cluster, plan) {
  let srv;
  try {
    srv = new URL(cluster?.connectionStrings?.standardSrv);
  } catch {
    fail("destination", "Atlas did not return a valid standard SRV connection string.");
  }
  if (project?.id !== projectId || cluster?.groupId !== projectId || cluster?.name !== plan.cluster ||
      srv.protocol !== "mongodb+srv:" || srv.hostname !== plan.hostname || srv.username || srv.password || srv.port ||
      srv.hash || !["", "/"].includes(srv.pathname)) {
    fail("destination", "Atlas project, cluster name, or standard SRV hostname does not match the approved destination.");
  }
}

async function readbackRole(api, rolePath, role, wait) {
  for (const milliseconds of READBACK_DELAYS_MS) {
    if (milliseconds) await wait(milliseconds);
    const response = await api(rolePath, "role-readback");
    if (response.status === 404) {
      await discard(response);
      continue;
    }
    const observed = await responseJson(response, "role-readback");
    if (!exactRole(observed, role)) {
      fail("role-readback", "The role exists with a different definition. Stop for operator review.", {
        roleName: role.roleName
      });
    }
    return;
  }
  fail("role-readback", "The role outcome is still unconfirmed. Run a fresh preflight before any subsequent apply.", {
    roleName: role.roleName
  });
}

async function createRole(api, rolesPath, role, wait) {
  let response;
  try {
    response = await api(rolesPath, "role-create", role);
  } catch (error) {
    if (!(error instanceof ProvisioningError)) throw error;
    // A transport error provides no evidence that Atlas rejected the POST.
  }
  if (response) {
    await discard(response);
    const uncertain = [408, 409, 429].includes(response.status) || response.status >= 500;
    if (!response.ok && !uncertain) {
      fail("role-create", "Atlas refused role creation. Stop and run preflight before any subsequent apply.", {
        roleName: role.roleName, httpStatus: response.status
      });
    }
  }
  // Resolve accepted, conflicting and ambiguous POSTs by reading this exact role.
  // Never issue a second POST in this execution.
  await readbackRole(api, rolesPath + "/" + role.roleName, role, wait);
  return response?.status === 202 ? "created" : "verified_after_ambiguous_create";
}

function approvedPlan() {
  const plan = generatePayloads(JSON.parse(fs.readFileSync(PLAN_PATH, "utf8")));
  const grantCount = plan.roleBodies.reduce((count, role) => count + grantKeys(role).length, 0);
  if (plan.roleBodies.length !== 9 || grantCount !== 165) {
    fail("plan", "The approved plan must contain exactly nine roles and 165 action-resource grants.");
  }
  return { ...plan, grantCount };
}

async function atlasProjectSession(fetchImpl, input, plan) {
  const { projectId } = input;
  const token = await accessToken(fetchImpl, input);
  const api = (endpoint, stage, payload) => request(fetchImpl, endpoint, stage, {
    method: payload ? "POST" : "GET",
    headers: {
      accept: ATLAS_API_VERSION,
      authorization: "Bearer " + token,
      ...(payload && { "content-type": "application/json" })
    },
    ...(payload && { body: JSON.stringify(payload) })
  });
  const projectPath = "/api/atlas/v2/groups/" + projectId;
  const project = await responseJson(await api(projectPath, "project-lookup"), "project-lookup");
  const cluster = await responseJson(await api(projectPath + "/clusters/" + plan.cluster, "cluster-lookup"), "cluster-lookup");
  verifyCluster(projectId, project, cluster, plan);
  return { api, projectPath };
}

async function provisionRoles(mode, input, { fetchImpl = fetch, wait = delay, report = () => {} } = {}) {
  if (!["--preflight", "--apply"].includes(mode)) fail("input", "Use exactly --preflight or --apply.");
  const plan = approvedPlan();
  const { projectId } = parseInput(mode, input, plan.cluster);
  const grantCount = plan.grantCount;
  const { api, projectPath } = await atlasProjectSession(fetchImpl, input, plan);
  const rolesPath = projectPath + "/customDBRoles/roles";
  const initial = inventoryStatus(await responseJson(await api(rolesPath, "role-inventory"), "role-inventory"), plan.roleBodies);
  const conflicts = initial.filter(({ status }) => status === "conflict").map(({ roleName }) => roleName);
  if (conflicts.length) {
    fail("role-inventory", "An approved role has different permissions. No roles were created or changed.", { conflicts });
  }

  const destination = { projectId, cluster: plan.cluster, hostname: plan.hostname };
  if (mode === "--preflight") return { mode: "preflight", ...destination, plannedRoles: 9, plannedGrants: grantCount, roles: initial };

  const roles = [];
  for (const [index, { roleName, status }] of initial.entries()) {
    const outcome = status === "matching" ? "already_matching" : await createRole(api, rolesPath, plan.roleBodies[index], wait);
    const result = { roleName, status: outcome };
    roles.push(result);
    report(result);
  }
  const final = inventoryStatus(await responseJson(await api(rolesPath, "final-readback"), "final-readback"), plan.roleBodies);
  const unverified = final.filter(({ status }) => status !== "matching").map(({ roleName }) => roleName);
  if (unverified.length) fail("final-readback", "Atlas does not contain every exact role definition. Run preflight before any subsequent apply.", { unverified });
  return { mode: "apply", ...destination, verifiedRoles: 9, verifiedGrants: grantCount, roles };
}

async function readStdin(stream) {
  if (stream.isTTY) fail("input", "Pipe a credential JSON object to standard input.");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > MAX_INPUT_BYTES) fail("input", "The standard input payload exceeds its limit.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    fail("input", "Standard input does not contain valid credential JSON.");
  }
}

async function main(args) {
  if (args.length !== 1 || !["--preflight", "--apply"].includes(args[0])) {
    fail("input", "Use exactly --preflight or --apply. Pass credentials only through standard input.");
  }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") fail("tls", "TLS certificate validation must be enabled.");
  return provisionRoles(args[0], await readStdin(process.stdin), {
    report: (result) => console.error(JSON.stringify(result))
  });
}

if (require.main === module) {
  main(process.argv.slice(2)).then((result) => console.log(JSON.stringify(result, null, 2))).catch((error) => {
    console.error(JSON.stringify(error instanceof ProvisioningError ? error.diagnostic : {
      stage: "local", message: "Atlas role provisioning stopped. Review the local configuration or run preflight."
    }));
    process.exitCode = 1;
  });
}

module.exports = {
  provisionRoles, approvedPlan, atlasProjectSession, parseInput, inventoryStatus, responseJson, discard, fail,
  ProvisioningError, READBACK_DELAYS_MS, readStdin
};
