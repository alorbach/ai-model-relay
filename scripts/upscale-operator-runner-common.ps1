#requires -Version 7.5
function Stop-QuotaRestart([string]$Reason) { throw "Relay quota restart: $Reason" }

function Get-PresentItem([string]$Path) {
    try { return Get-Item -LiteralPath $Path -Force -ErrorAction Stop }
    catch [Management.Automation.ItemNotFoundException] { return $null }
}

# Verify the protected bootstrap receipt before importing transition helpers.
function Assert-NoReparsePoints([string]$Path) {
    $current = [IO.Path]::GetFullPath($Path)
    while ($current) {
        $item = Get-PresentItem $current
        if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'A protected path is a reparse point.' }
        $current = [IO.Path]::GetDirectoryName($current)
    }
}

function Assert-PrivatePath([string]$Path, [switch]$Directory) {
    Assert-NoReparsePoints $Path
    $item = Get-PresentItem $Path
    if (-not $item -or $item.PSIsContainer -ne $Directory.IsPresent -or (-not $Directory -and $item.LinkType -eq 'HardLink')) {
        throw 'A required private file or directory was not verified.'
    }
    $acl = Get-Acl -LiteralPath $Path
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trustedSids) { throw 'A private owner is outside the allowlist.' }
    $fullControl = [Security.AccessControl.FileSystemRights]::FullControl
    $operatorAccess = $false
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -notin $trustedSids) { throw 'A private ACL grants unexpected access.' }
        if ($rule.IdentityReference.Value -eq $operatorSid -and ($rule.FileSystemRights -band $fullControl) -eq $fullControl -and
            -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
            (-not $Directory -or (($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ContainerInherit) -and
                ($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit)))) { $operatorAccess = $true }
    }
    if (-not $operatorAccess) { throw 'Operator file control or private inheritance is missing.' }
}

function Assert-ProtectedAncestry([string]$Path) {
    $allowed = $trustedSids + 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
    $replacementRights = [Security.AccessControl.FileSystemRights]'Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
    $current = [IO.Path]::GetDirectoryName($Path)
    while ($current) {
        $acl = Get-Acl -LiteralPath $current
        if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed) { throw 'A protected ancestor has an unexpected owner.' }
        foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
            if ($rule.AccessControlType -eq 'Allow' -and -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
                ($rule.FileSystemRights -band $replacementRights) -and $rule.IdentityReference.Value -notin $allowed) {
                throw 'An untrusted principal can replace a protected ancestor.'
            }
        }
        $current = [IO.Path]::GetDirectoryName($current)
    }
}

function Read-BoundedFile([string]$Path, [int]$MaxBytes) {
    $stream = [IO.File]::Open($Path, 'Open', 'Read', 'Read')
    try {
        if ($stream.Length -lt 2 -or $stream.Length -gt $MaxBytes) { throw 'A file is outside the accepted size bound.' }
        $bytes = [byte[]]::new($stream.Length)
        $stream.ReadExactly($bytes)
        if ($stream.ReadByte() -ne -1) { throw 'A file changed during reading.' }
        return ,$bytes
    } finally { $stream.Dispose() }
}

function Read-PrivateJson([string]$Path, [int]$MaxBytes) {
    Assert-PrivatePath $Path
    $json = [Text.UTF8Encoding]::new($false, $true).GetString((Read-BoundedFile $Path $MaxBytes))
    $data = ConvertFrom-Json -InputObject $json -AsHashtable -DateKind String
    if ($data -isnot [Collections.IDictionary]) { throw 'A private JSON record has the wrong shape.' }
    return $data
}

function Write-NewSessionRecord([string]$Path, [Collections.IDictionary]$Record) {
    $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $Record -Depth 12 -Compress))
    $stream = [IO.File]::Open($Path, 'CreateNew', 'Write', 'None')
    try { $stream.Write($bytes); $stream.Flush($true) }
    finally { $stream.Dispose() }
    Assert-PrivatePath $Path
}

function Assert-PrivateRunnerFenceClear([string]$PrivateRoot) {
    if (Get-PresentItem (Join-Path $PrivateRoot 'operator-session-open.json')) {
        throw 'A prior protected runner session requires supervised recovery.'
    }
}

function Open-PrivateRunnerFence([string]$PrivateRoot, [Collections.IDictionary]$Start) {
    Assert-PrivateRunnerFenceClear $PrivateRoot
    Write-NewSessionRecord (Join-Path $PrivateRoot 'operator-session-open.json') ([ordered]@{
        scope = $Start.scope; session_id = $Start.session_id; tray_pid = $Start.tray_pid; server_pid = $Start.server_pid
        started_at = $Start.started_at; safe_to_stop = $false
    })
}

function Close-PrivateRunnerFence([string]$PrivateRoot, [string]$SessionRoot) {
    $fencePath = Join-Path $PrivateRoot 'operator-session-open.json'
    $opening = Read-PrivateJson $fencePath 4096
    $completed = Read-PrivateJson (Join-Path $SessionRoot 'session-evidence.json') 128KB
    if ($opening.safe_to_stop -isnot [bool] -or $opening.safe_to_stop -or $completed.safe_to_stop -isnot [bool] -or -not $completed.safe_to_stop) {
        throw 'The protected runner fence cannot close with uncertain evidence.'
    }
    foreach ($key in @('scope','session_id','tray_pid','server_pid','started_at')) {
        if ($opening[$key] -cne $completed[$key]) { throw 'The authorizing session does not match the protected runner fence.' }
    }
    # Keep the original open-session record as immutable audit evidence.
    $closed = Join-Path $SessionRoot 'session-coordination-closed.json'
    [IO.File]::Move($fencePath, $closed)
    Assert-PrivatePath $closed
}

function Get-InspectedTransition([string]$Path) {
    $bytes = Read-BoundedFile $Path 1MB
    $parseErrors = $null
    $ast = [Management.Automation.Language.Parser]::ParseInput([Text.UTF8Encoding]::new($false, $true).GetString($bytes), [ref]$null, [ref]$parseErrors)
    if ($parseErrors.Count) { throw 'Transition source failed parsing.' }
    return @{ hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant(); statements = $ast.EndBlock.Statements }
}

function Wait-PrivateRunnerExit($Process, [int]$TimeoutMs) {
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    while (($remaining = $TimeoutMs - $elapsed.ElapsedMilliseconds) -gt 0) {
        # Return control to the PowerShell pipeline between bounded OS waits.
        if ($Process.WaitForExit([int][Math]::Min(1000, $remaining))) { return $true }
    }
    return $false
}

function Invoke-PrivateRunner([string]$Root, [Collections.IDictionary]$Config, [string]$CiphertextPath, [string]$ScriptPath, [string]$Scope) {
    Assert-NoReparsePoints $node
    $cipherSize = [IO.FileInfo]::new($CiphertextPath).Length
    if (-not (Get-PresentItem $node) -or $cipherSize -le 64 -or $cipherSize -gt 4096) {
        throw 'The local client or encrypted credential is unavailable.'
    }
    $cipher = $null
    $secret = $null
    $process = $null
    $joined = $false
    try {
        $cipher = [IO.File]::ReadAllBytes($CiphertextPath)
        $secret = [Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
        if ($secret.Length -ne 64) { throw 'The decrypted credential size differs.' }
        $Config.acceptanceToken = [Text.Encoding]::ASCII.GetString($secret)
        if ($Config.acceptanceToken -cnotmatch '^[a-f0-9]{64}$') { throw 'The decrypted credential format differs.' }
        $start = [Diagnostics.ProcessStartInfo]::new($node)
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardInput = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $start.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
        $start.Environment.Clear()
        $start.Environment['SystemRoot'] = Split-Path -Parent ([Environment]::SystemDirectory)
        $start.ArgumentList.Add($ScriptPath)
        $start.ArgumentList.Add($Root)
        $process = [Diagnostics.Process]::Start($start)
        if (-not $process) { throw 'The local acceptance client failed to start.' }
        # Drain output to a discard sink. The child receives credentials only on
        # an anonymous stdin pipe and publishes its evidence to the private root.
        $stdout = $process.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
        $stderr = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        try { $process.StandardInput.WriteLine((ConvertTo-Json -InputObject $Config -Compress)); $process.StandardInput.Flush() }
        finally {
            $Config.Remove('acceptanceToken')
            $Config.Remove('bridgeToken')
            [Array]::Clear($secret)
        }
        $joined = Wait-PrivateRunnerExit $process (35 * 60 * 1000)
        if (-not $joined) { throw 'The client exceeded its session bound.' }
        $null = $stdout.GetAwaiter().GetResult()
        $null = $stderr.GetAwaiter().GetResult()
        if ($process.ExitCode -ne 0) { throw 'The client did not write a confirmed session result.' }
    } finally {
        if ($process) {
            try {
                if (-not $joined) {
                    # The child treats EOF as cancellation. If the launcher is
                    # killed outright, closing its anonymous pipe has the same effect.
                    try { $process.StandardInput.Close() } catch {}
                    try { $joined = Wait-PrivateRunnerExit $process (3 * 60 * 1000) } catch { $joined = $false }
                    if (-not $joined) {
                        Write-NewSessionRecord (Join-Path $Root 'session-client-exit-unconfirmed.json') ([ordered]@{
                            scope = $Scope; session_id = $Config.sessionId; safe_to_stop = $false
                            client_pid = $process.Id; observed_at = [DateTimeOffset]::UtcNow.ToString('O'); state = 'client_exit_unconfirmed'
                        })
                    }
                }
            } finally { $process.Dispose() }
        }
        if ($secret) { [Array]::Clear($secret) }
        if ($cipher) { [Array]::Clear($cipher) }
    }
}
