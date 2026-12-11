$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Assert-PrivatePath($Item, [string] $OperatorSid, [bool] $RequireProtected) {
    if ($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'A recovery storage path is a link or junction.'
    }
    $acl = Get-Acl -LiteralPath $Item.FullName
    $sidType = [Security.Principal.SecurityIdentifier]
    if ($acl.GetOwner($sidType).Value -ne $OperatorSid -or
        ($RequireProtected -and -not $acl.AreAccessRulesProtected)) {
        throw 'Recovery storage ownership or inheritance is unsafe.'
    }
    $operatorRights = [Security.AccessControl.FileSystemRights]0
    foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
        $sid = $rule.IdentityReference.Value
        if ($sid -notin @($OperatorSid, 'S-1-5-18') -or
            $rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) {
            throw 'Recovery storage has an unexpected access rule.'
        }
        if ($sid -eq $OperatorSid -and
            -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) {
            $operatorRights = $operatorRights -bor $rule.FileSystemRights
        }
    }
    $required = [Security.AccessControl.FileSystemRights]::FullControl
    if (($operatorRights -band $required) -ne $required) {
        throw 'The operator does not have full recovery storage access.'
    }
}

function Get-PrivateItem([string] $Path, [bool] $Directory, [string] $OperatorSid, [bool] $RequireProtected = $false) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSIsContainer -ne $Directory) {
        throw 'Recovery storage has an unexpected item type.'
    }
    Assert-PrivatePath $item $OperatorSid $RequireProtected
    return $item
}

function Get-OptionalPathItem([string] $Path) {
    try {
        return Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    } catch [System.Management.Automation.ItemNotFoundException] {
        return $null
    }
}

function Assert-InheritedToolsDirectory([string] $Path, [string] $OperatorSid) {
    $directory = Get-PrivateItem $Path $true $OperatorSid
    $acl = Get-Acl -LiteralPath $directory.FullName
    $sidType = [Security.Principal.SecurityIdentifier]
    $rights = [Security.AccessControl.FileSystemRights]0
    foreach ($rule in $acl.GetAccessRules($false, $true, $sidType)) {
        if ($rule.IdentityReference.Value -eq $OperatorSid -and
            $rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
            -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) {
            $rights = $rights -bor $rule.FileSystemRights
        }
    }
    $required = [Security.AccessControl.FileSystemRights]::FullControl
    if ($acl.AreAccessRulesProtected -or ($rights -band $required) -ne $required) {
        throw 'Tools compatibility directories must inherit the protected recovery storage ACL.'
    }
}

function Assert-CompletedToolsRuns([string] $Base, [string] $OperatorSid, [bool] $RequireInherited = $false) {
    if ($null -eq (Get-OptionalPathItem $Base)) { return }
    if ($RequireInherited) { Assert-InheritedToolsDirectory $Base $OperatorSid }
    else { $null = Get-PrivateItem $Base $true $OperatorSid }
    $expected = @('compatibility.jsonl', 'fyp_backup_normal-fyp_db.archive.gz', 'fyp_backup_pin-fyp_db.archive.gz')
    foreach ($previous in Get-ChildItem -LiteralPath $Base -Force) {
        if ($RequireInherited) { Assert-InheritedToolsDirectory $previous.FullName $OperatorSid }
        else { $null = Get-PrivateItem $previous.FullName $true $OperatorSid }
        $artifacts = @(Get-ChildItem -LiteralPath $previous.FullName -Force)
        if ($previous.Name -cnotmatch '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$' -or
            $artifacts.Count -ne $expected.Count -or @($artifacts | Where-Object { $_.Name -cnotin $expected }).Count) {
            throw 'A previous tools compatibility run needs review.'
        }
        foreach ($name in $expected) {
            $artifact = Get-PrivateItem (Join-Path $previous.FullName $name) $false $OperatorSid
            if ($artifact.Length -lt 1) { throw 'Previous tools compatibility evidence is invalid.' }
        }
        $log = Get-PrivateItem (Join-Path $previous.FullName 'compatibility.jsonl') $false $OperatorSid
        if ($log.Length -lt 1 -or $log.Length -gt 1MB) {
            throw 'Previous tools compatibility evidence is invalid.'
        }
        $last = Get-Content -LiteralPath $log.FullName -Tail 1 | ConvertFrom-Json
        if ($last.event -cne 'run_completed' -or $last.runId -cne $previous.Name) {
            throw 'A previous tools compatibility run needs review.'
        }
    }
}

function Assert-LegacyToolsStorageResolved([string] $Repo, [string] $OperatorSid) {
    $legacy = Join-Path (Split-Path -Parent $Repo) ((Split-Path -Leaf $Repo) + '.fyp-recovery')
    if ($null -eq (Get-OptionalPathItem $legacy)) { return }
    $null = Get-PrivateItem $legacy $true $OperatorSid
    foreach ($entry in Get-ChildItem -LiteralPath $legacy -Force) {
        if ($entry.Name -ine 'tools-compatibility') {
            throw 'The legacy tools storage contains unexpected artifacts requiring review.'
        }
        Assert-CompletedToolsRuns $entry.FullName $OperatorSid
    }
}

function Read-ProtectedCredential([string] $File, [byte[]] $Entropy, [string] $OperatorSid) {
    $item = Get-PrivateItem $File $false $OperatorSid
    if ($item.Length -lt 1 -or $item.Length -gt 4096) {
        throw 'A stored credential is incomplete or exceeds its size bound.'
    }
    $encrypted = [IO.File]::ReadAllBytes($File)
    $decoded = [Security.Cryptography.ProtectedData]::Unprotect(
        $encrypted, $Entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    try {
        if ($decoded.Length -ne 64) {
            throw 'A stored credential does not match the expected format.'
        }
        foreach ($value in $decoded) {
            if (($value -lt 48 -or $value -gt 57) -and ($value -lt 97 -or $value -gt 102)) {
                throw 'A stored credential does not match the expected format.'
            }
        }
        return ,$decoded
    } catch {
        [Array]::Clear($decoded, 0, $decoded.Length)
        throw
    }
}

function Assert-ReadableCredential([string] $File, [byte[]] $Entropy, [string] $OperatorSid) {
    $decoded = Read-ProtectedCredential $File $Entropy $OperatorSid
    [Array]::Clear($decoded, 0, $decoded.Length)
}

function Write-NewRecord([string] $Path, [byte[]] $Contents) {
    $file = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $file.Write($Contents, 0, $Contents.Length)
        $file.Flush($true)
    } finally {
        $file.Dispose()
    }
}

function Get-CredentialDigest([string] $Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function Assert-Confirmation([string] $Credential, [string] $Confirmed, [string] $OperatorSid) {
    $marker = Get-PrivateItem $Confirmed $false $OperatorSid
    if ($marker.Length -ne 64 -or [IO.File]::ReadAllText($Confirmed) -cne (Get-CredentialDigest $Credential)) {
        throw 'Credential confirmation does not match the encrypted record.'
    }
}

function Protect-ForVerifier([byte[]] $Credential, $Request) {
    if ($Request.transportModulus -cnotmatch '^[A-Za-z0-9+/]{342}==$' -or $Request.transportExponent -cne 'AQAB') {
        throw 'The verifier transport key is invalid.'
    }
    $publicKey = New-Object Security.Cryptography.RSAParameters
    $publicKey.Modulus = [Convert]::FromBase64String($Request.transportModulus)
    $publicKey.Exponent = [Convert]::FromBase64String($Request.transportExponent)
    if ($publicKey.Modulus.Length -ne 256 -or $publicKey.Modulus[0] -lt 128) {
        throw 'The verifier transport key is invalid.'
    }
    $rsa = New-Object Security.Cryptography.RSACng
    try {
        $rsa.ImportParameters($publicKey)
        return [Convert]::ToBase64String($rsa.Encrypt($Credential, [Security.Cryptography.RSAEncryptionPadding]::OaepSHA256))
    } finally {
        $rsa.Dispose()
    }
}

try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($request.projectId -cne '69e0cf68e7e3fa7b55322bab' -or $request.cluster -cne 'fyp-cluster' -or
        $request.operation -cnotin @('status', 'prepare', 'confirm', 'read-confirmed', 'verify-journal', 'prepare-tools-storage')) {
        throw 'Invalid recovery vault request.'
    }

    $repo = Split-Path -Parent $PSScriptRoot
    $plan = Get-Content -LiteralPath (Join-Path $repo 'production-recovery-atlas-roles.plan.json') -Raw |
        ConvertFrom-Json
    if ($plan.cluster -cne $request.cluster) { throw 'The requested cluster is outside the approved manifest.' }
    $root = Join-Path $repo '.fyp-recovery'
    $vault = Join-Path $root 'atlas-users'
    $operatorSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $repoItem = Get-Item -LiteralPath $repo -Force
    if ($repoItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'The workspace must be a direct path.'
    }
    $null = Get-PrivateItem $root $true $operatorSid $true

    if ($request.operation -ceq 'verify-journal') {
        foreach ($name in @('stage-c-commit-journal.jsonl', 'stage-c-commit.lock')) {
            & git -C $repo check-ignore --quiet -- ".fyp-recovery/$name" 2>$null
            if ($LASTEXITCODE -ne 0) { throw 'Stage C evidence must be excluded from Git.' }
            $tracked = @(& git -C $repo ls-files -- ".fyp-recovery/$name" 2>$null)
            if ($LASTEXITCODE -ne 0 -or $tracked.Count) { throw 'Stage C evidence must remain untracked.' }
            $location = Join-Path $root $name
            if (Test-Path -LiteralPath $location) { $null = Get-PrivateItem $location $false $operatorSid }
        }
        [Console]::Out.WriteLine('{"status":"verified"}')
        exit 0
    }

    if ($request.operation -ceq 'prepare-tools-storage') {
        if ($request.runId -cnotmatch '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$') {
            throw 'The tools compatibility run ID is invalid.'
        }
        $base = Join-Path $root 'tools-compatibility'
        $run = Join-Path $base $request.runId
        $git = (Get-Command git.exe -CommandType Application -ErrorAction Stop).Source
        $inside = @(& $git -C $repo rev-parse --show-toplevel 2>$null)
        if ($LASTEXITCODE -ne 0 -or $inside.Count -ne 1 -or
            [IO.Path]::GetFullPath($inside[0]) -ine $repo) { throw 'The project Git root could not be validated.' }
        foreach ($name in @('run.pending', 'compatibility.jsonl',
            'fyp_backup_normal.mongotools.yml', 'fyp_backup_pin.mongotools.yml',
            'fyp_backup_normal-fyp_db.archive.gz', 'fyp_backup_pin-fyp_db.archive.gz',
            'fyp_backup_normal-fyp_db.archive.gz.inprogress', 'fyp_backup_pin-fyp_db.archive.gz.inprogress')) {
            & $git -C $repo check-ignore --quiet -- ".fyp-recovery/tools-compatibility/$($request.runId)/$name" 2>$null
            if ($LASTEXITCODE -ne 0) { throw 'Tools compatibility archives and evidence must be excluded from Git.' }
        }
        $tracked = @(& $git -C $repo ls-files -- .fyp-recovery/tools-compatibility/ 2>$null)
        if ($LASTEXITCODE -ne 0 -or $tracked.Count) {
            throw 'Tools compatibility storage contains tracked paths or Git could not be checked.'
        }
        $volume = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($root))
        if ($volume.AvailableFreeSpace -lt 2GB) { throw 'At least 2 GiB of available compatibility storage is required.' }
        $mutex = [Threading.Mutex]::new($false, 'Local\FYP-Atlas-Tools-Storage')
        $held = $false
        try {
            $held = $mutex.WaitOne(5000)
            if (-not $held) { throw 'Another tools compatibility storage check is active.' }
            try {
                Assert-LegacyToolsStorageResolved $repo $operatorSid
            } catch {
                throw 'LEGACY_TOOLS_STORAGE_REVIEW_REQUIRED'
            }
            Assert-CompletedToolsRuns $base $operatorSid $true
            $null = [IO.Directory]::CreateDirectory($base)
            Assert-InheritedToolsDirectory $base $operatorSid
            New-Item -Path $run -ItemType Directory -ErrorAction Stop | Out-Null
            Assert-InheritedToolsDirectory $run $operatorSid
        } finally {
            if ($held) { $mutex.ReleaseMutex() }
            $mutex.Dispose()
        }
        [Console]::Out.WriteLine('{"status":"verified"}')
        exit 0
    }

    if ($request.username -cnotmatch '^fyp_[a-z_]+$' -or
        -not ($plan.users.PSObject.Properties | Where-Object Name -CEQ $request.username)) {
        throw 'The requested user is outside the approved manifest.'
    }

    $relPath = ".fyp-recovery/atlas-users/$($request.username)"
    foreach ($suffix in @('dpapi', 'confirmed')) {
        & git -C $repo check-ignore --quiet -- "$relPath.$suffix" 2>$null
        if ($LASTEXITCODE -ne 0) { throw 'Recovery credentials must be excluded from Git.' }
    }
    $tracked = @(& git -C $repo ls-files -- .fyp-recovery/ 2>$null)
    if ($LASTEXITCODE -ne 0 -or $tracked.Count) {
        throw 'Recovery storage contains tracked paths or Git could not be checked.'
    }

    if (Test-Path -LiteralPath $vault) {
        $null = Get-PrivateItem $vault $true $operatorSid
    } elseif ($request.operation -ceq 'prepare') {
        $null = [IO.Directory]::CreateDirectory($vault)
        $null = Get-PrivateItem $vault $true $operatorSid
    } elseif ($request.operation -cne 'status') {
        throw 'No pending credential exists.'
    }

    Add-Type -AssemblyName System.Security
    $entropy = [Text.Encoding]::UTF8.GetBytes("FYP Atlas user/$($request.projectId)/$($request.cluster)/$($request.username)")
    $credential = Join-Path $vault "$($request.username).dpapi"
    $confirmed = Join-Path $vault "$($request.username).confirmed"
    $hasCredential = Test-Path -LiteralPath $credential
    $hasConfirmed = Test-Path -LiteralPath $confirmed
    if ($hasConfirmed -and -not $hasCredential) { throw 'A credential confirmation has no credential record.' }

    if ($request.operation -ceq 'read-confirmed') {
        if (-not $hasCredential -or -not $hasConfirmed) { throw 'The verifier requires a confirmed credential.' }
        Assert-Confirmation $credential $confirmed $operatorSid
        $decoded = Read-ProtectedCredential $credential $entropy $operatorSid
        try {
            $ciphertext = Protect-ForVerifier $decoded $request
            [Console]::Out.WriteLine((@{ ciphertext = $ciphertext } | ConvertTo-Json -Compress))
        } finally {
            [Array]::Clear($decoded, 0, $decoded.Length)
        }
        exit 0
    } elseif ($request.operation -ceq 'status') {
        $status = 'missing'
        if ($hasCredential) {
            Assert-ReadableCredential $credential $entropy $operatorSid
            $status = 'pending'
            if ($hasConfirmed) {
                Assert-Confirmation $credential $confirmed $operatorSid
                $status = 'confirmed'
            }
        }
    } elseif ($request.operation -ceq 'prepare') {
        if ($hasCredential -or $hasConfirmed -or $request.password -cnotmatch '^[a-f0-9]{64}$') {
            throw 'A credential already exists or the proposed credential is invalid.'
        }
        $plain = [Text.Encoding]::ASCII.GetBytes($request.password)
        try {
            $encrypted = [Security.Cryptography.ProtectedData]::Protect(
                $plain, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
        } finally {
            [Array]::Clear($plain, 0, $plain.Length)
        }
        Write-NewRecord $credential $encrypted
        Assert-ReadableCredential $credential $entropy $operatorSid
        $status = 'pending'
    } else {
        if (-not $hasCredential -or $hasConfirmed) { throw 'No unique pending credential exists.' }
        Assert-ReadableCredential $credential $entropy $operatorSid
        $digest = Get-CredentialDigest $credential
        Write-NewRecord $confirmed ([Text.Encoding]::ASCII.GetBytes($digest))
        $null = Get-PrivateItem $confirmed $false $operatorSid
        $status = 'confirmed'
    }
    [Console]::Out.WriteLine(('{0}' -f (@{ status = $status } | ConvertTo-Json -Compress)))
} catch {
    if ($_.Exception.Message -ceq 'LEGACY_TOOLS_STORAGE_REVIEW_REQUIRED') {
        [Console]::Out.WriteLine('{"status":"legacy_review_required"}')
        exit 2
    }
    [Console]::Error.WriteLine('The credential vault refused the operation. Review ownership, access, and the saved credential state.')
    exit 1
}
