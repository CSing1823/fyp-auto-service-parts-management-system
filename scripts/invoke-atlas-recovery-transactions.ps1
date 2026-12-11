param(
    [Parameter(Mandatory = $true)]
    [switch] $AbortOnly
)

$ErrorActionPreference = 'Stop'
if (-not $AbortOnly) { throw 'Specify -AbortOnly to run Stage B.' }

$expected = 'VERIFY ABORT ONLY 69e0cf68e7e3fa7b55322bab/fyp-cluster'
$confirmation = Read-Host "After live probe approval, type $expected"
if ($confirmation -cne $expected) {
    throw 'The Stage B confirmation did not match. No requests were sent.'
}

$nodePath = 'D:\Tools\NodeJS\node-v22.23.5-win-x64\node.exe'
$scriptPath = Join-Path $PSScriptRoot 'verify-atlas-recovery-transactions.js'
if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf) -or
    -not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
    throw 'The approved Node executable or Stage B verifier was not found.'
}

$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $nodePath
$start.Arguments = '"' + $scriptPath + '" --abort-only'
$start.WorkingDirectory = Split-Path -Parent $PSScriptRoot
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
foreach ($name in @('NODE_OPTIONS', 'NODE_PATH', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE')) {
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
