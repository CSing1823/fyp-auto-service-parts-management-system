"use strict";

const SCOPED_LOCAL_FLAG = "FYP_LOCAL_SCOPED_CREDENTIALS";
const SCOPED_ATLAS_HOST = "fyp-cluster.xlmrcgz.mongodb.net";
const SCOPED_RUNTIME_USER = "fyp_runtime";
const SCOPED_BACKUP_USER = "fyp_backup_normal";
const SCOPED_RESTORE_URI = "mongodb://127.0.0.1:27019/?directConnection=true";
const SCOPED_SOURCE_IDENTITY_URI = "mongodb+srv://" + SCOPED_ATLAS_HOST + "/fyp_db";
const PROJECT_ID = "69e0cf68e7e3fa7b55322bab";
const CLUSTER = "fyp-cluster";
const URI_OPTIONS = new Set(["authsource", "tls", "retrywrites", "w", "appname"]);
const STRIPPED_ENVIRONMENT = new Set([
  "MONGODB_URI", "MONGODB_RESTORE_URI", SCOPED_LOCAL_FLAG, "FYP_MAINTENANCE_ENABLED",
  "NODE_OPTIONS", "NODE_PATH", "NODE_DEBUG", "NODE_DEBUG_NATIVE", "NODE_TLS_REJECT_UNAUTHORIZED", "DEBUG"
]);
const AGENT_SECRETS = new Set([
  "SMTP_PASS", "MOCEAN_API_TOKEN", "CRON_SECRET",
  "FYP_PRIVILEGED_OTP_HMAC_KEY", "FYP_PRODUCTION_OTP_HMAC_KEY", "FYP_PRODUCTION_DASHBOARD_VIEW_KEY",
  "FYP_PRODUCTION_AGENT_PRIVATE_KEY"
]);

function scopedLocalEnabled(environment = process.env) {
  const entries = Object.entries(environment).filter(([key]) => key.toUpperCase() === SCOPED_LOCAL_FLAG);
  if (entries.length > 1) throw new Error("Scoped local credential mode is configured more than once.");
  const value = entries[0]?.[1];
  if (value === undefined || value === "false") return false;
  if (value === "true") return true;
  throw new Error(SCOPED_LOCAL_FLAG + " must be true or false.");
}

function requestedLocalScope(args, environment = process.env) {
  const scoped = scopedLocalEnabled(environment);
  if (!args.length) return scoped;
  if (args.length === 1 && args[0] === "--scoped") return true;
  throw new Error("Use --scoped for an explicit scoped local launch.");
}

function isScopedMongoIdentity(uri, username) {
  try {
    return typeof uri === "string" && decodeURIComponent(new URL(uri).username) === username;
  } catch {
    return false;
  }
}

function assertScopedMongoUri(uri, username) {
  const invalid = () => new Error("The scoped MongoDB connection must use its assigned identity and the exact approved fyp_db Atlas destination.");
  let parsed;
  try {
    if (typeof uri !== "string" || /[\u0000-\u0020\u007f]/.test(uri)) throw invalid();
    parsed = new URL(uri);
    if (!decodeURIComponent(parsed.password)) throw invalid();
  } catch {
    throw invalid();
  }
  if (![SCOPED_RUNTIME_USER, SCOPED_BACKUP_USER].includes(username) ||
      parsed.protocol !== "mongodb+srv:" || parsed.hostname !== SCOPED_ATLAS_HOST ||
      parsed.port || parsed.pathname !== "/fyp_db" || parsed.hash ||
      !parsed.password || !isScopedMongoIdentity(uri, username)) throw invalid();
  const keys = new Set();
  for (const [rawKey, value] of parsed.searchParams) {
    const key = rawKey.toLowerCase();
    if (!URI_OPTIONS.has(key) || keys.has(key) ||
        (key === "tls" && value !== "true") ||
        (key === "authsource" && value !== "admin") ||
        (key === "w" && value !== "majority")) throw invalid();
    keys.add(key);
  }
  return uri;
}

async function loadScopedMongoUri(username, {
  readCredential,
  environment = process.env
} = {}) {
  if (Object.entries(environment).some(([key, value]) =>
    key.toUpperCase() === "NODE_TLS_REJECT_UNAUTHORIZED" && value === "0")) {
    throw new Error("Scoped local credentials require TLS certificate validation.");
  }
  if (![SCOPED_RUNTIME_USER, SCOPED_BACKUP_USER].includes(username)) throw new Error("Unsupported scoped MongoDB identity.");
  let password;
  try {
    const context = { projectId: PROJECT_ID, cluster: CLUSTER, username };
    password = readCredential ? await readCredential(context) :
      require("./verify-atlas-recovery-permissions").requestCredential(context, {
        environment: buildScopedEnvironment(environment, { agent: true })
      });
    if (!Buffer.isBuffer(password) || password.length !== 64 || !/^[a-f0-9]{64}$/.test(password.toString("utf8"))) {
      throw new Error("Credential was not returned.");
    }
    const uri = "mongodb+srv://" + username + ":" + encodeURIComponent(password.toString("utf8")) +
      "@" + SCOPED_ATLAS_HOST + "/fyp_db?authSource=admin&tls=true&retryWrites=true&w=majority";
    return assertScopedMongoUri(uri, username);
  } catch {
    throw new Error("The confirmed scoped MongoDB credential is unavailable.");
  } finally {
    if (Buffer.isBuffer(password)) password.fill(0);
  }
}

function buildScopedEnvironment(environment, { agent = false, restore = false } = {}) {
  const result = {};
  for (const [key, value] of Object.entries(environment)) {
    const name = key.toUpperCase();
    if (STRIPPED_ENVIRONMENT.has(name) || /^FYP_.+_URI$/.test(name) || /^MONGODB_LOG_/.test(name)) continue;
    if (agent && AGENT_SECRETS.has(name)) continue;
    result[key] = value;
  }
  result[SCOPED_LOCAL_FLAG] = "true";
  result.FYP_MAINTENANCE_ENABLED = "true";
  if (restore) {
    // Local Restore only compares source and destination hosts before using V2.
    result.MONGODB_URI = SCOPED_SOURCE_IDENTITY_URI;
    result.MONGODB_RESTORE_URI = SCOPED_RESTORE_URI;
  }
  return result;
}

module.exports = {
  SCOPED_LOCAL_FLAG, SCOPED_ATLAS_HOST, SCOPED_RUNTIME_USER, SCOPED_BACKUP_USER, SCOPED_RESTORE_URI,
  SCOPED_SOURCE_IDENTITY_URI, scopedLocalEnabled, requestedLocalScope, isScopedMongoIdentity,
  assertScopedMongoUri, loadScopedMongoUri, buildScopedEnvironment
};
