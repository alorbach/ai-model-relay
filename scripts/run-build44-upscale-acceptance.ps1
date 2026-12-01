#requires -Version 7.5
[CmdletBinding()]
param([switch]$ClientsPaused)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$private = 'C:\Users\AL\.ai-model-relay-runtime'
$receipt = Join-Path $private 'upgrade-build44-operator-e2e-receipt'
$state = Join-Path $private 'state-build31-bd770a9ec7bf4820a7c5bd9492efa008'
$uri = 'http://127.0.0.1:8765'
$docker = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
$dockerHash = '6c699720bb9523dedb9eb5d22a49951ea9210dbdb1314a3554029eee9be76896'
$node = 'C:\Program Files\nodejs\node.exe'
$images = @{
    BLENDER = 'sha256:ac1e018f1531f7b6f0c0c78940377b0891fac21c465edf498ebe0fea0e0df93e'
    ENCODE = 'sha256:b3b9a063784f3c61a1c101a124bffd4b63a65997a6187c1c507949b773d4c742'
    ASR = 'sha256:9050d09204aaab04163b536993e3c185049bd7237c62add51959d1c5e4095904'
    REMOTION = 'sha256:90103e6dcd76f1540bc29df037e66cf28bdff97e2bd6556446a405b5dcbd60c3'
}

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

function Invoke-PrivateRunner([string]$Root, [Collections.IDictionary]$Config, [string]$CiphertextPath) {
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
        $start.ArgumentList.Add((Join-Path $PSScriptRoot 'build44-upscale-acceptance.js'))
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
                            scope = 'operator-e2e-session-v1'; session_id = $Config.sessionId; safe_to_stop = $false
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

$mutex = $null
$held = $false
try {
    if (-not $IsWindows -or [Environment]::MachineName -ine 'WIN11AL' -or -not $ClientsPaused) {
        throw 'This operation requires the verified Windows host and paused external clients.'
    }
    $operatorSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trustedSids = @($operatorSid, 'S-1-5-18', 'S-1-5-32-544')
    $mutex = [Threading.Mutex]::new($false, 'Global\AIModelRelay-ProtectedUpgrade')
    try { $held = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $held = $true; throw 'Previous protected work did not finish.' }
    if (-not $held) { throw 'Protected work is already in progress.' }

    Assert-PrivatePath $private -Directory
    Assert-ProtectedAncestry $private
    Assert-PrivatePath $receipt -Directory
    $before = Read-PrivateJson (Join-Path $receipt 'before-upgrade.json') 16KB
    $transition = Get-InspectedTransition (Join-Path $PSScriptRoot '../.build/activation-build44-integration-draft.ps1')
    if ($before.script_sha256 -cne $transition.hash -or $before.target_manifest_sha256 -cne 'edccf740de87e2956c9947b80bac8af98c17a9c52ede07ed4fc7f7b281c8107e') {
        throw 'The activation source or package differs from the protected receipt.'
    }
    # Import only the reviewed helper definitions. The transition entry point,
    # including its own activation and deactivation guards, is never executed.
    $helpers = @(
        'Get-FileSha256', 'Get-TextSha256', 'Read-StateHashes', 'Assert-StateHashes', 'Get-PairingSet',
        'Find-UploadWitness', 'Confirm-UploadWitness', 'Assert-WitnessHorizon',
        'Assert-ReleasedWorker', 'Assert-NoTransientStoreEntry', 'Test-RelayStore', 'Read-OwnerLock', 'Get-OwnerLocks',
        'Invoke-DockerRead', 'Assert-DockerPins', 'Assert-DockerQuiescent', 'Assert-OperatorPinnedImages',
        'Get-RelaySockets', 'New-LoopbackHttpClient', 'Get-LoopbackJson', 'Assert-LocalStatus', 'Get-VerifiedStorageBudget',
        'Test-ProcessStartTime', 'Get-ProcessInventory', 'Test-RelayIdentity', 'Test-SameProcess', 'Get-IdleSockets',
        'Get-FamilyMembers', 'Get-RelayFamily', 'Assert-SameRelay', 'Get-StoreInventory', 'Test-BatchMapKey',
        'Compare-StoreInventoryWithExpiry', 'Compare-OperatorStoreInventoryWithExpiry', 'Get-OperatorAddedMetadata',
        'Get-OperatorAuthorizedRoots', 'Assert-OperatorExactRootFiles', 'Assert-OperatorEnvelope',
        'Assert-AuthorizedOperatorStoreContent', 'Assert-OperatorSessionFinalEvidence', 'Compare-OperatorStoresWithAuthorizedAdditions'
    )
    foreach ($name in $helpers) {
        $definition = @($transition.statements | Where-Object { $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq $name })
        if ($definition.Count -ne 1) { throw 'A required transition helper could not be resolved.' }
        . ([scriptblock]::Create($definition[0].Extent.Text))
    }
    $ready = Read-PrivateJson (Join-Path $receipt 'operator-test-service-ready.json') 16KB
    $credential = Read-PrivateJson (Join-Path $receipt 'credential-provisioned.json') 4096
    if ($ready.mode -cne 'operator_e2e' -or $ready.service_ready -cne $true -or $ready.completed_upload_verified -cne $true -or
        $ready.e2e_test_success_asserted -cne $false -or $ready.public_serving_evidence_asserted -cne $false -or
        $ready.tray_pid -isnot [long] -or $ready.server_pid -isnot [long] -or
        $ready.tray_pid -le 0 -or $ready.tray_pid -gt [int]::MaxValue -or $ready.server_pid -le 0 -or $ready.server_pid -gt [int]::MaxValue -or
        $credential.scheme -cne 'DPAPI_CurrentUser' -or $credential.plaintext_in_receipt -cne $false) {
        throw 'The activation receipt differs from the reviewed operator-test target.'
    }
    $match = [regex]::Match([IO.Path]::GetFileName([string]$before.credential_directory), '^operator-video-credential-([a-f0-9]{32})$')
    $sessionId = $match.Groups[1].Value
    $root = Join-Path $private "operator-video-credential-$sessionId"
    $videoRoot = Join-Path $private "operator-video-build44-$sessionId"
    $cipherPath = Join-Path $root 'video-token.dpapi'
    if (-not $match.Success -or $before.credential_directory -cne $root -or $before.video_root -cne $videoRoot -or $credential.ciphertext_path -cne $cipherPath) {
        throw 'The protected credential and fixture store are not part of this session.'
    }
    Assert-PrivatePath $root -Directory
    Assert-PrivatePath $cipherPath
    foreach ($name in @('session-started.json', 'session-evidence.json', 'session-result.pending.json', 'session-evidence.pending.json',
        'session-client-exit-unconfirmed.json', 'video-report.json')) {
        if (Get-PresentItem (Join-Path $root $name)) { throw 'A prior attempt exists; supervised inspection is required.' }
    }
    $stores = [ordered]@{
        uploads = Join-Path $private 'uploads-build31-bd770a9ec7bf4820a7c5bd9492efa008'
        BLENDER = Join-Path $private 'blender-artifacts-build31-bd770a9ec7bf4820a7c5bd9492efa008'
        ENCODE = Join-Path $private 'encode-artifacts-build31-bd770a9ec7bf4820a7c5bd9492efa008'
        ASR = Join-Path $private 'asr-artifacts-build31-bd770a9ec7bf4820a7c5bd9492efa008'
        UPSCALE = $videoRoot
    }
    $bundle = @{ Root = Join-Path $private 'build44-staging-cf3bd64c21a5499aac5a532b09661628' }
    Assert-PrivatePath $bundle.Root -Directory
    $manifestPath = Join-Path $bundle.Root 'verified-bundle-manifest.json'
    $manifest = Read-PrivateJson $manifestPath 2MB
    if ((Get-FileSha256 $manifestPath) -cne $before.target_manifest_sha256) { throw 'The target manifest changed.' }
    foreach ($file in @('AI Model Relay.exe', 'resources/app.asar')) {
        $filePath = Join-Path $bundle.Root $file
        Assert-PrivatePath $filePath
        if ((Get-FileSha256 $filePath) -cne $manifest.files[$file].sha256) { throw 'The target package changed.' }
    }
    $trayStarted = [DateTimeOffset]::ParseExact($ready.tray_started, 'O', [Globalization.CultureInfo]::InvariantCulture)
    $family = Get-RelayFamily ([int]$ready.tray_pid) $trayStarted.UtcDateTime
    if ($family.Server.ProcessId -ne $ready.server_pid) { throw 'The operator listener changed.' }
    Assert-StateHashes $before.state_sha256
    $pairings = Get-PairingSet
    Assert-StateHashes $before.state_sha256
    $owner = $pairings.Owners[$before.upload_sample.owner]
    if (-not $owner) { throw 'The original saved pairing could not be bound to the fixture session.' }
    $baseline = Read-PrivateJson (Join-Path $receipt 'store-inventory.json') 32MB
    $expiry = Read-PrivateJson (Join-Path $receipt 'expiry-evidence.json') 1MB
    $observed = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $null = Compare-OperatorStoreInventoryWithExpiry $baseline (Get-StoreInventory) $expiry $observed
    $locks = Get-OwnerLocks $family.Server
    if (-not $locks.Contains('uploads')) { throw 'The upload storage lock is not attributable to the server.' }
    Assert-LocalStatus $pairings
    if ((Get-VerifiedStorageBudget $pairings) -ne $before.shared_storage_budget_bytes) { throw 'The shared storage budget changed.' }
    $witness = Find-UploadWitness $pairings -MinimumRemainingMinutes 40 -ExpectedId $before.upload_sample.id
    Assert-WitnessHorizon $witness 40
    foreach ($key in @('id','owner','created_at','expires_at','size','sha256')) {
        if ($witness[$key] -cne $before.upload_sample[$key]) { throw 'The existing upload witness changed.' }
    }
    Confirm-UploadWitness $witness $pairings
    Assert-DockerPins
    Assert-DockerQuiescent
    Assert-OperatorPinnedImages
    Assert-SameRelay $family (Get-RelayFamily $family.Tray.ProcessId $family.Tray.CreationDate $family.ObservedHelpers)

    $started = [DateTimeOffset]::UtcNow
    $startRecord = [ordered]@{
        scope = 'operator-e2e-session-v1'; session_id = $sessionId; tray_pid = $ready.tray_pid; server_pid = $ready.server_pid
        relay_port = 8765; started_at = $started.ToString('O'); serving_evidence = $false; coordinator_single_session = $true
    }
    $startPath = Join-Path $root 'session-started.json'
    Write-NewSessionRecord $startPath $startRecord
    Invoke-PrivateRunner $root @{
        port = 8765; sessionId = $sessionId; trayPid = $ready.tray_pid; serverPid = $ready.server_pid; origin = $owner.Origin; bridgeToken = $owner.Token
    } $cipherPath

    $pending = Join-Path $root 'session-result.pending.json'
    $videoReportPath = Join-Path $root 'video-report.json'
    $recordedStart = Read-PrivateJson $startPath 128KB
    $result = Read-PrivateJson $pending 128KB
    $video = Read-PrivateJson $videoReportPath 128KB
    foreach ($key in @('scope','session_id','tray_pid','server_pid','relay_port','serving_evidence','coordinator_single_session')) {
        if ($result[$key] -cne $startRecord[$key]) { throw 'The client result does not match the protected session.' }
    }
    $clientStarted = [DateTimeOffset]::Parse($result.started_at, [Globalization.CultureInfo]::InvariantCulture)
    $clientCompleted = [DateTimeOffset]::Parse($result.completed_at, [Globalization.CultureInfo]::InvariantCulture)
    $videoHash = Get-FileSha256 $videoReportPath
    if ($clientStarted -lt $started.AddMilliseconds(-1) -or $clientCompleted -lt $clientStarted -or $clientCompleted -gt [DateTimeOffset]::UtcNow -or
        $result.safe_to_stop -isnot [bool] -or $result.state -cnotin @('passed','incomplete') -or
        $result.video_report_sha256 -cne $videoHash) { throw 'The client evidence link or time window is incomplete.' }
    $result.started_at = $startRecord.started_at

    if ($result.safe_to_stop) {
        $null = Assert-OperatorSessionFinalEvidence $recordedStart $result $video $videoHash $sessionId $ready.tray_pid $ready.server_pid $trayStarted ([DateTimeOffset]::UtcNow)
        try {
            $current = Get-RelayFamily $family.Tray.ProcessId $family.Tray.CreationDate $family.ObservedHelpers
            Assert-SameRelay $family $current
            Assert-StateHashes $before.state_sha256
            # Video admission lazily opens the shared ledger. Any new store
            # lock must belong to this exact server; existing locks must match.
            $currentLocks = Get-OwnerLocks $current.Server
            foreach ($key in $locks.Keys) {
                if (-not $currentLocks.Contains($key) -or $currentLocks[$key] -cne $locks[$key]) { throw 'A storage lock changed.' }
            }
            if (@($video.cases | Where-Object { $_.Contains('job_id') }).Count -and -not $currentLocks.Contains('UPSCALE')) {
                throw 'The video store lock is unverified.'
            }
            Assert-LocalStatus $pairings
            $null = Get-VerifiedStorageBudget $pairings -QuiescenceOnly
            Confirm-UploadWitness $witness $pairings
            Assert-DockerQuiescent
            Assert-OperatorPinnedImages
            $observed = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            $inventory = Get-StoreInventory
            $metadata = Get-OperatorAddedMetadata $baseline $inventory
            $originHash = Get-TextSha256 $owner.Origin
            $tokenHash = Get-TextSha256 $owner.Token
            $principalHash = Get-TextSha256 ('pairing:' + $tokenHash)
            $videoOwnerHash = Get-TextSha256 (Get-TextSha256 ($owner.Origin + "`n" + $tokenHash))
            $allowed = Get-OperatorAuthorizedRoots $video $metadata.uploads $metadata.UPSCALE $originHash $principalHash $videoOwnerHash
            Assert-AuthorizedOperatorStoreContent $inventory $metadata $allowed $video
            $null = Compare-OperatorStoresWithAuthorizedAdditions $baseline $inventory $expiry $allowed $observed
            Assert-SameRelay $current (Get-RelayFamily $current.Tray.ProcessId $current.Tray.CreationDate $current.ObservedHelpers)
        } catch {
            $result.safe_to_stop = $false
            $result.state = 'incomplete'
            $result.failure = 'acceptance_postcheck_unverified'
        }
    }
    $stagedEvidence = Join-Path $root 'session-evidence.pending.json'
    Write-NewSessionRecord $stagedEvidence $result
    $final = Join-Path $root 'session-evidence.json'
    [IO.File]::Move($stagedEvidence, $final)
    Assert-PrivatePath $final
    if (-not $result.safe_to_stop) { throw 'The session requires supervised recovery.' }
    if ($result.state -ne 'passed') {
        Write-Output 'Fixture acceptance was incomplete. A protected session record confirms cleanup.'
        exit 1
    }
    Write-Output 'Fixture acceptance and cleanup were recorded in the protected session.'
} catch {
    [Console]::Error.WriteLine('Build44 fixture acceptance did not complete. Keep clients paused and inspect the protected session records.')
    exit 1
} finally {
    if ($held) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
}
