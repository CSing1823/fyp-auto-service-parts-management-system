"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync } = require("node:crypto");
const { approvedAtlasUri, main } = require("../scripts/production-restore");
const { deviceAuthorization } = require("../scripts/production-restore-auth");

test("production CLI rejects direct restore and recovery before reading Atlas configuration", async () => {
  const environment = new Proxy({
    FYP_PRODUCTION_RESTORE_ENABLED: "true",
    FYP_MAINTENANCE_ENABLED: "true",
    FYP_PRODUCTION_DASHBOARD_ENABLED: "true"
  }, {
    get(flags, name) {
      assert.ok(Object.hasOwn(flags, name), "only feature flags may be read before action validation");
      return flags[name];
    }
  });
  await assert.rejects(main(["execute", "synthetic.archive"], environment), /Invalid recovery command/);
  await assert.rejects(main(["recover"], environment), /Invalid recovery command/);
  for (const action of [["execute-plan", "synthetic.archive"], ["recover-plan"]]) {
    await assert.rejects(main(action, environment), /Invalid recovery command/);
    await assert.rejects(main([...action, "invalid-digest"], environment), /reviewed plan digest/);
  }
});

test("production destination checks the complete configured Atlas namespace and security options without connecting", () => {
  const host = "fyp.example.mongodb.net";
  const allowed = `mongodb+srv://test:synthetic@${host}/fyp_db?w=majority&retryWrites=true`;
  assert.equal(approvedAtlasUri(allowed, host), allowed);
  for (const uri of [
    allowed.replace(host, "other.mongodb.net"), allowed.replace("fyp_db", "fyp_restore_test"),
    allowed + "&tls=false", allowed + "&proxyHost=elsewhere", allowed + "&w=1",
    "mongodb://127.0.0.1:27019/fyp_db"
  ]) assert.throws(() => approvedAtlasUri(uri, host));
});

test("production pin refuses the normal backup identity before connecting", async () => {
  const host = "fyp.example.mongodb.net";
  await assert.rejects(main(["execute-plan", "synthetic.archive", "a".repeat(64)], {
    FYP_PRODUCTION_RESTORE_ENABLED: "true",
    FYP_MAINTENANCE_ENABLED: "true",
    FYP_PRODUCTION_DASHBOARD_ENABLED: "true",
    FYP_PRODUCTION_ATLAS_HOST: host,
    FYP_MAINTENANCE_DEPLOYMENT_ID: "fixture",
    FYP_PRODUCTION_EXECUTE_URI: `mongodb+srv://fyp_restore_executor:synthetic@${host}/fyp_db`,
    FYP_PRODUCTION_BACKUP_URI: `mongodb+srv://fyp_backup_normal:synthetic@${host}/fyp_db`
  }), /dedicated backup pin identity/);
});

test("production Agent approval rejects an unpinned private key", () => {
  const device = generateKeyPairSync("ed25519");
  const other = generateKeyPairSync("ed25519");
  const pinned = device.publicKey.export({ type: "spki", format: "pem" });
  const intent = {
    action: "restore-production", archiveSha256: "a".repeat(64), planDigest: "b".repeat(64),
    operationId: "operation", epoch: 1, destination: "isolated/fyp_db"
  };
  assert.match(deviceAuthorization(intent, pinned, device.privateKey).device, /^[a-f0-9]{64}$/);
  assert.throws(() => deviceAuthorization(intent, pinned, other.privateKey), /approved device/);
});
