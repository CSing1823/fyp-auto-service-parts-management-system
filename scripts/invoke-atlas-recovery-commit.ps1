param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('CommitCleanup', 'Inspect')]
    [string] $Mode
)

$ErrorActionPreference = 'Stop'
$confirmation = $null
if ($Mode -eq 'CommitCleanup') {
    $expected = 'VERIFY COMMIT AND CLEANUP 69e0cf68e7e3fa7b55322bab/fyp-cluster'
    $confirmation = Read-Host "After live Stage C approval and quiet-window checks, type $expected"
    if ($confirmation -cne $expected) {
        throw 'The Stage C confirmation did not match. No requests were sent.'
    }
}

$nodePath = 'D:\Tools\NodeJS\node-v22.23.5-win-x64\node.exe'
$scriptPath = Join-Path $PSScriptRoot 'verify-atlas-recovery-commit.js'
if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf) -or
    -not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
    throw 'The approved Node executable or Stage C verifier was not found.'
}

$argument = if ($Mode -eq 'Inspect') { '--inspect' } else { '--commit-cleanup' }
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $nodePath
$start.Arguments = '"' + $scriptPath + '" ' + $argument
$start.WorkingDirectory = Split-Path -Parent $PSScriptRoot
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
foreach ($name in @('NODE_OPTIONS', 'NODE_PATH', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE')) {
    $start.EnvironmentVariables.Remove($name)
}
$child = [Diagnostics.Process]::Start($start)
try {
    try {
        if ($confirmation) { $child.StandardInput.WriteLine($confirmation) }
    } finally {
        $child.StandardInput.Close()
    }
    $child.WaitForExit()
    $exitCode = $child.ExitCode
} finally {
    $child.Dispose()
}
exit $exitCode
