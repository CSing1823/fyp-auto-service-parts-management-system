"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { runConfiguredBackup } = require("../scripts/backup-database");
const {
  SCOPED_ATLAS_HOST, SCOPED_LOCAL_FLAG, SCOPED_RUNTIME_USER, SCOPED_BACKUP_USER, assertScopedMongoUri,
  isScopedMongoIdentity, requestedLocalScope, loadScopedMongoUri
} = require("../scripts/scoped-local-credentials");

const testPassword = "a".repeat(64);
const makeUri = (username) => `mongodb+srv://${username}:${testPassword}@${SCOPED_ATLAS_HOST}/fyp_db?authSource=admin&w=majority`;

test("scope selection and exact Atlas identity are validated without exposing credentials", () => {
  assert.equal(requestedLocalScope([], {}), false);
  assert.equal(requestedLocalScope(["--scoped"], {}), true);
  assert.equal(requestedLocalScope([], { [SCOPED_LOCAL_FLAG]: "true" }), true);
  assert.throws(() => requestedLocalScope([], { [SCOPED_LOCAL_FLAG]: "True" }));
  assert.throws(() => requestedLocalScope(["--anything"], {}));
  const uri = makeUri(SCOPED_RUNTIME_USER);
  assert.equal(assertScopedMongoUri(uri, SCOPED_RUNTIME_USER), uri);
  assert.equal(isScopedMongoIdentity(uri.replace("fyp_runtime", "%66yp_runtime"), SCOPED_RUNTIME_USER), true);
  for (const unsafe of [
    uri.replace("mongodb+srv://", "mongodb://"), uri.replace("/fyp_db", "/admin"),
    uri.replace(SCOPED_ATLAS_HOST, "different.mongodb.net"), uri.replace("authSource=admin", "authSource=different"),
    uri.replace(testPassword, ""), uri + "&tls=false", uri + "&W=majority", uri + "&proxyHost=elsewhere"
  ]) {
    assert.throws(() => assertScopedMongoUri(unsafe, SCOPED_RUNTIME_USER),
      (error) => /exact approved fyp_db/.test(error.message) && !error.message.includes(testPassword));
  }
  assert.throws(() => assertScopedMongoUri(uri, SCOPED_BACKUP_USER), /assigned identity/);
});

test("scope requires a verified local vault credential and zeroes the decoded buffer", async () => {
  const bytes = Buffer.from(testPassword);
  await loadScopedMongoUri(SCOPED_BACKUP_USER, {
    environment: {},
    readCredential: async ({ username }) => {
      assert.equal(username, SCOPED_BACKUP_USER);
      return bytes;
    }
  });
  assert.deepEqual(bytes, Buffer.alloc(64));
  await assert.rejects(loadScopedMongoUri(SCOPED_BACKUP_USER, {
    environment: { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    readCredential: () => assert.fail("Unsafe transport must be refused first.")
  }), /TLS certificate validation/);
});

test("scoped backup never consults fallback configuration or launches without its confirmed credential", async () => {
  await assert.rejects(runConfiguredBackup(["--scoped"], {
    environment: { MONGODB_URI: makeUri(SCOPED_RUNTIME_USER), FYP_MAINTENANCE_ENABLED: "false" },
    readCredential: async ({ username }) => {
      assert.equal(username, SCOPED_BACKUP_USER);
      return null;
    },
    makeClient: () => assert.fail("No database client should be constructed."),
    loadLegacyEnvironment: () => assert.fail("Scoped backup must not load fallback options."),
    executeBackup: () => assert.fail("Scoped backup must stop without vault credentials.")
  }), /confirmed scoped MongoDB credential is unavailable/);
});

test("legacy entrypoint retains its path but refuses scoped users that would evade explicit backup admission", async () => {
  for (const username of [SCOPED_RUNTIME_USER, SCOPED_BACKUP_USER, "fyp_backup_pin"]) {
    await assert.rejects(runConfiguredBackup([], {
      environment: {},
      loadLegacyEnvironment: (env) => { env.MONGODB_URI = makeUri(username); },
      executeBackup: () => assert.fail("No scoped identity can take the ordinary ungated path.")
    }), /explicit scoped backup path/);
  }
  const baselineUri = makeUri("fixture_legacy");
  const result = await runConfiguredBackup([], {
    environment: {},
    loadLegacyEnvironment: (env) => { env.MONGODB_URI = baselineUri; },
    executeBackup: (options) => options.uri
  });
  assert.equal(result, baselineUri);
});
