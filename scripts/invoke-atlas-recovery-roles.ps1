param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Preflight', 'Apply')]
    [string] $Mode,
    [ValidateSet('Roles', 'Users')]
    [string] $Resource = 'Roles'
)

$ErrorActionPreference = 'Stop'
$projectId = Read-Host 'Atlas Project ID from Project 0 (24 hexadecimal characters)'
if ($projectId -cnotmatch '^[a-f0-9]{24}$') {
    throw 'Enter the lowercase 24-character Atlas Project ID.'
}

$confirmation = $null
if ($Mode -eq 'Apply') {
    $expected = "CREATE ATLAS $($Resource.ToUpperInvariant()) $projectId/fyp-cluster"
    $confirmation = Read-Host "After apply approval, type $expected"
    if ($confirmation -cne $expected) {
        throw 'Apply confirmation did not match. No request was sent.'
    }
}

$nodePath = 'D:\Tools\NodeJS\node-v22.23.5-win-x64\node.exe'
$scriptPath = Join-Path $PSScriptRoot "provision-atlas-recovery-$($Resource.ToLowerInvariant()).js"
if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf) -or
    -not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
    throw 'The approved Node executable or Atlas role provisioner was not found.'
}

function Convert-PrivateInput([Security.SecureString] $Value) {
    $address = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Value)
    try {
        [Runtime.InteropServices.Marshal]::PtrToStringBSTR($address)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($address)
    }
}

$clientId = $null
$clientSecret = $null
$inputJson = $null
$child = $null
$exitCode = 1
try {
    $clientId = Read-Host 'Atlas service account Client ID' -AsSecureString
    $clientSecret = Read-Host 'Atlas service account Client Secret' -AsSecureString
    $inputJson = ConvertTo-Json -Compress -InputObject @{
        projectId    = $projectId
        clientId     = (Convert-PrivateInput $clientId)
        clientSecret = (Convert-PrivateInput $clientSecret)
        confirmation = $confirmation
    }

    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $nodePath
    $start.Arguments = '"' + $scriptPath + '" --' + $Mode.ToLowerInvariant()
    $start.WorkingDirectory = Split-Path -Parent $PSScriptRoot
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $true
    foreach ($name in @('NODE_OPTIONS', 'NODE_PATH', 'NODE_TLS_REJECT_UNAUTHORIZED')) {
        $start.EnvironmentVariables.Remove($name)
    }

    $child = [Diagnostics.Process]::Start($start)
    try {
        $child.StandardInput.WriteLine($inputJson)
    } finally {
        $inputJson = $null
        $child.StandardInput.Close()
    }
    $child.WaitForExit()
    $exitCode = $child.ExitCode
} catch {
    [Console]::Error.WriteLine('The Atlas role provisioner could not be launched or its input could not be delivered.')
} finally {
    $inputJson = $null
    if ($clientId) { $clientId.Dispose() }
    if ($clientSecret) { $clientSecret.Dispose() }
    if ($child) { $child.Dispose() }
}
exit $exitCode
