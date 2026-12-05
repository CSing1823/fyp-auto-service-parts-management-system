"use strict";

const { spawnSync } = require("node:child_process");
const { constants, generateKeyPairSync, privateDecrypt } = require("node:crypto");
const { Resolver } = require("node:dns").promises;
const { join } = require("node:path");
const { MongoClient } = require("mongoose").mongo;
const { approvedPlan } = require("./provision-atlas-recovery-roles");

const PROJECT_ID = "69e0cf68e7e3fa7b55322bab";
const APPLICATION = "fyp_db";
const CONTROL = "fyp_recovery_control";
const READ_ACTIONS = new Set(["FIND", "LIST_COLLECTIONS", "LIST_INDEXES"]);
const DENIAL_CANDIDATES = [
  { db: CONTROL, collection: "productionRestoreVerifications" },
  { db: APPLICATION, collection: "Customers" },
  { db: CONTROL, collection: "maintenanceAudit" },
  { db: CONTROL, collection: "maintenancePermits" }
];
const READ_TIMEOUT_MS = 8000;
const MEMBER_PATTERN = /^([a-z0-9][a-z0-9.-]*\.mongodb\.net):(\d{1,5})$/;
const SAFE_CODES = new Map([
  [13, "authorization_denied"], [18, "authentication_failed"], [26, "namespace_unavailable"],
  [59, "command_unsupported"], [115, "command_unsupported"],
  ["Unauthorized", "authorization_denied"], ["AuthenticationFailed", "authentication_failed"],
  ["NamespaceNotFound", "namespace_unavailable"], ["CommandNotFound", "command_unsupported"],
  ["CommandNotSupported", "command_unsupported"],
  [8000, "atlas_operation_refused"], ["EACCES", "network_access_denied"], ["EPERM", "network_access_denied"],
  ["ECONNREFUSED", "network_error"], ["ECONNRESET", "network_error"], ["ENOTFOUND", "network_error"],
  ["ETIMEOUT", "network_timeout"], ["ETIMEDOUT", "network_timeout"],
  ["CERT_HAS_EXPIRED", "tls_error"], ["ERR_TLS_CERT_ALTNAME_INVALID", "tls_error"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "tls_error"], ["MongoServerSelectionError", "network_error"],
  ["MongoNetworkTimeoutError", "network_timeout"], ["MongoNetworkError", "network_error"]
]);

function atlasCategory(error) {
  const text = [error.message, error.errmsg, error.errorResponse?.errmsg]
    .filter((value) => typeof value === "string").join(" ");
  if (/not allowed in this atlas tier|not supported (?:in|on) (?:this atlas tier|atlas)|can't get regex from filter doc/i.test(text)) {
    return "command_unsupported";
  }
  if (/bad auth|authentication failed|failed to authenticate/i.test(text)) return "authentication_failed";
  if (/not authorized|unauthorized|does not have privileges|user is not allowed to do action/i.test(text)) return "authorization_denied";
  return "atlas_operation_refused";
}

function failure(error) {
  const queue = [error];
  const visited = new Set();
  let fallback;
  while (queue.length && visited.size < 24) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || visited.has(current)) continue;
    visited.add(current);
    if (current.code === 8000) return { code: 8000, category: atlasCategory(current) };
    const code = SAFE_CODES.has(current.code) ? current.code : current.codeName;
    if (SAFE_CODES.has(code)) {
      const category = SAFE_CODES.get(code);
      if (category === "authorization_denied" && atlasCategory(current) === "command_unsupported") {
        return { code, category: "command_unsupported" };
      }
      return { code, category };
    }
    if (!fallback && SAFE_CODES.has(current.name)) fallback = { code: current.name, category: SAFE_CODES.get(current.name) };
    queue.push(current.cause, current.reason, current.error, current.errorResponse);
    if (current.servers instanceof Map) queue.push(...[...current.servers.values()].slice(0, 12));
  }
  return fallback || { code: "UNCLASSIFIED", category: "operation_failed" };
}

function requestCredential({ projectId, cluster, username }, { environment } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { n, e } = publicKey.export({ format: "jwk" });
  const input = {
    operation: "read-confirmed", projectId, cluster, username,
    transportModulus: Buffer.from(n, "base64url").toString("base64"),
    transportExponent: Buffer.from(e, "base64url").toString("base64")
  };
  const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const helper = join(__dirname, "atlas-recovery-user-vault.ps1");
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", helper], {
    input: JSON.stringify(input) + "\n", encoding: "utf8", windowsHide: true, timeout: 20000, maxBuffer: 16384,
    ...(environment && { env: environment })
  });
  if (result.error || result.status !== 0) return null;
  try {
    const output = JSON.parse(result.stdout.replace(/^\uFEFF/, ""));
    if (!output || Object.keys(output).length !== 1 || typeof output.ciphertext !== "string") return null;
    const ciphertext = Buffer.from(output.ciphertext, "base64");
    if (ciphertext.length !== 256 || ciphertext.toString("base64") !== output.ciphertext) return null;
    return privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, ciphertext);
  } catch {
    return null;
  }
}

function memberAddress(value) {
  const match = MEMBER_PATTERN.exec(value || "");
  const port = Number(match?.[2]);
  return match && port > 0 && port <= 65535 ? match[1] + ":" + port : null;
}

async function dnsMembers(hostname, lookup) {
  const records = await lookup("_mongodb._tcp." + hostname);
  const members = records.map(({ name, port }) => memberAddress(String(name).toLowerCase().replace(/\.$/, "") + ":" + port));
  return members.length && members.every(Boolean) && new Set(members).size === members.length ? members : null;
}

function matchesTopology(hello, expected) {
  const members = ["hosts", "passives", "arbiters"].flatMap((key) => hello[key] || []).map(memberAddress);
  return hello.isWritablePrimary === true && typeof hello.setName === "string" && hello.setName.length > 0 &&
    expected.includes(hello.me) && expected.length === members.length && new Set(members).size === members.length &&
    members.every((member) => expected.includes(member));
}

function readChecks(plan, user) {
  const roleNames = user.roles.map(({ roleName }) => roleName);
  const appCollections = new Set(plan.roleBodies.flatMap(({ actions }) => actions.flatMap(({ resources }) =>
    resources.filter(({ db, collection }) => db === APPLICATION && collection).map(({ collection }) => collection))));
  const checked = new Map();
  for (const { actions } of plan.roleBodies.filter(({ roleName }) => roleNames.includes(roleName))) {
    for (const { action, resources } of actions) {
      if (!READ_ACTIONS.has(action)) continue;
      for (const { db, collection } of resources) {
        const collections = !collection && action !== "LIST_COLLECTIONS" ? appCollections : [collection];
        for (const name of collections) {
          checked.set(JSON.stringify([action, db, name]), { action, db, collection: name });
        }
      }
    }
  }
  const denied = DENIAL_CANDIDATES.find(({ db, collection }) => !checked.has(JSON.stringify(["FIND", db, collection])));
  return { positive: [...checked.values()], negative: denied && { action: "FIND", ...denied } };
}

async function runCheck(client, { action, db, collection }) {
  const database = client.db(db);
  switch (action) {
    case "FIND":
      // MongoDB requires FIND even when the predicate cannot return a document.
      await database.collection(collection).findOne({ _id: { $in: [] } }, { projection: { _id: 1 }, timeoutMS: READ_TIMEOUT_MS });
      return;
    case "LIST_COLLECTIONS":
      await database.runCursorCommand({ listCollections: 1 }, { timeoutMS: READ_TIMEOUT_MS }).toArray();
      return;
    case "LIST_INDEXES":
      await database.collection(collection).listIndexes({ timeoutMS: READ_TIMEOUT_MS }).toArray();
      return;
    default:
      throw new Error("Unexpected read action.");
  }
}

async function verifyUser(plan, user, members, readCredential, makeClient) {
  const username = user.username;
  const checks = readChecks(plan, user);
  const actions = {};
  for (const { action } of checks.positive) {
    actions[action] ??= { passed: 0, total: 0 };
    actions[action].total++;
  }
  const output = {
    username, status: "unverified", positive: { passed: 0, total: checks.positive.length, actions, issues: [] }, negative: null
  };
  let password;
  let client;
  try {
    try {
      password = await readCredential({ projectId: PROJECT_ID, cluster: plan.cluster, username });
      if (!Buffer.isBuffer(password) || password.length !== 64 || !/^[a-f0-9]{64}$/.test(password.toString("utf8"))) {
        output.connection = { code: "VAULT_UNAVAILABLE", category: "credential_unavailable" };
        return output;
      }
      client = makeClient("mongodb+srv://" + plan.hostname + "/fyp_db", {
        auth: { username, password: password.toString("utf8") }, authSource: "admin"
      });
    } catch {
      output.connection = { code: "VAULT_OR_CLIENT_UNAVAILABLE", category: "credential_or_client_unavailable" };
      return output;
    } finally {
      if (Buffer.isBuffer(password)) password.fill(0);
    }
    try {
      await client.connect();
      const hello = await client.db("admin").command({ hello: 1 }, { timeoutMS: READ_TIMEOUT_MS });
      if (!matchesTopology(hello, members)) {
        output.connection = { code: "TOPOLOGY_MISMATCH", category: "destination_unverified" };
        return output;
      }
    } catch (error) {
      output.connection = failure(error);
      return output;
    }
    output.connection = { category: "authenticated_and_verified" };
    for (const check of checks.positive) {
      try {
        await runCheck(client, check);
        output.positive.passed++;
        actions[check.action].passed++;
      } catch (error) {
        output.positive.issues.push({ ...check, ...failure(error) });
      }
    }
    if (checks.negative) {
      try {
        await runCheck(client, checks.negative);
        output.negative = { ...checks.negative, status: "unexpectedly_allowed" };
      } catch (error) {
        const reason = failure(error);
        output.negative = { ...checks.negative, status: reason.category === "authorization_denied" ? "denied" : "unverified", ...reason };
      }
    }
    if (output.negative?.status === "unexpectedly_allowed") output.status = "unexpected_permission";
    else if (!output.positive.issues.length && output.negative?.status === "denied") output.status = "verified";
    return output;
  } finally {
    await client?.close().catch(() => {});
  }
}

async function verifyPermissions({
  lookup = (name) => new Resolver({ timeout: 2500, tries: 2 }).resolveSrv(name),
  readCredential = requestCredential,
  makeClient = (uri, credentials) => new MongoClient(uri, {
    ...credentials, tls: true, readPreference: "primary", serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000,
    mongodbLogComponentSeverities: {
      default: "off", command: "off", topology: "off", serverSelection: "off", connection: "off", client: "off"
    }
  })
} = {}) {
  const plan = approvedPlan();
  const destination = { projectId: PROJECT_ID, cluster: plan.cluster, hostname: plan.hostname };
  let members;
  try {
    members = await dnsMembers(plan.hostname, lookup);
  } catch (error) {
    return { mode: "read-only", ...destination, status: "unverified", destinationCheck: failure(error), verifiedUsers: 0, users: [] };
  }
  if (!members) return {
    mode: "read-only", ...destination, status: "unverified",
    destinationCheck: { code: "DNS_MEMBERS_UNVERIFIED", category: "destination_unverified" }, verifiedUsers: 0, users: []
  };
  const users = [];
  for (const user of plan.userAssignments) users.push(await verifyUser(plan, user, members, readCredential, makeClient));
  const verifiedUsers = users.filter(({ status }) => status === "verified").length;
  return { mode: "read-only", ...destination, status: verifiedUsers === 8 ? "verified" : "unverified", verifiedUsers, users };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] !== "--read-only" || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    console.error("Use exactly --read-only with TLS certificate validation enabled.");
    process.exitCode = 1;
  } else {
    verifyPermissions().then((result) => {
      console.log(JSON.stringify(result, null, 2));
      if (result.status !== "verified") process.exitCode = 1;
    }).catch(() => {
      console.error("Atlas permission verification stopped before a complete report was available.");
      process.exitCode = 1;
    });
  }
}

module.exports = { verifyPermissions, failure, requestCredential, dnsMembers, matchesTopology };
