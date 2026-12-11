[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [switch]$Register
)

$ErrorActionPreference = 'Stop'

$taskName = 'FYP Local Backup Agent'
$taskPath = '\'
$projectRoot = 'D:\FYP'
$launcher = Join-Path $projectRoot 'scripts\start-local-backup-agent.cmd'
$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$encodedLauncher = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes("& '$launcher'"))
$arguments = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand $encodedLauncher"

if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) {
    throw 'The existing Local Backup Agent launcher was not found.'
}

if (-not (Test-Path -LiteralPath $powerShell -PathType Leaf)) {
    throw 'Windows PowerShell was not found.'
}

$action = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments -WorkingDirectory $projectRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 2) `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

$existingTask = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath -ErrorAction SilentlyContinue
if ($existingTask) {
    $existingActions = @($existingTask.Actions)
    $existingTriggers = @($existingTask.Triggers)
    $matchesExpectedAction = $existingActions.Count -eq 1
    if ($matchesExpectedAction) {
        $existingAction = $existingActions[0]
        $matchesExpectedAction = $existingAction.Execute -ieq $powerShell -and
            $existingAction.Arguments -ceq $arguments -and
            $existingAction.WorkingDirectory -ieq $projectRoot
    }
    if (-not $matchesExpectedAction) {
        throw 'A scheduled task with the target name exists with a different action. Inspect it manually; it was not changed.'
    }
    $existingTrigger = if ($existingTriggers.Count -eq 1) { $existingTriggers[0] } else { $null }
    $existingPrincipal = $existingTask.Principal
    $existingSettings = $existingTask.Settings
    $matchesExpectedConfiguration = $existingTrigger -and
        $existingTrigger.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and
        $existingTrigger.UserId -ieq $currentUser -and
        $existingPrincipal.UserId -ieq $currentUser -and
        $existingPrincipal.LogonType -eq 'Interactive' -and
        $existingPrincipal.RunLevel -eq 'Limited' -and
        $existingSettings.MultipleInstances -eq 'IgnoreNew' -and
        $existingSettings.StartWhenAvailable -eq $true -and
        $existingSettings.RestartCount -eq 3 -and
        $existingSettings.RestartInterval -eq 'PT2M' -and
        $existingSettings.ExecutionTimeLimit -eq 'PT0S'

    if ($matchesExpectedConfiguration) {
        [pscustomobject]@{
            TaskName = "$taskPath$taskName"
            User = $currentUser
            Registered = $true
            Changed = $false
            Status = 'The existing task already matches the expected configuration.'
        }
        return
    }
    if (-not $Register) {
        [pscustomobject]@{
            TaskName = "$taskPath$taskName"
            User = $currentUser
            Registered = $true
            Changed = $false
            Status = 'The action matches, but trigger, principal, or settings differ.'
            NextStep = 'After approval, rerun this script with -Register to update the task.'
        }
        return
    }
    if (-not $PSCmdlet.ShouldProcess("$taskPath$taskName", 'Update Local Backup Agent scheduled task settings')) {
        return
    }
} else {
    if (-not $Register) {
        [pscustomobject]@{
            TaskName = "$taskPath$taskName"
            User = $currentUser
            Trigger = 'At log on'
            Action = "$powerShell $arguments"
            WorkingDirectory = $projectRoot
            MultipleInstances = 'IgnoreNew'
            RestartAttempts = 3
            RestartIntervalMinutes = 2
            Registered = $false
            NextStep = 'After approval, rerun this script with -Register to create the task.'
        }
        return
    }
    if (-not $PSCmdlet.ShouldProcess("$taskPath$taskName", 'Register Local Backup Agent scheduled task')) {
        return
    }
}

$registration = Register-ScheduledTask `
    -TaskName $taskName `
    -TaskPath $taskPath `
    -Action $action `
    -Trigger $trigger `
    -Principal $principal `
    -Settings $settings `
    -Description 'Starts the existing FYP Local Backup Agent at sign-in. It does not start a backup.' `
    -Force

$null = $registration

Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath |
    Select-Object TaskName, TaskPath, State
