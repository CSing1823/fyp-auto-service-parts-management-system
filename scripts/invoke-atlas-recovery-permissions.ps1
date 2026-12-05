param(
    [Parameter(Mandatory = $true)]
    [switch] $ReadOnly
)

$ErrorActionPreference = 'Stop'
if (-not $ReadOnly) { throw 'Specify -ReadOnly to run Stage A.' }

$nodePath = 'D:\Tools\NodeJS\node-v22.23.5-win-x64\node.exe'
$scriptPath = Join-Path $PSScriptRoot 'verify-atlas-recovery-permissions.js'
if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf) -or
    -not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
    throw 'The approved Node executable or Stage A verifier was not found.'
}

$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $nodePath
$start.Arguments = '"' + $scriptPath + '" --read-only'
$start.WorkingDirectory = Split-Path -Parent $PSScriptRoot
$start.UseShellExecute = $false
foreach ($name in @('NODE_OPTIONS', 'NODE_PATH', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE')) {
    $start.EnvironmentVariables.Remove($name)
}
$child = [Diagnostics.Process]::Start($start)
try {
    $child.WaitForExit()
    $exitCode = $child.ExitCode
} finally {
    $child.Dispose()
}
exit $exitCode
