<##
.SYNOPSIS
Registers, displays, or removes the daily MongoDB backup task.
.DESCRIPTION
Run with -Register to create/update the task; -Status to inspect; -Remove to unregister.
The task uses the current user's interactive logon token, so no Windows password is stored.
##>
param(
  [switch]$Register,
  [switch]$Status,
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$TaskName = 'FYP MongoDB Daily Backup'
$ProjectRoot = Split-Path -Parent $PSScriptRoot

if (@($Register, $Status, $Remove | Where-Object { $_ }).Count -gt 1) {
  throw 'Choose only one of -Register, -Status, or -Remove.'
}
if (-not ($Register -or $Status -or $Remove)) {
  throw 'Use -Register, -Status, or -Remove.'
}

if ($Status) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { Write-Output "Task '$TaskName' is not registered."; exit 0 }
  Get-ScheduledTaskInfo -TaskName $TaskName | Format-List TaskName, LastRunTime, LastTaskResult, NextRunTime, NumberOfMissedRuns
  $task | Select-Object TaskName, State, @{Name='RunOnlyIfNetworkAvailable';Expression={$_.Settings.RunOnlyIfNetworkAvailable}}, @{Name='StartWhenAvailable';Expression={$_.Settings.StartWhenAvailable}} | Format-List
  exit 0
}

if ($Remove) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "Removed task '$TaskName' if it was registered."
  exit 0
}

$zone = Get-TimeZone
if ($zone.BaseUtcOffset -ne [TimeSpan]::FromHours(8)) {
  throw "Windows timezone must be UTC+08:00 (Malaysia Time) before registering this daily 02:00 task. Current timezone: $($zone.Id). No system setting was changed."
}
# The launcher sets PATH for node and mongodump, which the Task Scheduler environment does not have.
$launcher = Join-Path $PSScriptRoot 'run-daily-backup.cmd'
if (-not (Test-Path $launcher)) { throw "Launcher not found: $launcher" }
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument "/d /c `"$launcher`"" -WorkingDirectory $ProjectRoot
$trigger = New-ScheduledTaskTrigger -Daily -At '2:00AM'
$settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -RunOnlyIfNetworkAvailable `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 15) `
  -ExecutionTimeLimit (New-TimeSpan -Hours 2) `
  -MultipleInstances IgnoreNew
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Daily validated MongoDB fyp_db archive backup at 02:00 Malaysia time.' -Force | Out-Null
Write-Output "Registered '$TaskName' for daily 02:00 local machine time. Confirm Windows timezone is Asia/Kuala_Lumpur (UTC+08:00)."
Write-Output 'The task waits for network availability, retries failures up to 3 times at 15-minute intervals, and runs a missed task when possible.'
Write-Output 'It runs under the current user interactive token; no Windows password is stored. User logon may be required for execution.'
