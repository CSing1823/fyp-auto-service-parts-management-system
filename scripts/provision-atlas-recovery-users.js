"use strict";

const { spawnSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const {
  approvedPlan, atlasProjectSession, parseInput, inventoryStatus, responseJson, discard,
  fail, ProvisioningError, READBACK_DELAYS_MS, readStdin
} = require("./provision-atlas-recovery-roles");

const PROJECT_ID = "69e0cf68e7e3fa7b55322bab";
const PAGE_SIZE = 500;
const MAX_USERS = 900;
const VAULT_STATUSES = new Set(["missing", "pending", "confirmed"]);
const ALTERNATIVE_AUTH = ["awsIAMType", "ldapAuthType", "oidcAuthType", "x509Type"];

function requestVault(input) {
  const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const helper = join(__dirname, "atlas-recovery-user-vault.ps1");
  const result = spawnSync(powershell, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", helper
  ], {
    input: JSON.stringify(input) + "\n",
    encoding: "utf8", windowsHide: true, timeout: 20000, maxBuffer: 16384
  });
  if (result.error || result.status !== 0) fail("vault", "The credential vault refused or could not complete the request.");
  let output;
  try {
    output = JSON.parse(result.stdout.replace(/^\uFEFF/, ""));
  } catch {
    fail("vault", "The credential vault did not return a valid status.");
  }
  if (!output || Object.keys(output).length !== 1 || !VAULT_STATUSES.has(output.status)) {
    fail("vault", "The credential vault did not return a valid status.");
  }
  return output.status;
}

function exactUser(observed, expected) {
  if (observed?.username !== expected.username || observed.databaseName !== "admin" ||
      observed.deleteAfterDate != null ||
      ALTERNATIVE_AUTH.some((field) => observed[field] !== undefined && observed[field] !== "NONE") ||
      !Array.isArray(observed.roles) || observed.roles.length !== expected.roles.length ||
      !Array.isArray(observed.scopes) || observed.scopes.length !== 1 ||
      observed.scopes[0]?.name !== expected.scopes[0].name || observed.scopes[0]?.type !== "CLUSTER") {
    return false;
  }
  const actual = observed.roles.map((role) => role?.roleName);
  return new Set(actual).size === actual.length &&
    observed.roles.every((role) => role?.databaseName === "admin" && (role.collectionName === undefined || role.collectionName === "")) &&
    expected.roles.every((role) => actual.includes(role.roleName));
}

async function listUsers(api, usersPath) {
  const users = new Map();
  let total;
  for (let page = 1; page <= Math.ceil(MAX_USERS / PAGE_SIZE); page++) {
    const endpoint = usersPath + "?includeCount=true&itemsPerPage=" + PAGE_SIZE + "&pageNum=" + page;
    const inventory = await responseJson(await api(endpoint, "user-inventory"), "user-inventory");
    if (!Array.isArray(inventory?.results) || !Number.isInteger(inventory.totalCount) ||
        inventory.totalCount < 0 || inventory.totalCount > MAX_USERS ||
        (total !== undefined && total !== inventory.totalCount)) {
      fail("user-inventory", "Atlas did not return a stable complete database-user inventory.");
    }
    total = inventory.totalCount;
    if (inventory.results.length !== Math.min(PAGE_SIZE, total - users.size)) {
      fail("user-inventory", "Atlas returned an incomplete database-user inventory.");
    }
    for (const user of inventory.results) {
      if (typeof user?.username !== "string" || !user.username || typeof user.databaseName !== "string" || !user.databaseName) {
        fail("user-inventory", "Atlas returned a database user without an authentication identity.");
      }
      const key = JSON.stringify([user.username, user.databaseName]);
      if (users.has(key)) fail("user-inventory", "Atlas returned a repeated database-user identity.");
      users.set(key, user);
    }
    if (users.size === total) return [...users.values()];
  }
  fail("user-inventory", "Atlas database-user inventory exceeded the rehearsal scope.");
}

function userStatus(users, expected) {
  const matches = users.filter(({ username }) => username === expected.username);
  if (!matches.length) return "missing";
  return matches.length === 1 && exactUser(matches[0], expected) ? "matching" : "conflict";
}

async function verifyRoles(api, projectPath, plan) {
  const path = projectPath + "/customDBRoles/roles";
  const roles = await responseJson(await api(path, "role-verification"), "role-verification");
  const unverified = inventoryStatus(roles, plan.roleBodies).filter(({ status }) => status !== "matching")
    .map(({ roleName }) => roleName);
  if (unverified.length) fail("role-verification", "All nine approved custom roles must match before credentials are usable.", { unverified });
}

async function readbackUser(api, usersPath, expected, wait) {
  const userPath = usersPath + "/admin/" + expected.username;
  for (const milliseconds of READBACK_DELAYS_MS) {
    if (milliseconds) await wait(milliseconds);
    const response = await api(userPath, "user-readback");
    if (response.status === 404) {
      await discard(response);
      continue;
    }
    const observed = await responseJson(response, "user-readback");
    if (!exactUser(observed, expected)) {
      fail("user-readback", "Atlas returned a different database-user definition. Preserve the pending vault entry.", {
        username: expected.username
      });
    }
    return;
  }
  fail("user-readback", "The database-user outcome is unconfirmed. Preserve the pending vault entry and run preflight.", {
    username: expected.username
  });
}

async function createUser(api, usersPath, expected, vault, wait) {
  const username = expected.username;
  const password = randomBytes(32).toString("hex");
  // Atomic preparation is the authorization to issue a single POST for this identity.
  // The opaque password is never recovered or replaced on retry.
  if (await vault("prepare", username, password) !== "pending") {
    fail("vault", "The credential vault did not confirm atomic preparation. No create request was made.", { username });
  }
  let response;
  try {
    response = await api(usersPath, "user-create", { ...expected, groupId: PROJECT_ID, password });
  } catch (error) {
    if (!(error instanceof ProvisioningError)) throw error;
  }
  let acknowledged = false;
  if (response) {
    const statusCode = response.status;
    if (statusCode === 201) {
      const payload = await responseJson(response, "user-create").catch(() => null);
      acknowledged = exactUser(payload, expected);
    } else {
      await discard(response);
      const uncertain = [408, 409, 429].includes(statusCode) || statusCode >= 500 || response.ok;
      if (!uncertain) fail("user-create", "Atlas refused database-user creation. Preserve the pending vault entry.", {
        username, httpStatus: statusCode
      });
    }
  }
  await readbackUser(api, usersPath, expected, wait);
  if (!acknowledged) fail("user-readback", "Atlas shows matching settings, but the create acknowledgement is uncertain. Independently verify the pending password.", {
    username, status: "matching_pending_password_validation"
  });
  if (await vault("confirm", username) !== "confirmed") {
    fail("vault", "The credential vault could not confirm the acknowledged create. Preserve its evidence.", { username });
  }
  return "created_vault_confirmed";
}

async function provisionUsers(mode, input, { fetchImpl = fetch, store = requestVault, wait = delay, report = () => {} } = {}) {
  if (!["--preflight", "--apply"].includes(mode)) fail("input", "Use exactly --preflight or --apply.");
  const plan = approvedPlan();
  const { projectId } = parseInput(mode, input, plan.cluster, "USERS");
  if (projectId !== PROJECT_ID || plan.userAssignments.length !== 8) {
    fail("input", "This command is restricted to the approved Atlas project and eight database users.");
  }
  const vault = async (operation, username, password) => {
    try {
      const state = await store({ operation, projectId, cluster: plan.cluster, username, ...(password && { password }) });
      if (VAULT_STATUSES.has(state)) return state;
    } catch {
      // Provider output, exception details and raw secrets stay out of diagnostics.
    }
    fail("vault", "The credential vault refused or could not complete the request.", { username });
  };

  const { api, projectPath } = await atlasProjectSession(fetchImpl, input, plan);
  const usersPath = projectPath + "/databaseUsers";
  await verifyRoles(api, projectPath, plan);
  const existing = await listUsers(api, usersPath);
  const initial = [];
  for (const user of plan.userAssignments) {
    const status = userStatus(existing, user);
    initial.push({ username: user.username, status, vault: await vault("status", user.username) });
  }
  const blockers = initial.filter(({ status, vault }) => status === "conflict" ||
    (status === "missing" && vault !== "missing") || (status === "matching" && vault === "pending"));
  const destination = { projectId, cluster: plan.cluster, hostname: plan.hostname };
  if (mode === "--preflight") return {
    mode: "preflight", ...destination, verifiedRoles: 9, verifiedGrants: plan.grantCount,
    plannedUsers: 8, users: initial, blockers
  };
  if (blockers.length) fail("user-inventory", "The database-user inventory or pending vault state requires independent review. No users were created.", { blockers });

  const users = [];
  for (const [index, state] of initial.entries()) {
    const expected = plan.userAssignments[index];
    const outcome = state.status === "missing" ? await createUser(api, usersPath, expected, vault, wait) :
      state.vault === "confirmed" ? "matching_vault_confirmed" : "matching_password_unknown";
    const record = { username: expected.username, status: outcome };
    users.push(record);
    report(record);
  }
  await verifyRoles(api, projectPath, plan);
  const final = await listUsers(api, usersPath);
  const unverified = plan.userAssignments.filter((user) => userStatus(final, user) !== "matching").map(({ username }) => username);
  if (unverified.length) fail("final-readback", "Atlas does not contain every exact database-user definition. Run preflight before any subsequent apply.", { unverified });
  return { mode: "apply", ...destination, verifiedRoles: 9, verifiedGrants: plan.grantCount, verifiedUsers: 8, users };
}

async function main(args) {
  if (args.length !== 1 || !["--preflight", "--apply"].includes(args[0])) {
    fail("input", "Use exactly --preflight or --apply. Pass credentials only through standard input.");
  }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") fail("tls", "TLS certificate validation must be enabled.");
  return provisionUsers(args[0], await readStdin(process.stdin), {
    report: (result) => console.error(JSON.stringify(result))
  });
}

if (require.main === module) {
  main(process.argv.slice(2)).then((result) => console.log(JSON.stringify(result, null, 2))).catch((error) => {
    console.error(JSON.stringify(error instanceof ProvisioningError ? error.diagnostic : {
      stage: "local", message: "Atlas database-user provisioning stopped. Review local configuration or run preflight."
    }));
    process.exitCode = 1;
  });
}

module.exports = { provisionUsers };
