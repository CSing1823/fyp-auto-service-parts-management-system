param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Run')]
    [string] $Mode
)

$ErrorActionPreference = 'Stop'
$expected = 'VERIFY BACKUP TOOLS 69e0cf68e7e3fa7b55322bab/fyp-cluster'
$confirmation = Read-Host "After live Stage D approval and quiet-window checks, type $expected"
if ($confirmation -cne $expected) {
    throw 'The Stage D confirmation did not match. No requests were sent.'
}

$nodePath = 'D:\Tools\NodeJS\node-v22.23.5-win-x64\node.exe'
$scriptPath = Join-Path $PSScriptRoot 'verify-atlas-backup-tools.js'
if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf) -or
    -not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
    throw 'The approved Node executable or Stage D verifier was not found.'
}

$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $nodePath
$start.Arguments = '"' + $scriptPath + '" --run'
$start.WorkingDirectory = Split-Path -Parent $PSScriptRoot
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
foreach ($name in @($start.EnvironmentVariables.Keys | Where-Object {
    $_ -like 'GIT_*' -or $_ -in @('NODE_OPTIONS', 'NODE_PATH', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE')
})) {
    $start.EnvironmentVariables.Remove($name)
}
$child = [Diagnostics.Process]::Start($start)
try {
    try {
        $child.StandardInput.WriteLine($confirmation)
    } finally {
        $child.StandardInput.Close()
    }
    $child.WaitForExit()
    $exitCode = $child.ExitCode
} finally {
    $child.Dispose()
}
exit $exitCode
