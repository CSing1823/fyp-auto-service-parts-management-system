$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-FypEntryPoint([string] $Text) {
    if ($Text -match '(?i)(?:^|[\\/\s"''])(dev-start|server|local-backup-agent|backup-database|restore-database|production-restore|start-local-backup-agent)\.(?:js|cmd)(?=$|[\s"''])') {
        return $Matches[1].ToLowerInvariant()
    }
    return $null
}

function Get-FypTaskAction($Action, [string] $Workspace) {
    $arguments = [string]$Action.Arguments
    if ($arguments -match '(?i)(?:^|\s)-(?:EncodedCommand|enc)\s+([A-Za-z0-9+/=]{1,8192})(?=\s|$)') {
        try { $arguments = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($Matches[1])) }
        catch { $arguments = '' }
    }
    $entry = Get-FypEntryPoint $arguments
    if (-not $entry) { $entry = Get-FypEntryPoint ([string]$Action.Execute) }
    $executable = [IO.Path]::GetFileName([string]$Action.Execute).ToLowerInvariant()
    if ($executable -notin @('node.exe','powershell.exe','pwsh.exe','cmd.exe','npm.cmd')) { $executable = 'other' }
    [pscustomobject]@{
        executable = $executable
        entryPoint = $entry
        workspaceMatches = ([string]$Action.WorkingDirectory).TrimEnd('\','/') -ieq $Workspace
        explicitScopedArgument = $arguments -match '(?:^|\s)--scoped(?=$|\s)'
        credentialLikeArgument = $arguments -match '(?i)mongodb(?:\+srv)?://|\bMONGODB_URI\s*=|(?:^|\s)--password(?:\s|=)'
    }
}

function Get-FypPrincipalSid([string] $UserId) {
    try {
        if ($UserId -match '^S-[0-9-]+$') { return [Security.Principal.SecurityIdentifier]::new($UserId).Value }
        return [Security.Principal.NTAccount]::new($UserId).Translate([Security.Principal.SecurityIdentifier]).Value
    } catch { return $null }
}

function Read-FypTasks([string] $Workspace, [string] $OperatorSid) {
    try { $tasks = @(Get-ScheduledTask -ErrorAction Stop) }
    catch { return [pscustomobject]@{ state = 'unverified'; reason = 'task_inventory_unavailable' } }
    $names = @('FYP MongoDB Daily Backup', 'FYP Local Backup Agent')
    $expected = foreach ($name in $names) {
        $matchesForName = @($tasks | Where-Object TaskName -EQ $name)
        $registrations = @(foreach ($task in $matchesForName) {
            $sid = Get-FypPrincipalSid $task.Principal.UserId
            $info = $null
            try { $info = $task | Get-ScheduledTaskInfo -ErrorAction Stop } catch {}
            [pscustomobject]@{
                state = [string]$task.State
                logonType = [string]$task.Principal.LogonType
                principalMatchesInspector = if ($sid) { $sid -eq $OperatorSid } else { $null }
                actions = @($task.Actions | ForEach-Object { Get-FypTaskAction $_ $Workspace })
                triggers = @($task.Triggers | ForEach-Object {
                    $trigger = $_
                    $kind = $trigger.CimClass.CimClassName
                    [pscustomobject]@{
                        type = [string]$kind
                        enabled = $trigger.Enabled
                        startBoundary = if ($trigger.StartBoundary -match '^\d{4}-\d{2}-\d{2}T[0-9:+.Z-]+$') { $trigger.StartBoundary } else { $null }
                        repetitionInterval = if ($trigger.Repetition -and $trigger.Repetition.Interval -match '^P[T0-9HMSD.]+$') { $trigger.Repetition.Interval } else { $null }
                    }
                })
                retries = $task.Settings.RestartCount
                retryInterval = $task.Settings.RestartInterval
                startWhenAvailable = $task.Settings.StartWhenAvailable
                multipleInstances = [string]$task.Settings.MultipleInstances
                lastRunTime = if ($info) { $info.LastRunTime.ToString('o') } else { $null }
                lastTaskResult = if ($info) { $info.LastTaskResult } else { $null }
                nextRunTime = if ($info) { $info.NextRunTime.ToString('o') } else { $null }
                missedRuns = if ($info) { $info.NumberOfMissedRuns } else { $null }
            }
        })
        [pscustomobject]@{ name = $name; exists = ($matchesForName.Count -gt 0); registrations = $registrations }
    }
    $otherCandidates = @($tasks | Where-Object {
        $_.TaskName -notin $names -and
        @($_.Actions | Where-Object { (Get-FypTaskAction $_ $Workspace).entryPoint }).Count -gt 0
    }).Count
    return [pscustomobject]@{ state = 'observed'; expected = @($expected); otherFypTaskCandidates = $otherCandidates }
}

function Read-FypListeners {
    $ports = @(3000, 4318, 27019)
    try {
        $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop |
            Where-Object { $_.LocalPort -in $ports } | ForEach-Object {
                [pscustomobject]@{ port = $_.LocalPort; address = $_.LocalAddress; pid = $_.OwningProcess }
            })
    } catch {
        $rows = @(& (Join-Path $env:SystemRoot 'System32\netstat.exe') -ano -p TCP 2>$null)
        if ($LASTEXITCODE -ne 0) { return [pscustomobject]@{ state = 'unverified'; listeners = @() } }
        $listeners = @(foreach ($line in $rows) {
            if ($line -match '^\s*TCP\s+(\S+):(3000|4318|27019)\s+\S+\s+LISTENING\s+(\d+)\s*$') {
                [pscustomobject]@{ port = [int]$Matches[2]; address = $Matches[1]; pid = [int]$Matches[3] }
            }
        })
        # Netstat state names can be localized. Positive matches remain useful.
        if (-not $listeners.Count) { return [pscustomobject]@{ state = 'unverified'; listeners = @() } }
        return [pscustomobject]@{ state = 'observed_partial'; listeners = $listeners }
    }
    return [pscustomobject]@{ state = 'observed'; listeners = $listeners }
}

function Read-FypProcesses([string] $Workspace, $Listeners) {
    try {
        $rows = @(Get-CimInstance Win32_Process -ErrorAction Stop -Filter "Name='node.exe' OR Name='mongodump.exe' OR Name='mongorestore.exe'")
    } catch { return [pscustomobject]@{ state = 'unverified'; reason = 'process_inventory_unavailable' } }
    $processes = @(foreach ($row in $rows) {
        $text = [string]$row.CommandLine
        $entry = Get-FypEntryPoint $text
        $tool = if ($row.Name -in @('mongodump.exe','mongorestore.exe')) { $row.Name.ToLowerInvariant() } else { $null }
        $bound = @($Listeners | Where-Object pid -EQ $row.ProcessId | ForEach-Object port)
        if ($entry -or $tool -or $bound.Count) {
            [pscustomobject]@{
                pid = $row.ProcessId; parentPid = $row.ParentProcessId
                entryPoint = $entry; tool = $tool; listenerPorts = $bound
                commandReferencesWorkspace = $text.IndexOf($Workspace + '\', [StringComparison]::OrdinalIgnoreCase) -ge 0
                explicitScopedArgument = $text -match '(?:^|\s)--scoped(?=$|\s)'
            }
        }
    })
    return [pscustomobject]@{ state = 'observed'; matches = $processes; effectiveEnvironmentVerified = $false }
}

function Read-FypJournal([string] $File, [string] $IdField, [string] $StateField, [string[]] $Terminal) {
    try {
        $item = Get-Item -LiteralPath $File -Force
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            $item.Length -gt 4MB -or $item.Length -lt 1) { throw 'Journal needs independent review.' }
        $raw = Get-Content -LiteralPath $File -Raw
        if (-not $raw.EndsWith("`n")) { throw 'Journal ends with an incomplete record.' }
        $latest = @{}
        foreach ($line in ($raw.TrimEnd("`r","`n") -split '\r?\n')) {
            $row = $line | ConvertFrom-Json
            if ($row.$IdField -notmatch '^[a-f0-9-]{36}$' -or $row.$StateField -isnot [string]) { throw 'Journal requires review.' }
            $latest[$row.$IdField] = $row.$StateField
        }
        $unresolved = @($latest.Values | Where-Object { $_ -cnotin $Terminal }).Count
        return [pscustomobject]@{ state = 'observed'; unresolved = $unresolved }
    } catch [System.Management.Automation.ItemNotFoundException] {
        return [pscustomobject]@{ state = 'absent'; unresolved = $null }
    } catch {
        return [pscustomobject]@{ state = 'unverified'; unresolved = $null }
    }
}

function Read-FypBackupEvidence([string] $Workspace) {
    $folder = Join-Path $Workspace 'backups'
    try {
        $item = Get-Item -LiteralPath $folder -Force
        if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Backup directory requires review.' }
        $entries = @(Get-ChildItem -LiteralPath $folder -Force)
        return [pscustomobject]@{
            state = 'observed'
            operationLockPresent = @($entries | Where-Object Name -EQ 'backup-execution.lock').Count -gt 0
            partialArchives = @($entries | Where-Object Name -Like '*.inprogress').Count
            temporaryConfigDirectories = @($entries | Where-Object { $_.Name -like '.mongo-tools-*' -or $_.Name -like '.mongo-restore-*' }).Count
            backupJournal = Read-FypJournal (Join-Path $folder 'backup-execution.jsonl') 'runId' 'outcome' @('succeeded','failed','rejected')
            restoreJournal = Read-FypJournal (Join-Path $folder 'restore-history.jsonl') 'restoreId' 'status' @('completed','failed')
        }
    } catch [System.Management.Automation.ItemNotFoundException] { return [pscustomobject]@{ state = 'absent' } }
    catch { return [pscustomobject]@{ state = 'unverified'; reason = 'local_evidence_unavailable' } }
}

function Read-FypVaultDirectories([string] $Workspace, [string] $OperatorSid) {
    try {
        $root = Get-Item -LiteralPath (Join-Path $Workspace '.fyp-recovery') -Force
        if (-not $root.PSIsContainer -or ($root.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe vault root.' }
        $vault = Get-Item -LiteralPath (Join-Path $root.FullName 'atlas-users') -Force
        if (-not $vault.PSIsContainer -or ($vault.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe vault directory.' }
        $rootAcl = Get-Acl -LiteralPath $root.FullName
        $vaultAcl = Get-Acl -LiteralPath $vault.FullName
        return [pscustomobject]@{
            state = 'observed'
            recoveryOwnerMatchesInspector = $rootAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq $OperatorSid
            recoveryAclProtected = $rootAcl.AreAccessRulesProtected
            vaultOwnerMatchesInspector = $vaultAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq $OperatorSid
            vaultAclProtected = $vaultAcl.AreAccessRulesProtected
            reparsePoints = $false
        }
    } catch { return [pscustomobject]@{ state = 'unverified'; reason = 'vault_directory_metadata_unavailable' } }
}

function Read-FypVault([string] $Workspace) {
    $helper = Join-Path $Workspace 'scripts\atlas-recovery-user-vault.ps1'
    $ps = Join-Path $PSHOME 'powershell.exe'
    @(
        foreach ($name in @('fyp_runtime','fyp_backup_normal','fyp_backup_pin')) {
            $request = @{ operation = 'status'; projectId = '69e0cf68e7e3fa7b55322bab'; cluster = 'fyp-cluster'; username = $name }
            $status = 'unverified'
            try {
                $output = ($request | ConvertTo-Json -Compress) |
                    & $ps -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File $helper 2>$null
                if ($LASTEXITCODE -eq 0) {
                    $result = $output | ConvertFrom-Json
                    if ($result.status -cin @('confirmed','missing','pending')) { $status = $result.status }
                }
            } catch {}
            [pscustomobject]@{ identity = $name; currentPrincipalVaultStatus = $status }
        }
    )
}

function Read-FypLocalFallback([string] $Workspace) {
    try {
        $file = Get-Item -LiteralPath (Join-Path $Workspace '.env') -Force
        if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -gt 1MB) {
            throw 'Fallback metadata is unavailable.'
        }
        $raw = Get-Content -LiteralPath $file.FullName -Raw
        $entries = [regex]::Matches([string]$raw, '(?m)^\s*MONGODB_URI\s*=\s*["'']?(mongodb(?:\+srv)?://[^\r\n]+)')
        $identity = if ($entries.Count -eq 1 -and $entries[0].Groups[1].Value -match '^(mongodb(?:\+srv)?://)([^:/@]+):[^@]+@') {
            if ($Matches[2] -cin @('fyp_runtime','fyp_backup_normal','fyp_backup_pin')) { 'known_scoped' } else { 'legacy_or_other' }
        } else { 'unverified' }
        return [pscustomobject]@{ state = 'observed'; fallbackIdentity = $identity }
    } catch [System.Management.Automation.ItemNotFoundException] { return [pscustomobject]@{ state = 'absent' } }
    catch { return [pscustomobject]@{ state = 'unverified' } }
}

function Invoke-FypWindowsInspection {
    $workspace = Split-Path -Parent $PSScriptRoot
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    try { $network = Read-FypListeners }
    catch { $network = [pscustomobject]@{ state = 'unverified'; listeners = @() } }
    try { $tasks = Read-FypTasks $workspace $sid }
    catch { $tasks = [pscustomobject]@{ state = 'unverified'; reason = 'task_metadata_unavailable' } }
    $v2 = 'unverified'
    try { $v2 = [string](Get-Service -Name FYPMongoValidationV2 -ErrorAction Stop).Status } catch {}
    [pscustomobject]@{
        mode = 'windows_metadata_only'
        ports = $network
        processes = Read-FypProcesses $workspace $network.listeners
        tasks = $tasks
        vaultDirectories = Read-FypVaultDirectories $workspace $sid
        vault = @(Read-FypVault $workspace)
        validationV2Service = $v2
        executionEvidence = Read-FypBackupEvidence $workspace
        localFallback = Read-FypLocalFallback $workspace
        legacyCredentialsAndSmsScheduler = 'review_launch_provenance_and_scheduler_configuration'
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    try { Invoke-FypWindowsInspection | ConvertTo-Json -Depth 12 }
    catch { Write-Output '{"mode":"windows_metadata_only","status":"inspection_unavailable"}'; exit 1 }
}
