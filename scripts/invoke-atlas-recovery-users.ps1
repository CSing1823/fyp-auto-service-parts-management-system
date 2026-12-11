param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Preflight', 'Apply')]
    [string] $Mode
)

& (Join-Path $PSScriptRoot 'invoke-atlas-recovery-roles.ps1') -Mode $Mode -Resource Users
exit $LASTEXITCODE
