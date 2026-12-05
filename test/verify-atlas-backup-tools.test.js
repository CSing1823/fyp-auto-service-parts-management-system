"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { gzipSync } = require("node:zlib");
const { BSON } = require("mongoose").mongo;
const { createInitialGate } = require("../scripts/maintenance-control");
const { CONFIRMATION, verifyBackupTools } = require("../scripts/verify-atlas-backup-tools");

const URI = "mongodb://127.0.0.1:27019/?directConnection=true";
const HOST = "fyp-cluster.xlmrcgz.mongodb.net";
const MEMBERS = ["one.fyp.mongodb.net:27017", "two.fyp.mongodb.net:27017"];
const PASSWORD = "a".repeat(64);
const SOURCE_INDEXES = [
  { v: 2, name: "_id_", key: { _id: 1 } },
  { v: 2, name: "fixture_idx", key: { name: 1, location: -1 }, unique: false }
];

function fixture(t, { dumpFailure, restoreFailure, restoreUncertain, mismatch, ttl, gateChange, activePermit, closedGate } = {}) {
  const directory = fs.mkdtempSync(path.join(__dirname, ".tools-compatibility-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const calls = [];
  const localDatabases = new Set();
  const buffers = [];
  const gate = { ...createInitialGate(), ...(closedGate && { mode: "MAINTENANCE" }) };
  const database = (restored = false) => ({
    runCursorCommand(command) {
      assert.deepEqual(command, { listCollections: 1 });
      return { toArray: async () => [{ name: "Customers", type: "collection", options: {} }] };
    },
    collection(name) {
      assert.equal(name, "Customers");
      return {
        listIndexes: () => ({ toArray: async () => [
          ...SOURCE_INDEXES, ...(ttl ? [{ v: 2, name: "ttl_fixture", key: { expiresAt: 1 }, expireAfterSeconds: 0 }] : [])
        ].reverse() }),
        countDocuments: async () => restored && mismatch ? 7 : 5
      };
    }
  });
  const options = {
    async lookup(name) {
      assert.equal(name, "_mongodb._tcp." + HOST);
      return MEMBERS.map((address) => ({ name: address.split(":")[0], port: 27017 }));
    },
    async readCredential({ username, cluster, projectId }) {
      assert.ok(["fyp_maintenance_admin", "fyp_backup_normal", "fyp_backup_pin"].includes(username));
      assert.equal(cluster, "fyp-cluster");
      assert.equal(projectId, "69e0cf68e7e3fa7b55322bab");
      const data = Buffer.from(PASSWORD);
      buffers.push(data);
      return data;
    },
    makeSourceClient(uri, { auth, authSource }, purpose) {
      assert.equal(uri, "mongodb+srv://" + HOST + "/fyp_db");
      assert.equal(authSource, "admin");
      assert.equal(auth.password, PASSWORD);
      return {
        async connect() {},
        async close() {},
        db(db, settings) {
          if (db === "admin") return {
            async command(command) {
              assert.deepEqual(command, { hello: 1 });
              return { hosts: MEMBERS, me: MEMBERS[0], setName: "fixture", isWritablePrimary: true };
            }
          };
          assert.deepEqual(settings, { readConcern: { level: "majority" }, readPreference: "primary" });
          if (db === "fyp_db") {
            assert.equal(purpose, "source");
            return database();
          }
          assert.equal(db, "fyp_recovery_control");
          assert.equal(purpose, "observer");
          return {
            collection(name) {
              return {
                async findOne() {
                  if (name === "maintenanceGate") return BSON.serialize(gate);
                  assert.equal(name, "maintenancePermits");
                  return activePermit ? { state: "STARTED" } : null;
                }
              };
            }
          };
        }
      };
    },
    makeLocalClient(uri) {
      assert.equal(uri, URI);
      return {
        async connect() {},
        async close() {},
        db(name) {
          assert.ok(localDatabases.has(name));
          return database(true);
        }
      };
    },
    async prepareStorage() {
      calls.push("storage");
      return directory;
    },
    async ensureValidationReady(uri) { assert.equal(uri, URI); },
    async verifyValidationAbsent(uri, name) {
      assert.equal(uri, URI);
      assert.match(name, /^fyp_validation_/);
      return !localDatabases.has(name);
    },
    async cleanupValidation(uri, name) {
      assert.equal(uri, URI);
      assert.ok(localDatabases.delete(name));
      calls.push("cleanup");
      return { confirmedAbsent: true };
    },
    async runTool(file, args) {
      assert.ok(!args.some((arg) => arg.includes(PASSWORD)));
      const name = path.win32.basename(file, ".exe");
      assert.equal(path.win32.dirname(file), "D:\\Tools\\MongoDB\\DatabaseTools");
      if (args[0] === "--version") return { stdout: name + " version: 100.20.1\n" };
      if (name === "mongodump") {
        assert.equal(args[0], "--config");
        const config = fs.readFileSync(args[1], "utf8");
        assert.match(config, /uri: "mongodb\+srv:\/\/fyp_backup_(?:normal|pin)@fyp-cluster\.xlmrcgz\.mongodb\.net\/fyp_db/);
        assert.ok(config.includes('password: "' + PASSWORD + '"'));
        assert.equal(args[2], "--db=fyp_db");
        assert.equal(args[4], "--gzip");
        assert.ok(args[3].startsWith("--archive=" + directory));
        calls.push("dump");
        fs.writeFileSync(args[3].slice("--archive=".length), gzipSync("synthetic fixture"));
        if (gateChange) gate.sequence++;
        if (dumpFailure) throw Object.assign(new Error(PASSWORD), { code: 1, stderr: "not authorized " + PASSWORD });
      } else {
        assert.equal(name, "mongorestore");
        assert.deepEqual(args.slice(0, 3), ["--uri", URI, "--gzip"]);
        assert.ok(args.includes("--stopOnError"));
        assert.ok(args.includes("--nsInclude=fyp_db.*"));
        assert.ok(args.includes("--nsFrom=fyp_db.*"));
        assert.ok(!args.includes("--drop"));
        const destination = args.find((arg) => arg.startsWith("--nsTo=")).slice("--nsTo=".length, -2);
        assert.match(destination, /^fyp_validation_/);
        assert.notEqual(destination, "fyp_restore_test");
        localDatabases.add(destination);
        calls.push("restore");
        if (restoreUncertain) throw Object.assign(new Error(PASSWORD), { killed: true, signal: "SIGTERM" });
        if (restoreFailure) throw Object.assign(new Error(PASSWORD), { code: 1 });
      }
      return {};
    }
  };
  return { options, directory, calls, localDatabases, buffers };
}

test("both pinned tools identities produce protected archives and prove exact local restore/cleanup", async (t) => {
  const f = fixture(t);
  const result = await verifyBackupTools(CONFIRMATION, f.options);
  assert.equal(result.status, "verified");
  assert.equal(result.atlasWrites, false);
  assert.equal(result.normalBackupAdmission, "not_exercised");
  assert.equal(result.identities.length, 2);
  assert.deepEqual(f.calls, ["storage", "dump", "restore", "cleanup", "dump", "restore", "cleanup"]);
  assert.equal(f.localDatabases.size, 0);
  assert.ok(f.buffers.every((buffer) => buffer.equals(Buffer.alloc(64))));
  assert.equal(fs.existsSync(path.join(f.directory, "run.pending")), false);
  for (const item of result.identities) {
    assert.equal(item.localCleanup, "confirmed_absent");
    assert.ok(fs.existsSync(path.join(f.directory, item.archive.name)));
    assert.deepEqual(item.catalog, [{ collection: "Customers", indexes: 2, documents: 5 }]);
  }
  const evidence = fs.readFileSync(path.join(f.directory, "compatibility.jsonl"), "utf8");
  assert.ok(!evidence.includes(PASSWORD));
  assert.ok(!JSON.stringify(result).includes(PASSWORD));
  assert.ok(!fs.readdirSync(f.directory).some((file) => file.endsWith(".yml")));
});

test("failed source tool preserves partial archive and pending evidence and does not retry", async (t) => {
  const f = fixture(t, { dumpFailure: true });
  const result = await verifyBackupTools(CONFIRMATION, f.options);
  assert.equal(result.status, "unverified");
  assert.equal(result.identities[0].failure.category, "authorization_denied");
  assert.deepEqual(f.calls, ["storage", "dump"]);
  assert.equal(fs.existsSync(path.join(f.directory, "run.pending")), true);
  assert.ok(fs.readdirSync(f.directory).some((file) => file.endsWith(".inprogress")));
  assert.ok(!fs.readdirSync(f.directory).some((file) => file.endsWith(".yml")));
  assert.ok(!JSON.stringify(result).includes(PASSWORD));
});

test("local restore failure and metadata mismatch clean only generated namespace and preserve archive evidence", async (t) => {
  for (const setup of [{ restoreFailure: true }, { mismatch: true, ttl: true }]) {
    const f = fixture(t, setup);
    const result = await verifyBackupTools(CONFIRMATION, f.options);
    assert.equal(result.status, "unverified");
    assert.equal(result.identities[0].localCleanup, "confirmed_absent");
    assert.equal(f.localDatabases.size, 0);
    assert.deepEqual(f.calls, ["storage", "dump", "restore", "cleanup"]);
    assert.ok(fs.existsSync(path.join(f.directory, result.identities[0].archive.name)));
    assert.ok(fs.existsSync(path.join(f.directory, "run.pending")));
    if (setup.mismatch) assert.deepEqual(result.identities[0].catalogDifferences, [{
      collection: "Customers", expectedDocuments: 5, observedDocuments: 7, indexesMatch: true, hasTtlIndex: true
    }]);
  }
});

test("uncertain restore process preserves the exact generated namespace for manual review", async (t) => {
  const f = fixture(t, { restoreUncertain: true });
  const result = await verifyBackupTools(CONFIRMATION, f.options);
  assert.equal(result.status, "unverified");
  const [identity] = result.identities;
  assert.equal(identity.localCleanup, "preserved_for_review");
  assert.equal(identity.failure.category, "tool_execution_uncertain");
  assert.deepEqual([...f.localDatabases], [identity.validationDatabase]);
  assert.deepEqual(f.calls, ["storage", "dump", "restore"]);
  assert.ok(fs.existsSync(path.join(f.directory, "run.pending")));
});

test("a closed gate or active permit prevents any dump; gate drift prevents local validation and further attempts", async (t) => {
  for (const setup of [{ closedGate: true }, { activePermit: true }]) {
    const f = fixture(t, setup);
    const result = await verifyBackupTools(CONFIRMATION, f.options);
    assert.equal(result.status, "unverified");
    assert.deepEqual(f.calls, []);
    assert.deepEqual(fs.readdirSync(f.directory), []);
  }
  const f = fixture(t, { gateChange: true });
  const result = await verifyBackupTools(CONFIRMATION, f.options);
  assert.equal(result.identities[0].failure.code, "GATE_CHANGED");
  assert.deepEqual(f.calls, ["storage", "dump"]);
  await assert.rejects(verifyBackupTools("wrong", { runTool: () => assert.fail("no tool launch") }), /confirmation_required/);
});

test("legacy sibling is refused as a destination before its contents can be used", async (t) => {
  const f = fixture(t);
  const workspace = path.resolve(__dirname, "..");
  const legacy = path.join(path.dirname(workspace), path.basename(workspace) + ".fyp-recovery");
  const result = await verifyBackupTools(CONFIRMATION, {
    ...f.options, prepareStorage: async () => path.join(legacy, "tools-compatibility", "legacy-run")
  });
  assert.equal(result.status, "unverified");
  assert.equal(result.failure.code, "LEGACY_TOOLS_STORAGE_DESTINATION");
  assert.deepEqual(f.calls, []);
});

test("PowerShell legacy storage review permits only absent or completed exact evidence and does not mutate it", {
  skip: process.platform !== "win32"
}, async (t) => {
  const f = fixture(t);
  const repo = path.join(f.directory, "repo");
  const legacy = path.join(path.dirname(repo), path.basename(repo) + ".fyp-recovery");
  const runId = "10000000-2000-4000-8000-000000000001";
  const run = path.join(legacy, "tools-compatibility", runId);
  const command = `
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$tokens = $null; $errors = $null
$source = [System.Management.Automation.Language.Parser]::ParseFile($env:FYP_TEST_VAULT_HELPER, [ref]$tokens, [ref]$errors)
if ($errors) { throw 'Unable to parse the helper.' }
$names = @('Get-OptionalPathItem', 'Assert-InheritedToolsDirectory', 'Assert-CompletedToolsRuns', 'Assert-LegacyToolsStorageResolved')
$definitions = $source.FindAll({ param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -in $names
}, $false)
if ($definitions.Count -ne $names.Count) { throw 'Unexpected helper function count.' }
foreach ($definition in $definitions) { . ([scriptblock]::Create($definition.Extent.Text)) }
# Filesystem behavior under test uses a disposable fixture. No ACLs are changed.
function Get-PrivateItem([string] $Path, [bool] $Directory, [string] $Sid) {
    $entry = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ($entry.PSIsContainer -ne $Directory -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected fixture item type.'
    }
    return $entry
}
function Get-Acl([string] $LiteralPath) {
    $acl = [pscustomobject]@{ AreAccessRulesProtected = ($env:FYP_TEST_VAULT_ACL_MODE -eq 'protected') }
    $acl | Add-Member -MemberType ScriptMethod -Name GetAccessRules -Value {
        param($explicit, $inherited, $sidType)
        if (-not $explicit -and $inherited -and $env:FYP_TEST_VAULT_ACL_MODE -ne 'explicit-only') {
            [pscustomobject]@{
                IdentityReference = [pscustomobject]@{ Value = 'fixture' }
                AccessControlType = [Security.AccessControl.AccessControlType]::Allow
                PropagationFlags = [Security.AccessControl.PropagationFlags]::None
                FileSystemRights = [Security.AccessControl.FileSystemRights]::FullControl
            }
        }
    }
    return $acl
}
try {
    if ($env:FYP_TEST_VAULT_ACL_MODE -eq 'legacy') { Assert-LegacyToolsStorageResolved $env:FYP_TEST_VAULT_REPO 'fixture' }
    else { Assert-InheritedToolsDirectory $env:FYP_TEST_VAULT_REPO 'fixture' }
    [Console]::WriteLine('verified')
}
catch { [Console]::WriteLine('review_required') }
`;
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const scan = (mode = "legacy") => {
    const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")], {
      encoding: "utf8", windowsHide: true, timeout: 10000,
      env: { ...process.env, FYP_TEST_VAULT_REPO: repo, FYP_TEST_VAULT_ACL_MODE: mode,
        FYP_TEST_VAULT_HELPER: path.resolve(__dirname, "..", "scripts", "atlas-recovery-user-vault.ps1") }
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.equal(scan(), "verified");
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, "compatibility.jsonl"), JSON.stringify({ event: "run_completed", runId }) + "\n");
  for (const username of ["fyp_backup_normal", "fyp_backup_pin"]) {
    fs.writeFileSync(path.join(run, username + "-fyp_db.archive.gz"), "fixture archive");
  }
  assert.equal(scan(), "verified");
  const pending = path.join(run, "run.pending");
  fs.writeFileSync(pending, "fixture evidence");
  assert.equal(scan(), "review_required");
  assert.equal(fs.readFileSync(pending, "utf8"), "fixture evidence");
  fs.unlinkSync(pending);
  const lock = path.join(run, "unexpected.lock");
  fs.writeFileSync(lock, "fixture lock");
  assert.equal(scan(), "review_required");
  assert.equal(fs.readFileSync(lock, "utf8"), "fixture lock");
  fs.mkdirSync(repo);
  assert.equal(scan("inherited"), "verified");
  assert.equal(scan("protected"), "review_required");
  assert.equal(scan("explicit-only"), "review_required");
});
