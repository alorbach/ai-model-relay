#requires -Version 7.5
[CmdletBinding()]
param([switch]$ClientsPaused, [string]$RunnerManifestSha256)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$private = 'C:\Users\AL\.ai-model-relay-runtime'
$receipt = Join-Path $private 'upgrade-build45-operator-fault-receipt'
$state = Join-Path $private 'state-build31-bd770a9ec7bf4820a7c5bd9492efa008'
$uri = 'http://127.0.0.1:8765'
$scope = 'operator-failure-session-v1'
$targetCommit = '417e483a9fa34f2cb5b3fdf56df1b8ec8f382e2c'
$docker = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
$dockerHash = '6c699720bb9523dedb9eb5d22a49951ea9210dbdb1314a3554029eee9be76896'
$node = 'C:\Program Files\nodejs\node.exe'
$images = @{
    BLENDER = 'sha256:ac1e018f1531f7b6f0c0c78940377b0891fac21c465edf498ebe0fea0e0df93e'
    ENCODE = 'sha256:b3b9a063784f3c61a1c101a124bffd4b63a65997a6187c1c507949b773d4c742'
    ASR = 'sha256:9050d09204aaab04163b536993e3c185049bd7237c62add51959d1c5e4095904'
    REMOTION = 'sha256:90103e6dcd76f1540bc29df037e66cf28bdff97e2bd6556446a405b5dcbd60c3'
}

function Assert-RunnerBootstrapPath([string]$Path, [switch]$Directory, [switch]$ProtectAncestry) {
    $current = [IO.Path]::GetFullPath($Path)
    while ($current) {
        if ((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'A protected runner path traverses a reparse point.'
        }
        $current = [IO.Path]::GetDirectoryName($current)
    }
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSIsContainer -ne $Directory.IsPresent -or (-not $Directory -and $item.LinkType -eq 'HardLink')) {
        throw 'A protected runner path does not identify a regular file or directory.'
    }
    $acl = Get-Acl -LiteralPath $Path
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trustedSids) {
        throw 'A protected runner path has an unexpected owner.'
    }
    $operatorAccess = $false
    $fullControl = [Security.AccessControl.FileSystemRights]::FullControl
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -notin $trustedSids) {
            throw 'A protected runner ACL grants unexpected access.'
        }
        if ($rule.IdentityReference.Value -eq $operatorSid -and ($rule.FileSystemRights -band $fullControl) -eq $fullControl -and
            -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
            (-not $Directory -or (($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ContainerInherit) -and
                ($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit)))) { $operatorAccess = $true }
    }
    if (-not $operatorAccess) { throw 'Operator file control or private inheritance is missing.' }
    if ($ProtectAncestry) {
        $allowed = $trustedSids + 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
        $replacementRights = [Security.AccessControl.FileSystemRights]'Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
        $parent = [IO.Path]::GetDirectoryName($Path)
        while ($parent) {
            $ancestor = Get-Acl -LiteralPath $parent
            if ($ancestor.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed) {
                throw 'A runner ancestor has an unexpected owner.'
            }
            foreach ($rule in $ancestor.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
                if ($rule.AccessControlType -eq 'Allow' -and -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
                    ($rule.FileSystemRights -band $replacementRights) -and $rule.IdentityReference.Value -notin $allowed) {
                    throw 'An untrusted principal can replace a protected runner ancestor.'
                }
            }
            $parent = [IO.Path]::GetDirectoryName($parent)
        }
    }
}

function Read-RunnerBootstrapBytes([string]$Path, [int]$MaximumBytes) {
    $stream = [IO.File]::Open($Path, 'Open', 'Read', 'Read')
    try {
        if ($stream.Length -lt 2 -or $stream.Length -gt $MaximumBytes) { throw 'A runner source file is outside the accepted bound.' }
        $bytes = [byte[]]::new($stream.Length)
        $stream.ReadExactly($bytes)
        if ($stream.ReadByte() -ne -1) { throw 'A runner source file changed during reading.' }
        return ,$bytes
    } finally { $stream.Dispose() }
}

function Read-PinnedRunnerBytes([string]$Path, [string]$ExpectedHash, [int]$MaximumBytes) {
    if ($ExpectedHash -cnotmatch '^[a-f0-9]{64}$') { throw 'The reviewed runner source pin is missing.' }
    $bytes = Read-RunnerBootstrapBytes $Path $MaximumBytes
    if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant() -cne $ExpectedHash) {
        throw 'A runner source file differs from its reviewed pin.'
    }
    return ,$bytes
}

function Read-RunnerBootstrapJson([string]$Path, [int]$MaximumBytes) {
    Assert-RunnerBootstrapPath $Path
    $text = [Text.UTF8Encoding]::new($false, $true).GetString((Read-RunnerBootstrapBytes $Path $MaximumBytes))
    $value = ConvertFrom-Json -InputObject $text -AsHashtable -DateKind String
    if ($value -isnot [Collections.IDictionary]) { throw 'A protected bootstrap record has the wrong shape.' }
    return $value
}

function Assert-RunnerSourcePin([Collections.IDictionary]$Pin, [Collections.IDictionary]$Before, [string]$Root, [string]$RequestedHash) {
    if ($Pin.Count -ne 5 -or @($Pin.Values | Where-Object { $_ -isnot [string] }).Count -or
        $Pin.scope -cne 'operator-build45-runner-source-pin-v1' -or $Pin.runner_root -cne $Root -or
        $Pin.manifest_sha256 -cnotmatch '^[a-f0-9]{64}$' -or ($RequestedHash -and $Pin.manifest_sha256 -cne $RequestedHash) -or
        $Pin.transition_sha256 -cnotmatch '^[a-f0-9]{64}$' -or $Pin.transition_sha256 -cne $Before.script_sha256 -or
        $Pin.target_manifest_sha256 -cnotmatch '^[a-f0-9]{64}$' -or $Pin.target_manifest_sha256 -cne $Before.target_manifest_sha256) {
        throw 'The protected runner review pin does not match this activation.'
    }
}

function Assert-RunnerSourceInventory([string]$Root, [Collections.IDictionary]$Files, [string]$ManifestHash) {
    if ($Files.Count -lt 5 -or $Files.Count -gt 512) { throw 'The runner source inventory has an unexpected size.' }
    foreach ($key in $Files.Keys) {
        if ($key -cnotmatch '^(?:package\.json|(?:\.build|scripts|src|test)/[A-Za-z0-9_./-]+)$' -or
            @($key.Split('/') | Where-Object { $_ -in @('', '.', '..') }).Count -or $Files[$key] -isnot [string] -or
            $Files[$key] -cnotmatch '^[a-f0-9]{64}$') {
            throw 'The reviewed runner inventory contains an invalid entry.'
        }
    }
    foreach ($required in @('scripts/run-build45-upscale-failure-acceptance.ps1','scripts/build45-upscale-failure-acceptance.js',
        'scripts/upscale-operator-runner-common.ps1','.build/activation-build45-reviewed.ps1')) {
        if (-not $Files.Contains($required)) { throw 'A required runner file is not pinned.' }
    }
    $manifestPath = Join-Path $Root 'runner-manifest.json'
    Assert-RunnerBootstrapPath $Root -Directory -ProtectAncestry
    Assert-RunnerBootstrapPath $manifestPath
    $null = Read-PinnedRunnerBytes $manifestPath $ManifestHash 256KB
    $visited = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $pending = [Collections.Generic.Queue[string]]::new()
    $pending.Enqueue($Root)
    [long]$items = 0
    while ($pending.Count) {
        foreach ($entry in Get-ChildItem -LiteralPath ($pending.Dequeue()) -Force) {
            if (++$items -gt 1024) { throw 'The runner tree exceeds its reviewed size.' }
            Assert-RunnerBootstrapPath $entry.FullName -Directory:$entry.PSIsContainer
            if ($entry.PSIsContainer) { $pending.Enqueue($entry.FullName); continue }
            $relative = [IO.Path]::GetRelativePath($Root, $entry.FullName).Replace('\', '/')
            if ($relative -ceq 'runner-manifest.json') { continue }
            if (-not $Files.Contains($relative) -or -not $visited.Add($relative) -or
                (Get-FileHash -LiteralPath $entry.FullName -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Files[$relative]) {
                throw 'An unexpected or changed runner source file exists.'
            }
        }
    }
    if ($visited.Count -ne $Files.Count) { throw 'The reviewed runner source inventory is incomplete.' }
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
    $runnerRoot = [IO.Path]::GetDirectoryName($PSScriptRoot)
    if ([IO.Path]::GetDirectoryName($runnerRoot) -cne $private -or [IO.Path]::GetFileName($runnerRoot) -cnotmatch '^operator-build45-runner-[a-f0-9]{32}$' -or
        $PSScriptRoot -cne (Join-Path $runnerRoot 'scripts')) {
        throw 'Run this client only from the reviewed private Build45 runner bundle.'
    }
    Assert-RunnerBootstrapPath $private -Directory -ProtectAncestry
    Assert-RunnerBootstrapPath $receipt -Directory
    Assert-RunnerBootstrapPath $runnerRoot -Directory -ProtectAncestry
    $before = Read-RunnerBootstrapJson (Join-Path $receipt 'before-upgrade.json') 16KB
    $pin = Read-RunnerBootstrapJson (Join-Path $receipt 'runner-source-reviewed.json') 4096
    Assert-RunnerSourcePin $pin $before $runnerRoot $RunnerManifestSha256
    $strictUtf8 = [Text.UTF8Encoding]::new($false, $true)
    $manifestPath = Join-Path $runnerRoot 'runner-manifest.json'
    Assert-RunnerBootstrapPath $manifestPath
    $manifestBytes = Read-PinnedRunnerBytes $manifestPath $pin.manifest_sha256 256KB
    $runnerManifest = ConvertFrom-Json -InputObject ($strictUtf8.GetString($manifestBytes)) -AsHashtable
    if ($runnerManifest -isnot [Collections.IDictionary] -or $runnerManifest.Count -ne 2 -or
        $runnerManifest.scope -cne 'operator-build45-runner-source-v1' -or $runnerManifest.files -isnot [Collections.IDictionary]) {
        throw 'The reviewed runner manifest has an unexpected shape.'
    }
    Assert-RunnerSourceInventory $runnerRoot $runnerManifest.files $pin.manifest_sha256
    $commonPath = 'scripts/upscale-operator-runner-common.ps1'
    $commonFile = Join-Path $runnerRoot $commonPath
    Assert-RunnerBootstrapPath $commonFile
    $commonBytes = Read-PinnedRunnerBytes $commonFile $runnerManifest.files[$commonPath] 128KB
    # Import exact pinned bytes only after both trust anchors and the full tree have been verified.
    . ([scriptblock]::Create($strictUtf8.GetString($commonBytes)))
    Assert-PrivateRunnerFenceClear $private

    $transition = Get-InspectedTransition (Join-Path $PSScriptRoot '../.build/activation-build45-reviewed.ps1')
    if ($before.script_sha256 -cne $transition.hash -or $before.target_manifest_sha256 -cnotmatch '^[a-f0-9]{64}$') {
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
        'Get-OperatorFaultAuthorizedRoots', 'Assert-AuthorizedOperatorStoreContent', 'Assert-OperatorExactRootFiles', 'Assert-OperatorEnvelope',
        'Assert-OperatorFaultStoreContent', 'Assert-OperatorFaultSessionFinalEvidence', 'Compare-OperatorStoresWithAuthorizedAdditions'
    )
    foreach ($name in $helpers) {
        $definition = @($transition.statements | Where-Object { $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq $name })
        if ($definition.Count -ne 1) { throw 'A required transition helper could not be resolved.' }
        . ([scriptblock]::Create($definition[0].Extent.Text))
    }
    $ready = Read-PrivateJson (Join-Path $receipt 'operator-fault-service-ready.json') 16KB
    $credential = Read-PrivateJson (Join-Path $receipt 'credential-provisioned.json') 4096
    if ($ready.mode -cne 'operator_fault' -or $ready.service_ready -cne $true -or $ready.completed_upload_verified -cne $true -or
        $ready.e2e_test_success_asserted -cne $false -or $ready.public_serving_evidence_asserted -cne $false -or
        $ready.manifest_sha256 -cne $before.target_manifest_sha256 -or
        $ready.tray_pid -isnot [long] -or $ready.server_pid -isnot [long] -or
        $ready.tray_pid -le 0 -or $ready.tray_pid -gt [int]::MaxValue -or $ready.server_pid -le 0 -or $ready.server_pid -gt [int]::MaxValue -or
        $credential.scheme -cne 'DPAPI_CurrentUser' -or $credential.plaintext_in_receipt -cne $false) {
        throw 'The activation receipt differs from the reviewed operator-test target.'
    }
    $match = [regex]::Match([IO.Path]::GetFileName([string]$before.credential_directory), '^operator-failure-credential-([a-f0-9]{32})$')
    $sessionId = $match.Groups[1].Value
    $root = Join-Path $private "operator-failure-credential-$sessionId"
    $build44ExitReceipt = Join-Path $private 'deactivate-build44-operator-e2e-receipt'
    Assert-PrivatePath $build44ExitReceipt -Directory
    $build44Exit = Read-PrivateJson (Join-Path $build44ExitReceipt 'before-deactivation.json') 16KB
    $videoRoot = [string]$before.video_root
    $cipherPath = Join-Path $root 'video-token.dpapi'
    if (-not $match.Success -or $before.credential_directory -cne $root -or $build44Exit.video_root -cne $videoRoot -or
        [IO.Path]::GetDirectoryName($videoRoot) -cne $private -or [IO.Path]::GetFileName($videoRoot) -cnotmatch '^operator-video-build44-[a-f0-9]{32}$' -or
        $credential.ciphertext_path -cne $cipherPath) {
        throw 'The protected credential and fixture store are not part of this session.'
    }
    Assert-PrivatePath $root -Directory
    Assert-PrivatePath $cipherPath
    foreach ($name in @('session-started.json', 'session-evidence.json', 'session-result.pending.json', 'session-evidence.pending.json',
        'session-client-exit-unconfirmed.json', 'session-coordination-closed.json', 'image-cancellation-report.json', 'video-fault-report.json')) {
        if (Get-PresentItem (Join-Path $root $name)) { throw 'A prior attempt exists; supervised inspection is required.' }
    }
    $stores = [ordered]@{
        uploads = Join-Path $private 'uploads-build31-bd770a9ec7bf4820a7c5bd9492efa008'
        BLENDER = Join-Path $private 'blender-artifacts-build31-bd770a9ec7bf4820a7c5bd9492efa008'
        ENCODE = Join-Path $private 'encode-artifacts-build31-bd770a9ec7bf4820a7c5bd9492efa008'
        ASR = Join-Path $private 'asr-artifacts-build31-bd770a9ec7bf4820a7c5bd9492efa008'
        UPSCALE = $videoRoot
    }
    $bundleRoot = [string]$ready.bundle_root
    if ([IO.Path]::GetDirectoryName($bundleRoot) -cne $private -or [IO.Path]::GetFileName($bundleRoot) -cnotmatch '^build45-staging-[a-f0-9]{32}$') {
        throw 'The service receipt does not identify a protected Build45 package.'
    }
    $bundle = @{ Root = $bundleRoot }
    Assert-PrivatePath $bundle.Root -Directory
    $manifestPath = Join-Path $bundle.Root 'verified-bundle-manifest.json'
    $manifest = Read-PrivateJson $manifestPath 2MB
    if ((Get-FileSha256 $manifestPath) -cne $before.target_manifest_sha256 -or $manifest.build -ne 45 -or $manifest.source_commit -cne $targetCommit) {
        throw 'The target manifest or source commit differs.'
    }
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
        scope = $scope; session_id = $sessionId; tray_pid = $ready.tray_pid; server_pid = $ready.server_pid
        relay_port = 8765; started_at = $started.ToString('O'); serving_evidence = $false; coordinator_single_session = $true
    }
    $startPath = Join-Path $root 'session-started.json'
    Write-NewSessionRecord $startPath $startRecord
    Open-PrivateRunnerFence $private $startRecord
    Invoke-PrivateRunner $root @{
        port = 8765; sessionId = $sessionId; trayPid = $ready.tray_pid; serverPid = $ready.server_pid; origin = $owner.Origin; bridgeToken = $owner.Token
    } $cipherPath (Join-Path $PSScriptRoot 'build45-upscale-failure-acceptance.js') $scope

    $pending = Join-Path $root 'session-result.pending.json'
    $imageReportPath = Join-Path $root 'image-cancellation-report.json'
    $videoReportPath = Join-Path $root 'video-fault-report.json'
    $recordedStart = Read-PrivateJson $startPath 128KB
    $result = Read-PrivateJson $pending 128KB
    $image = Read-PrivateJson $imageReportPath 128KB
    $video = Read-PrivateJson $videoReportPath 128KB
    foreach ($key in @('scope','session_id','tray_pid','server_pid','relay_port','serving_evidence','coordinator_single_session')) {
        if ($result[$key] -cne $startRecord[$key]) { throw 'The client result does not match the protected session.' }
    }
    $clientStarted = [DateTimeOffset]::Parse($result.started_at, [Globalization.CultureInfo]::InvariantCulture)
    $clientCompleted = [DateTimeOffset]::Parse($result.completed_at, [Globalization.CultureInfo]::InvariantCulture)
    $imageHash = Get-FileSha256 $imageReportPath
    $videoHash = Get-FileSha256 $videoReportPath
    if ($clientStarted -lt $started.AddMilliseconds(-1) -or $clientCompleted -lt $clientStarted -or $clientCompleted -gt [DateTimeOffset]::UtcNow -or
        $result.safe_to_stop -isnot [bool] -or $result.state -cnotin @('passed','incomplete') -or
        $result.image_report_sha256 -cne $imageHash -or $result.video_report_sha256 -cne $videoHash) {
        throw 'The client evidence link or time window is incomplete.'
    }
    $result.started_at = $startRecord.started_at

    if ($result.safe_to_stop) {
        $null = Assert-OperatorFaultSessionFinalEvidence $recordedStart $result $image $video $imageHash $videoHash $sessionId $ready.tray_pid $ready.server_pid $trayStarted ([DateTimeOffset]::UtcNow)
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
            $allowed = Get-OperatorFaultAuthorizedRoots $video $metadata.uploads $metadata.UPSCALE $originHash $principalHash $videoOwnerHash
            Assert-OperatorFaultStoreContent $inventory $metadata $allowed $video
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
    Close-PrivateRunnerFence $private $root
    if ($result.state -ne 'passed') {
        Write-Output 'Operator fault acceptance was incomplete. A protected session record confirms cleanup.'
        exit 1
    }
    Write-Output 'Operator fault acceptance and cleanup were recorded in the protected session.'
} catch {
    [Console]::Error.WriteLine('Build45 fault acceptance did not complete. Keep clients paused and inspect the protected session records.')
    exit 1
} finally {
    if ($held) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
}
