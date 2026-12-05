# Production Recovery provisioning

The approved destination is `fyp-cluster.xlmrcgz.mongodb.net/fyp_db`. The provisioner uses the existing local MongoDB connection settings and writes only to the ten required collections in `fyp_recovery_control`. Atlas role and user changes require separate approval.

## Run the control-database provisioner

From the Windows operator PowerShell, use the reviewed Node.js 22 executable. Ensure any inherited `MONGODB_URI` is intentionally set for this operation. When it is absent, the command reads the workspace's ignored `.env`.

```powershell
Set-Location -LiteralPath 'D:\FYP'
$recoveryNode = 'D:\Tools\NodeJS\node-v22.23.5-win-x64\node.exe'
& $recoveryNode .\scripts\provision-recovery-control.js --confirm-destination fyp-cluster.xlmrcgz.mongodb.net/fyp_db --check-only
```

For a failed preflight, keep the command in `--check-only` mode and capture its stage, category, code, and explanation. The diagnostic identifies whether the URI came from the process or the ignored file and whether it uses the standard replica-set or SRV format. It omits credentials and the complete URI. Windows SRV resolution and a successful TCP probe establish network prerequisites. The Node driver still has to complete TLS, authenticate, validate the primary and replica-set membership, and inspect the control catalog.

To isolate the collection inventory from gate and index inspection, use `--catalog-only` in place of `--check-only`. This runs only the verified connection and the minimal `{ listCollections: 1 }` command on `fyp_recovery_control`. A successful catalog-only result is followed by the full `--check-only` command before any provisioning. Share the sanitized failure line if either check fails.

Review the destination, existing gate state, and missing objects. If the check succeeds and its inventory agrees with the approved scope, run:

```powershell
& $recoveryNode .\scripts\provision-recovery-control.js --confirm-destination fyp-cluster.xlmrcgz.mongodb.net/fyp_db
if ($LASTEXITCODE -eq 0) {
  & $recoveryNode .\scripts\provision-recovery-control.js --confirm-destination fyp-cluster.xlmrcgz.mongodb.net/fyp_db --check-only
}
```

The final check must show no missing required collections or indexes, and the seeded gate must read `OPEN`. Stop on a destination, gate, or index conflict. Keep any existing objects and investigate the reported discrepancy before retrying.

## Local storage and configuration

- Use `production-recovery.env.example` as a reference for separate process environments. The recovery CLIs read their environment directly. Keep the three feature flags disabled until activation is approved.
- Use `production-recovery-signers.example.json` as the shape for the actual public signer allowlist. Replace all placeholders with distinct Ed25519 public PEM values before use. The maintenance operator, independent verifier, and release signer keep their private keys separately. The Agent key pair is a separate identity.
- Store approved Agent key files in `D:\FYP\.fyp-recovery\keys` only after checking both directory owners and ACLs from the intended Windows account. The directory is ignored by Git. Protect the public key against substitution and keep signer private keys with their respective holders. Keep the monitor signing key and recovery OTP HMAC secret in protected process environments.

From the operator account, inspect the new directory and its key subdirectory before storing any keys:

```powershell
Get-Acl -LiteralPath 'D:\FYP\.fyp-recovery','D:\FYP\.fyp-recovery\keys' |
  Select-Object Path, Owner, AreAccessRulesProtected, AccessToString
```

If either owner is the sandbox identity, have the Windows administrator transfer ownership of those two directories to the intended operator and repeat the check. Verify that access is limited to the operator and SYSTEM at both levels.

For an existing tree with additional subdirectories, run this read-only Windows PowerShell check. It refuses to walk directory links or junctions and displays the ACL entries without reading any file contents.

```powershell
$recoveryRoot = 'D:\FYP\.fyp-recovery'
$operatorSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$pending = [System.Collections.Generic.Queue[string]]::new()
$pending.Enqueue($recoveryRoot)
while ($pending.Count -gt 0) {
    $item = Get-Item -LiteralPath ($pending.Dequeue()) -Force -ErrorAction Stop
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Unexpected directory or reparse point: $($item.FullName)"
    }
    $acl = Get-Acl -LiteralPath $item.FullName -ErrorAction Stop
    $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    [pscustomobject]@{
        Path = $item.FullName
        OperatorOwnsDirectory = ($ownerSid -eq $operatorSid)
        InheritanceDisabled = $acl.AreAccessRulesProtected
        Owner = $acl.Owner
        Access = $acl.AccessToString
    }
    foreach ($child in Get-ChildItem -LiteralPath $item.FullName -Directory -Force -ErrorAction Stop) {
        $pending.Enqueue($child.FullName)
    }
}
```

Expect operator ownership, an inheritance boundary at the root, and only approved operator and SYSTEM grants. A child may inherit from the protected root. For a named-account effective-access check, open **Properties → Security → Advanced → Effective Access**, select the operator, and review the result on the root and each secret-holding directory. The PowerShell entries show the DACL and owner. Effective Access accounts for group membership and deny entries.

## Atlas Console role and user plan

1. Open the confirmed project and cluster. Review **Security → Database & Network Access → Custom Roles**. Enter each approved role in `production-recovery-atlas-roles.plan.json` using the listed action, database, and collection. A wildcard under a database means a database-level resource for catalog actions and all applicable collections for source reads. Use no cluster-wide resource. The JSON is a review manifest and contains no credentials.
2. In **Database Users**, use the eight username-to-role assignments in the manifest. The runtime user combines `fyp_runtime_app` and `fyp_runtime_recovery`. The normal backup user combines `fyp_backup_source` and `fyp_backup_admission`; the pin backup user gets `fyp_backup_source` only. No role inherits a built-in role. Keep the existing Atlas administrator unchanged. The strict runtime user has no schema DDL grants. Maintenance-disabled backend startup still runs index setup, so review the cutover and application index readiness separately.
3. Restrict each role through its assigned user's cluster scope to `fyp-cluster`. The recovery CLI accepts username/password SRV credentials with the explicit `/fyp_db` path. Keep those credentials out of command arguments and this workspace's tracked files. Provision no grants for `tutorial9_db`.
4. Review the current `0.0.0.0/0` access-list entry before activation. Determine approved egress for existing production writers and the operator workstation, then obtain separate approval for any access-list change.
5. After role propagation, verify the exact catalog and control permissions, cross-database transaction behavior, SMTP delivery to the approved inbox, writer fencing and the SMS pause under their respective approvals. Vercel configuration and deploy, the State A backup, and feature activation remain separate checkpoints.

## Offline payload review and Atlas role preflight

Generate credential-free requests locally:

```powershell
Set-Location -LiteralPath 'D:\FYP'
$recoveryNode = 'D:\Tools\NodeJS\node-v22.23.5-win-x64\node.exe'
& $recoveryNode .\scripts\generate-atlas-recovery-roles.js --dry-run
```

Expect nine role bodies, eight proposed user assignments, and 165 grants. The output contains no passwords and does not contact Atlas. Review it before any submission. Keep database-user creation separate from role submission.

Run the first live preflight from standalone Windows PowerShell on the service account's allowed operator network:

```powershell
Set-Location -LiteralPath 'D:\FYP'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\invoke-atlas-recovery-roles.ps1 -Mode Preflight
```

Enter the 24-character Atlas Project ID for **Project 0**, then privately enter the Client ID and Client Secret at the masked prompts. The Windows PowerShell policy option applies only to this invocation. The wrapper passes credentials in memory through the Node process's standard input. The provisioner exchanges them with the Atlas OAuth token endpoint, keeps the Bearer token in memory, and uses GET requests for project-scoped cluster and role inventory. The token exchange itself uses POST and does not create a role or other Atlas resource. MongoDB documents a one-hour access-token lifetime; the service account's eight-hour secret expiration is separate. Share only the resulting sanitized summary and wait for explicit apply approval. [Atlas OAuth](https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/authentication)

## Atlas role application after explicit approval

The Atlas Administration API creates one role per POST. For an approved batch, use the same standalone wrapper with `-Mode Apply`. Enter the same Project ID and type `CREATE ATLAS ROLES <projectId>/fyp-cluster` with the actual Project ID before entering credentials. The apply mode repeats the preflight before submitting anything:

1. Read the exact Atlas project ID from the confirmed Console. Use the pinned API version for `GET /api/atlas/v2/groups/{groupId}/clusters/fyp-cluster`. Verify the response project and cluster name and the hostname of `connectionStrings.standardSrv` against the dry run. Stop if the cluster identity or SRV hostname cannot be verified.
2. Read all current roles with `GET /api/atlas/v2/groups/{groupId}/customDBRoles/roles`. Canonicalize each role into the exact role name, inherited roles, and sorted set of action/database/collection/cluster tuples. Compare all nine names before creating anything. Classify each as absent, identical, or conflicting. Skip identical roles. Abort the batch on any conflict.
3. After explicit apply approval, submit one `POST /api/atlas/v2/groups/{groupId}/customDBRoles/roles` per absent role, using only its generated role body. Submit sequentially. On a collision, timeout, or uncertain response, fetch the named role before retrying. Accept it only if it is identical. Do not automatically update or delete existing roles, including after a partial run.
4. Read back all nine roles and compare the same canonical tuples and inheritance. Report created, already present, and any missing or conflicting role names. Rerunning starts from inventory again and submits only absent roles. Allow M0 role propagation before separate user and permission verification.

See the Atlas API references for [cluster lookup](https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/2025-03-12/operation/operation-getgroupcluster), [role inventory](https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/operation/operation-listgroupcustomdbroleroles), and [single-role creation](https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/2025-03-12/operation/operation-creategroupcustomdbrolerole).

## Scoped Atlas database users

After the nine custom roles are verified, run user preflight from the Windows operator account on the service account's allowed network.

```powershell
Set-Location -LiteralPath 'D:\FYP'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\invoke-atlas-recovery-users.ps1 -Mode Preflight
```

Enter Project ID `69e0cf68e7e3fa7b55322bab` and privately enter the service account Client ID and Client Secret at the masked prompts. Review the sanitized result for the exact cluster and hostname, all nine custom roles and 165 grants, and the eight proposed users. Compare the Atlas status with the local credential status. No password is generated in preflight. Share only the sanitized summary and wait for apply approval.

For a later approved apply, use the same wrapper with `-Mode Apply` and type `CREATE ATLAS USERS 69e0cf68e7e3fa7b55322bab/fyp-cluster`. The apply first repeats destination, role, user and local credential checks. It creates only absent manifest users. Each user authenticates with SCRAM under `admin`, has only its exact manifest roles, and is scoped to `fyp-cluster`. The existing administrator is outside the operation.

### Credential persistence and reconciliation

- Run as the Windows account that owns `D:\FYP\.fyp-recovery`. The vault checks the protected root and relevant child/file ACLs, rejects links and unexpected access rules, and requires the path to remain ignored and untracked by Git. Apply creates `atlas-users` only when preparing a missing credential.
- For each accepted missing user, a separate password generated from 32 random bytes is protected with Windows DPAPI CurrentUser. The credential file is created exclusively and flushed before the API create. A digest-bound confirmation marker records a clear successful API acknowledgement and matching readback. Existing credential files are left in place.
- A pending credential is evidence of an incomplete attempt. If Atlas has no matching user, stop and review the absence under a separate approval before deciding what to do with the pending credential. If Atlas shows a matching user but the saved credential is pending, metadata alone cannot establish that Atlas accepted that password. Preserve the ciphertext and arrange a separately approved private SCRAM check without displaying or exporting the password. Do not rerun apply to rotate or replace it.
- A matching user without a local credential is skipped. Obtain access from that user's existing custodian through a separately approved process. The vault workflow does not export credentials or configure application connection strings.
- Windows DPAPI CurrentUser protection is tied to the operator's Windows user and profile. Retain the same profile and approve a separate backup or migration procedure before relying on these credentials on another machine.

## Stage A — read-only database authentication and capability verification

After approval, run this from the Windows operator account whose profile holds the eight confirmed DPAPI credentials. Use the approved Atlas database network path:

```powershell
Set-Location -LiteralPath 'D:\FYP'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\invoke-atlas-recovery-permissions.ps1 -ReadOnly
```

No Atlas OAuth secret or database password prompt is needed. The vault validates each confirmation marker and ACL, unwraps the DPAPI record, and sends only ciphertext over the verifier's private pipe. The verifier creates a short-lived RSA key for that handoff. Each password is used in memory for the authenticated MongoDB connection. Results contain capability names and outcomes, without returned document contents or connection strings. Successful catalog checks confirm the command was usable; they do not establish transaction or dump permissions. Share the sanitized report and stop on any unexpected allowance, refusal, or inconclusive result.

## Stage B — abort-only permission and transaction verification

Obtain separate approval for every write-shaped test, including tests that will abort. Confirm the exact Atlas endpoint, the expected eight scoped users, gate `OPEN`, and a quiet test window. Keep the maintenance and restore feature flags disabled for the capability probes. Do not call normal business routes, run the restore engine, or send SMS. Use one session per identity and the repository transaction settings: primary, snapshot read concern, and majority commit write concern. Use unique synthetic probe IDs. Put a deliberate abort in the probe's cleanup path and omit any commit call from the abort-only runner. Check the touched IDs and gate revision independently before and after.

After explicit approval for live Stage B, run this from the Windows operator account that owns the confirmed DPAPI records:

```powershell
Set-Location -LiteralPath 'D:\FYP'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\invoke-atlas-recovery-transactions.ps1 -AbortOnly
```

At the prompt, type `VERIFY ABORT ONLY 69e0cf68e7e3fa7b55322bab/fyp-cluster` exactly. Confirm a quiet window before submitting the phrase. A complete run reports `status: "verified"` and `verifiedProbes: 18` across the eight users. The runner stops on an unexpected write allowance, missing abort evidence, failed integrity readback, or external changes to the observed gate state. Preserve the sanitized report and probe identifiers if it stops. Do not repeat an uncertain probe before the outcome is reconciled.

| Identity | Exact collections and intended abort-only probe | Required outcome |
|---|---|---|
| Runtime | Insert a valid synthetic record into `fyp_db.Customers` and update `fyp_recovery_control.maintenanceGate` in the same transaction. Use the known gate ID and compare its pre-probe state. | Both actions are permitted in the session. Abort leaves no Customer and the original gate fields and revision intact. |
| Restore executor | In separate probe transactions, exercise insert and removal of the same synthetic record in `fyp_db.Customers`, with `maintenanceGate` and a synthetic `productionRestoreJobs` checkpoint in `fyp_recovery_control`. Test denied proof insert in `productionRestoreVerifications` and denied updates to `fyp_db.staffUsers` and `fyp_db.privilegedStaffAccounts` using filters that cannot match an existing account. | Allowlisted writes succeed in-session and leave no persisted changes. Each protected write is rejected for authorization, rather than a schema, command, or connection error. |
| Maintenance operator | Update `maintenanceGate` and insert one synthetic `maintenanceAudit` row in `fyp_recovery_control`. | Both actions are permitted and abort leaves no audit row or changed gate fields. This tests database grants; signed drain, entry and release remain separate. |
| Preview publisher | Update `maintenanceGate` and upsert a synthetic `productionRestorePreviews` row in the same control transaction. | Both actions are permitted and abort leaves no preview or changed gate fields. |
| Independent verifier | Insert a synthetic `fyp_recovery_control.productionRestoreVerifications` row; separately attempt an insert and a no-upsert delete in `fyp_db.Customers`. | Proof insert is permitted in-session and abort removes it. Both business writes are denied. |
| Monitor | Attempt a synthetic `fyp_recovery_control.productionRestorePreviews` insert and a no-upsert update on `maintenanceGate` with a guaranteed nonmatching filter. | Both are denied. Existing read-only monitor access still succeeds. |
| Normal backup | In `fyp_recovery_control`, exercise gate update and synthetic `maintenancePermits` insert/update. In a separate transaction, attempt a no-upsert update of `fyp_db.Customers` with a nonmatching filter. | Admission actions are permitted and aborted. Business write is denied. |
| Pre-restore pin reader | Attempt a no-upsert gate update and synthetic permit insert in `fyp_recovery_control`, and a nonmatching no-upsert update in `fyp_db.Customers`. | All three are denied. Authorized source reads remain available. |

Run each expected-denial action in its own abort-only session so one rejection cannot obscure another. If a forbidden operation is unexpectedly allowed, abort immediately and stop. A nonmatching filter alone is not evidence of denial. On any lost connection or uncertain abort, verify the gate and exact probe IDs before another test. If any probe data survives, preserve the evidence and obtain separately authorized cleanup of only those synthetic IDs.

**Committed verification is separate.** The abort probes establish that the commands can execute in a transaction and that abort leaves the affected collections unchanged. They do not establish majority commit or recovery after uncertain commit. If committed verification is required, approve disposable fixture data or explicitly authorize the exact synthetic records, gate changes, and cleanup before running a separate commit test. Record the pre-state, verify the writes are atomically visible from a separate session, and verify cleanup. Keep the live business state and gate untouched during Stage A.

**Actual Database Tools compatibility is separate.** With explicit backup approval, run the real `mongodump` for each backup identity against only `fyp_db`, using a short-lived ACL-protected tool config and a new archive path on encrypted storage. The tool arguments should scope the dump to `--db=fyp_db --archive=<approved-new-path> --gzip`. Keep credentials out of the arguments. Confirm catalog and index metadata are readable, verify the resulting archive via the approved V2 validation path, and follow the backup runbook for removal of temporary credential files. Preserve produced archives unless their disposition is separately approved. The normal backup's gated wrapper must eventually demonstrate permit acquisition and settlement under an approved gated run; the pin reader has source privileges only. Stage A and aborted probes do not prove successful dump execution.

## Stage C — committed majority verification

Stage C requires separate live approval and a quiet window. Quiesce production writers, scheduled jobs, and SMS dispatch before running it. The gate must be valid and `OPEN`, with zero active permits. The same DPAPI operator account and exact approved replica-set checks apply. Do not enable any flags to run this verifier.

After approval, run:

```powershell
Set-Location -LiteralPath 'D:\FYP'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\invoke-atlas-recovery-commit.ps1 -Mode CommitCleanup
```

Type `VERIFY COMMIT AND CLEANUP 69e0cf68e7e3fa7b55322bab/fyp-cluster` exactly when prompted.

### Exact write and cleanup scope

The runtime and restore executor each demonstrate one committed cross-database write on `fyp_db.Customers` and `fyp_recovery_control.maintenanceGate`. Each actor inserts one uniquely identified, explicitly marked synthetic Customer and increments the gate's `sequence` by one in a snapshot transaction committed with majority write concern. A separate credential reads both results with majority read concern. After verification, the same actor removes only its exact synthetic record, matched by ID and marker, in a second snapshot transaction with majority commit, and increments `sequence` by one again. Independent majority readback must confirm absence and the second increment before moving on.

For baseline sequence `S`, the expected sequence is `S+1` after runtime insert, `S+2` after runtime cleanup, `S+3` after executor insert, and `S+4` after executor cleanup. The four increments are intentional and persist. Gate mode, epoch, permit epoch, permit count, operation, and other gate fields must stay at their baseline values. There is no active operation write revision while the gate is open. Staff accounts, security records, other business documents, and all other collections are outside the write scope. Never reset or decrement a gate counter.

### Interruption or uncertain response

Durable local evidence lives in `D:\FYP\.fyp-recovery\stage-c-commit-journal.jsonl` and an unresolved run retains `stage-c-commit.lock`. Keep both. To read the preserved evidence without Atlas access, run:

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\invoke-atlas-recovery-commit.ps1 -Mode Inspect
```

1. Keep writers paused. Inspect the last durable phase, exact synthetic ID and marker, and before/expected gate state. Do not restart the committed workflow after a missing or ambiguous acknowledgement.
2. Under a separately authorized, independent majority readback, compare the exact record's presence and fingerprint with the journal and compare the actual gate with the expected state. A committed insertion has the matching record and expected increment. A committed cleanup has an absent record and its expected increment. If absence and the before-state are observed after an uncertain request, preserve the evidence and establish that the prior session can no longer complete before concluding the write did not persist.
3. If a matching synthetic record remains and the exact gate state can be established, obtain separate cleanup approval. Use the original actor and an exact ID-and-marker delete, require the expected gate state in the same majority transaction, and increment sequence once. Independently verify the deletion and resulting gate. If evidence is partial, conflicting, unavailable, or shows unexpected drift, leave data and journal in place for incident investigation.
4. This runner has no automatic unresolved-run recovery or lock override. An unresolved journal still blocks a new run if the lock is absent. Resolve the incident, retain evidence, and separately authorize journal archival and lock disposition before attempting a new run. A reconciled majority observation after a lost response is distinct from a test with a server-acknowledged commit.

## Stage D — Database Tools compatibility

Obtain explicit approval for the two Atlas reads and the two disposable local validation restores. Use a quiet window with production writers, scheduled tools work, SMS dispatch, and ordinary backups paused. The Atlas maintenance gate must stay `OPEN` with no active permits and unchanged counters, including its current sequence. Stage D does not acquire an operational backup permit or modify Atlas. Its direct dumps test Database Tools authentication and source access only. Keep the ordinary backup entry point's existing gate admission and the recovery engine's separate pin workflow.

After approval, run from the Windows operator account that owns the confirmed vault records:

```powershell
Set-Location -LiteralPath 'D:\FYP'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\invoke-atlas-backup-tools.ps1 -Mode Run
```

Type `VERIFY BACKUP TOOLS 69e0cf68e7e3fa7b55322bab/fyp-cluster` exactly. The verifier uses the installed tools in `D:\Tools\MongoDB\DatabaseTools`, validates the exact Atlas SRV topology for the scoped credentials, checks the gate and source catalog, and dumps only `fyp_db` once as each of `fyp_backup_normal` and `fyp_backup_pin`.

- The storage helper checks the existing `D:\FYP\.fyp-recovery` directory for operator ownership, direct paths, protected ACLs that grant effective operator access, and exclusion from Git. At least 2 GiB of free storage is required. It exclusively creates a unique run directory under `D:\FYP\.fyp-recovery\tools-compatibility`, where the archives, journal, pending marker and temporary YAML inherit the protected directory ACLs. The existing DPAPI vault stays in its current subdirectory.
- Tools receive each password via a short-lived private YAML file passed with `--config`. The operator's DPAPI record remains encrypted at rest. The tool receives no password in arguments, and the verifier does not relay raw tool output. The YAML is removed after the tool exits. If the process or machine is interrupted, a protected YAML or partial archive may remain. Preserve the sanitized run evidence, confirm the relevant tool process is no longer active, and obtain approval for exact-file credential cleanup. Do not copy or display the YAML.
- Require successful `mongodump` exit, valid GZIP, and a SHA-256 digest for each archive. Restore only to a generated temporary validation namespace on `127.0.0.1:27019`, check collection inventory, index definitions, and document counts, and independently verify temporary namespace cleanup. Natural TTL expiration can cause an unverified count mismatch even in a quiet window. Keep the compatibility archives and sanitized diagnostics in the run directory, separate from operational Verified Backups.

An incomplete run blocks subsequent runs. Preserve the run directory and sanitized evidence. If a tool outcome is uncertain, confirm the tool stopped and reconcile any retained YAML and the exact recorded validation namespace before seeking approval to retry. A reconciled failed run can be moved as a whole to separately protected operator evidence storage, with explicit approval, to clear the block. [Database Tools configuration files](https://www.mongodb.com/docs/database-tools/mongodump/) · [Local archive namespace remapping](https://www.mongodb.com/docs/database-tools/mongorestore/)

If the verifier reports legacy storage requiring review under `D:\FYP.fyp-recovery`, pause the run. Review its metadata and sanitized evidence from the operator account. Reconcile any incomplete journal, lock, or residual credential file before seeking approval to retry. Preserve the existing directory and files during inspection.

## Phase 6.3.6 — Scoped launch and cutover preflight

The default `npm start` workflow is unchanged. After separate cutover approval, use `npm.cmd start -- --scoped` from the confirmed Windows vault owner's account for the unified scoped Backend and Local Backup Agent. The Backend receives only the `fyp_runtime` MongoDB connection in its process environment. The Agent starts without an Atlas URI. On a scoped backup request, the backup child retrieves `fyp_backup_normal` from the same vault and requires maintenance admission. The scoped local Backend leaves its automatic SMS interval paused. Preview and development against disposable data can continue with the ordinary workflow.

For the separately approved Vercel runtime cutover, the Server also enforces the scoped guard when `FYP_LOCAL_SCOPED_CREDENTIALS=true` is inherited. Configure it with an inherited `FYP_MAINTENANCE_ENABLED=true` and the Production-only `fyp_runtime` connection secret. Explicitly setting the guard makes the candidate reject a missing or wrong URI before it can fall back to a local file.

Under separately approved operational backup testing, invoke the portable Node executable with `scripts\backup-database.js --scoped` from the workspace. This is also the future scheduled action and must run as the vault owner. No password, URI, or persistent environment setting belongs in a scheduled action. Existing task definitions are unchanged. The pre-restore pin remains a separate executor operation using `FYP_PRODUCTION_BACKUP_URI` with `fyp_backup_pin`.

Before any live launch, inventory current and historical Vercel URLs and environments, local writers and scheduled tasks, the external SMS scheduler, and legacy credential consumers. Inspect the existing maintenance gate, active permits, the canonical application collection inventory, and exact index options with a separately approved scoped read-only session. Review expiry, uniqueness, sparse, partial, and hidden settings. The scoped Backend checks the gate and uses read-only hinted query plans to reject missing or unusable collections and indexes. Query plans do not prove TTL durations. Keep exact index metadata readback in the operator preflight. Migrations and schema repair remain separate operator actions.

Keep the production restore and dashboard flags disabled. A successful read-only preflight does not authorize a scoped operational backup or a scoped Backend launch. Gate admission and authentication, provider delivery, and writer fencing must be accepted at their separate checkpoints.

### Checkpoint 2 read-only evidence

After explicit live verification approval, use standalone Windows PowerShell from the confirmed DPAPI vault owner's account.

```powershell
Set-Location -LiteralPath 'D:\FYP'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\invoke-atlas-recovery-readiness.ps1 -ReadOnly
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\inspect-fyp-windows-readonly.ps1
```

The Atlas verifier uses the maintenance administrator for gate and active-permit reads, the backup-pin identity for application metadata, and the runtime identity for the Backend's read-only schema checks. It checks exact destination topology, verifies the reported gate remained unchanged during the inspection, and runs the Production Restore inspector in destination metadata-only mode. It does not stage an archive or examine business documents. Review any drift from `OPEN`, epoch `0`, sequence `4`, zero permits, or any catalog or index discrepancy before proceeding. An in-scope pass still requires manual evidence.

In Atlas Data Explorer, inspect **only** `fyp_recovery_control`. Read the collection names and types against the provisioner inventory, and read the index definitions on `productionRecoveryChallenges` and `productionRecoveryGrants`. Confirm both `expiresAt` TTL values are `0` and the unique keys are `challengeId` and `sessionHash`, respectively. The current scoped database identities cannot enumerate the full control catalog and indexes. Do not reveal a session credential or inspect other databases.

The Windows report classifies process arguments and scheduled-task actions without printing them. Check both task registrations and their state, retry settings, trigger metadata, and whether any action explicitly requests scoped mode. A principal match and a confirmed DPAPI record prove access for the inspector's Windows principal. They do not prove that a task will load the same user profile or that a running process inherited a particular environment. Review unclassified launchers, active tools, queued jobs, locks, and unresolved journal states before pausing or changing any writer. Verify local scheduler behavior from launch provenance and classify every remaining legacy credential consumer. Run no task during this inspection.

In Vercel, use **Deployments** to record the current production commit, aliases, and historical and preview URLs. In **Settings**, inspect environment variable names and scopes, deployment protection and exceptions, bypass presence, and cron configuration. Record the external scheduler's destination, queued retries, and owner without revealing its authentication. Reconcile direct database clients and pending SMS or email provider work before any fencing plan is approved.

The deployment plan uses staff activity for automatic SMS reminders. External cron is excluded. Treat any historical job discovered later as a legacy writer to reconcile. The planned Production value is `FYP_HOME_SMS_EXECUTION_BUDGET_MS=240000`. Verify the intended deployed function's effective maximum duration and the applied Production value before activating Home sends. The confirmed project default is 300 seconds with Fluid Compute enabled. Windows task inventory found no FYP registrations. Registration for the separate automatic backup workflow is deferred to Phase 7.
