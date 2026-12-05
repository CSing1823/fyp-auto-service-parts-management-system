"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.join(__dirname, "..");
const syntheticPassword = "ab".repeat(32);
const uri = `mongodb+srv://fyp_runtime:${syntheticPassword}@fyp-cluster.xlmrcgz.mongodb.net/fyp_db?authSource=admin`;
const disableNetwork = "data:text/javascript;base64," + Buffer.from(`
  import { createRequire } from "node:module";
  const require = createRequire(process.cwd() + "/server.js");
  require("mongoose").connect = () => { throw new Error("Unexpected fixture database connection"); };
  require("node:net").Server.prototype.listen = () => { throw new Error("Unexpected fixture server listener"); };
`).toString("base64");

test("scoped server refuses missing credentials, wrong identity, disabled maintenance and migrations before connecting", () => {
  for (const [environment, args, expected] of [
    [{ FYP_LOCAL_SCOPED_CREDENTIALS: "true" }, [], /scoped/i],
    [{ FYP_LOCAL_SCOPED_CREDENTIALS: "true", MONGODB_URI: uri.replace("fyp_runtime", "fyp_backup_normal") }, [], /scoped/i],
    [{ MONGODB_URI: uri, FYP_MAINTENANCE_ENABLED: "false" }, [], /requires inherited maintenance/],
    [{ MONGODB_URI: uri, FYP_MAINTENANCE_ENABLED: "true" }, ["--run-migrations", "--confirm"], /cannot run migrations/]
  ]) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(FYP_LOCAL_SCOPED_CREDENTIALS|FYP_MAINTENANCE_ENABLED|MONGODB_URI)$/i.test(key)));
    const result = spawnSync(process.execPath, ["--import", disableNetwork, "server.js", ...args], {
      cwd: root, env: { ...env, ...environment }, encoding: "utf8", timeout: 5000, windowsHide: true
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stderr + result.stdout, /MongoDB connection attempt started/);
    assert.ok(!(result.stderr + result.stdout).includes(syntheticPassword));
  }
});
