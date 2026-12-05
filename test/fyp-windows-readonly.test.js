"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

function inspect(command, fixture = "") {
  const result = spawnSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-Command",
    ". $env:FYP_INSPECTOR_SCRIPT; " + command
  ], {
    env: { ...process.env, FYP_INSPECTOR_SCRIPT: path.join(__dirname, "..", "scripts", "inspect-fyp-windows-readonly.ps1"),
      FYP_INSPECTOR_FIXTURE: fixture },
    encoding: "utf8", windowsHide: true, timeout: 20000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /synthetic-secret|mongodb:\/\//);
  return JSON.parse(result.stdout);
}

test("Windows task and process reports classify without exposing raw arguments or pretending scope is verified", {
  skip: process.platform !== "win32"
}, () => {
  const result = inspect(String.raw`
    $ErrorActionPreference = 'Stop'
    $script:sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    function Get-ScheduledTask {
      [pscustomobject]@{
        TaskName='FYP MongoDB Daily Backup'; State='Queued'
        Principal=[pscustomobject]@{ UserId=$script:sid; LogonType='Interactive' }
        Actions=@([pscustomobject]@{ Arguments='scripts/backup-database.js --scoped --password synthetic-secret'; Execute='node.exe'; WorkingDirectory='D:\FYP' })
        Triggers=@([pscustomobject]@{ CimClass=[pscustomobject]@{ CimClassName='MSFT_TaskDailyTrigger' }; Enabled=$true; StartBoundary='2026-12-05T02:00:00'; Repetition=$null })
        Settings=[pscustomobject]@{ RestartCount=3; RestartInterval='PT15M'; StartWhenAvailable=$true; MultipleInstances='IgnoreNew' }
      }
    }
    function Get-ScheduledTaskInfo { [CmdletBinding()]param([Parameter(ValueFromPipeline=$true)]$InputObject) process { throw 'fixture only' } }
    function Get-CimInstance { [CmdletBinding()]param($ClassName,$Filter) process {
      [pscustomobject]@{ Name='node.exe'; ProcessId=421; ParentProcessId=420; CommandLine='node D:\FYP\server.js mongodb://synthetic-secret@localhost' }
    } }
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes("& 'D:\FYP\scripts\start-local-backup-agent.cmd' synthetic-secret"))
    $wrapper = Get-FypTaskAction ([pscustomobject]@{Arguments="-EncodedCommand $encoded";Execute='powershell.exe';WorkingDirectory='D:\FYP'}) 'D:\FYP'
    @{
      tasks=(Read-FypTasks 'D:\FYP' $script:sid)
      processInventory=(Read-FypProcesses 'D:\FYP' @([pscustomobject]@{pid=421;port=3000}))
      wrapper=$wrapper
    } | ConvertTo-Json -Depth 12 -Compress
  `);
  const [backup, agent] = result.tasks.expected;
  assert.equal(backup.exists, true);
  const [registration] = backup.registrations;
  assert.equal(registration.state, "Queued");
  assert.equal(registration.principalMatchesInspector, true);
  assert.equal(registration.actions[0].entryPoint, "backup-database");
  assert.equal(registration.actions[0].explicitScopedArgument, true);
  assert.equal(registration.actions[0].credentialLikeArgument, true);
  assert.equal(agent.exists, false);
  assert.equal(result.wrapper.entryPoint, "start-local-backup-agent");
  assert.equal(result.processInventory.matches[0].entryPoint, "server");
  assert.deepEqual(result.processInventory.matches[0].listenerPorts, [3000]);
  assert.equal(result.processInventory.effectiveEnvironmentVerified, false);
});

test("Windows evidence reports unresolved work without printing journal data or changing files", {
  skip: process.platform !== "win32"
}, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-windows-inspection-fixture-"));
  t.after(() => {
    const resolved = fs.realpathSync(root);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(resolved), /^fyp-windows-inspection-fixture-/);
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const backupDir = path.join(root, "backups");
  fs.mkdirSync(backupDir);
  const runId = "11111111-1111-4111-8111-111111111111";
  const journal = path.join(backupDir, "backup-execution.jsonl");
  const content = JSON.stringify({ runId, outcome: "running", diagnostic: "synthetic-secret" }) + "\n";
  fs.writeFileSync(journal, content);
  fs.writeFileSync(path.join(backupDir, "backup-execution.lock"), "fixture");
  fs.writeFileSync(path.join(backupDir, "restore-history.jsonl"), "{incomplete");
  fs.writeFileSync(path.join(root, ".env"), "MONGODB_URI=mongodb://legacy:synthetic-secret@fixture.invalid/fyp_db\n");
  const result = inspect(String.raw`
    @{ evidence=(Read-FypBackupEvidence $env:FYP_INSPECTOR_FIXTURE)
       fallback=(Read-FypLocalFallback $env:FYP_INSPECTOR_FIXTURE) } | ConvertTo-Json -Depth 12 -Compress
  `, root);
  assert.equal(result.evidence.operationLockPresent, true);
  assert.deepEqual(result.evidence.backupJournal, { state: "observed", unresolved: 1 });
  assert.equal(result.evidence.restoreJournal.state, "unverified");
  assert.equal(result.fallback.fallbackIdentity, "legacy_or_other");
  assert.equal(fs.readFileSync(journal, "utf8"), content);
});
