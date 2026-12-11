"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { generateKeyPairSync, privateDecrypt } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
// The Atlas role plan is intentionally untracked (unused Phase 6.3.6 pipeline); skip when it is absent.
if (!require("node:fs").existsSync(require("node:path").join(__dirname, "..", "production-recovery-atlas-roles.plan.json"))) {
  test("Phase 6.3.6 Atlas role plan tests", { skip: "production-recovery-atlas-roles.plan.json is not present (intentionally untracked; unused Phase 6.3.6 pipeline)" }, () => {});
  return;
}

test("Windows vault protects a synthetic credential and refuses to replace it", {
  skip: process.platform !== "win32",
  timeout: 20000
}, (t) => {
  const workspace = path.resolve(__dirname, "..");
  const base = fs.realpathSync(os.tmpdir());
  const scratch = fs.mkdtempSync(path.join(base, "fyp-user-vault-fixture-"));
  const root = path.join(scratch, "repo");
  fs.mkdirSync(root);
  t.after(() => {
    const resolved = fs.realpathSync(scratch);
    assert.equal(path.dirname(resolved), base);
    assert.ok(path.basename(resolved).startsWith("fyp-user-vault-fixture-"));
    fs.rmSync(resolved, { recursive: true, force: true });
  });

  function spawn(executable, args, input) {
    return spawnSync(executable, args, { cwd: root, input, encoding: "utf8", windowsHide: true });
  }
  function run(executable, args, input) {
    const result = spawn(executable, args, input);
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout.trim();
  }
  run("git", ["init", "--quiet"]);
  const localExcludes = path.join(root, "empty-global-excludes");
  fs.writeFileSync(localExcludes, "");
  run("git", ["config", "core.excludesFile", localExcludes]);
  const recovery = path.join(root, ".fyp-recovery");
  fs.mkdirSync(recovery);
  const identity = run("whoami.exe", []);
  run("icacls.exe", [recovery, "/inheritance:r", "/grant:r", identity + ":(OI)(CI)F", "*S-1-5-18:(OI)(CI)F"]);
  const scripts = path.join(root, "scripts");
  fs.mkdirSync(scripts);
  const helper = path.join(scripts, "atlas-recovery-user-vault.ps1");
  fs.copyFileSync(path.join(workspace, "scripts", "atlas-recovery-user-vault.ps1"), helper);
  fs.copyFileSync(path.join(workspace, "production-recovery-atlas-roles.plan.json"),
    path.join(root, "production-recovery-atlas-roles.plan.json"));

  const powershellArgs = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", helper];
  const fixture = "ab".repeat(32);
  function input(operation, extra = {}) {
    return JSON.stringify({
      projectId: "69e0cf68e7e3fa7b55322bab", cluster: "fyp-cluster", username: "fyp_runtime", operation, ...extra
    });
  }
  function check(operation, expected, extra) {
    const output = run("powershell.exe", powershellArgs, input(operation, extra));
    assert.deepEqual(JSON.parse(output), { status: expected });
  }

  assert.equal(spawn("powershell.exe", powershellArgs, input("status")).status, 1);
  fs.writeFileSync(path.join(root, ".gitignore"), "/.fyp-recovery/\n");
  check("status", "missing");
  const journalCheck = JSON.stringify({
    operation: "verify-journal", projectId: "69e0cf68e7e3fa7b55322bab", cluster: "fyp-cluster"
  });
  assert.deepEqual(JSON.parse(run("powershell.exe", powershellArgs, journalCheck)), { status: "verified" });
  assert.equal(fs.existsSync(path.join(recovery, "stage-c-commit-journal.jsonl")), false);
  const runId = "11111111-1111-4111-8111-111111111111";
  const legacyRoot = path.join(path.dirname(root), path.basename(root) + ".fyp-recovery");
  const toolsRequest = JSON.stringify({
    operation: "prepare-tools-storage", projectId: "69e0cf68e7e3fa7b55322bab", cluster: "fyp-cluster", runId
  });
  assert.deepEqual(JSON.parse(run("powershell.exe", powershellArgs, toolsRequest)), { status: "verified" });
  assert.deepEqual(fs.readdirSync(path.join(recovery, "tools-compatibility", runId)), []);
  assert.equal(fs.existsSync(legacyRoot), false);
  assert.equal(spawn("powershell.exe", powershellArgs, toolsRequest).status, 1);
  const secondRequest = toolsRequest.replace(runId, "22222222-2222-4222-8222-222222222222");
  assert.equal(spawn("powershell.exe", powershellArgs, secondRequest).status, 1);
  fs.mkdirSync(legacyRoot);
  run("icacls.exe", [legacyRoot, "/inheritance:r", "/grant:r", identity + ":(OI)(CI)F", "*S-1-5-18:(OI)(CI)F"]);
  const legacyEvidence = path.join(legacyRoot, "run.pending");
  fs.writeFileSync(legacyEvidence, "preserved fixture evidence");
  const legacyRefusal = spawn("powershell.exe", powershellArgs, secondRequest);
  assert.equal(legacyRefusal.status, 2);
  assert.deepEqual(JSON.parse(legacyRefusal.stdout), { status: "legacy_review_required" });
  assert.equal(fs.readFileSync(legacyEvidence, "utf8"), "preserved fixture evidence");
  assert.equal(fs.existsSync(path.join(recovery, "tools-compatibility", "22222222-2222-4222-8222-222222222222")), false);
  const vault = path.join(recovery, "atlas-users");
  assert.equal(fs.existsSync(vault), false);

  check("prepare", "pending", { password: fixture });
  const credential = path.join(vault, "fyp_runtime.dpapi");
  const stored = fs.readFileSync(credential);
  assert.equal(stored.includes(Buffer.from(fixture)), false);
  check("status", "pending");
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { n, e } = publicKey.export({ format: "jwk" });
  const recipient = {
    transportModulus: Buffer.from(n, "base64url").toString("base64"),
    transportExponent: Buffer.from(e, "base64url").toString("base64")
  };
  assert.equal(spawn("powershell.exe", powershellArgs, input("read-confirmed", recipient)).status, 1);
  const rejected = spawn("powershell.exe", powershellArgs, input("prepare", { password: "cd".repeat(32) }));
  assert.equal(rejected.status, 1);
  assert.equal((rejected.stdout + rejected.stderr).includes(fixture), false);
  assert.deepEqual(fs.readFileSync(credential), stored);

  check("confirm", "confirmed");
  check("status", "confirmed");
  const wrapped = run("powershell.exe", powershellArgs, input("read-confirmed", recipient));
  assert.equal(wrapped.includes(fixture), false);
  const { ciphertext } = JSON.parse(wrapped);
  const decrypted = privateDecrypt({ key: privateKey, oaepHash: "sha256" }, Buffer.from(ciphertext, "base64"));
  try {
    assert.ok(decrypted.equals(Buffer.from(fixture)));
  } finally {
    decrypted.fill(0);
  }
  assert.equal(spawn("powershell.exe", powershellArgs, input("read-confirmed", {
    ...recipient, transportExponent: "invalid"
  })).status, 1);
  assert.equal(spawn("powershell.exe", powershellArgs, input("prepare", { password: "cd".repeat(32) })).status, 1);
  assert.deepEqual(fs.readFileSync(credential), stored);
});
