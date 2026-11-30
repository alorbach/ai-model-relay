#requires -Version 7.0
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$repository = Split-Path -Parent $PSScriptRoot
$scriptPath = Join-Path $repository 'docs\operations-snapshots\win11al-build31\activate-protected-build31.ps1.txt'
$errors=$null; $tokens=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($scriptPath,[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'Activation draft parser errors.'}
foreach($name in @('Assert-NoLinks','Get-StreamHash','Read-Exact','Get-StateSnapshot','Assert-SnapshotStable','Write-StateSnapshot','Assert-StateQuiescent','Get-ChildSettings','Assert-Bundle','Get-UsablePairing','Enter-ActivationMutex','Get-ActivationFailureMessage')){
    $definition=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name},$true)
    if(-not $definition){throw "Missing tested helper $name"}
    Invoke-Expression $definition.Extent.Text
}
function Assert-PrivateAcl { param([string]$Path,[switch]$RequireInheritance) }
function Test-UnpackedIntegrity { param([string]$BundleRoot,[hashtable]$Manifest) }
function Assert-Rejected([scriptblock]$Operation){$rejected=$false;try{&$Operation}catch{$rejected=$true};if(-not $rejected){throw 'Expected rejection did not occur.'}}
function Assert-Equal($Actual,$Expected){if($Actual -cne $Expected){throw 'Fixture assertion failed.'}}
function Assert-FixturePath([string]$Path) {
    $resolved = [IO.Path]::GetFullPath($Path)
    $root = [IO.Path]::GetFullPath((Join-Path $repository '.build'))
    if (-not $resolved.StartsWith($root + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Unsafe fixture path outside repository .build.'
    }
    # Check every existing ancestor, including .build and the repository itself.
    # This also works before the fixture/root directory exists.
    Assert-NoLinks $resolved
    return $resolved
}
# An in-memory .NET fake throws the same typed exception as WaitOne on abandonment.
# Verify ownership reaches caller before failure, so its finally releases it.
Add-Type -TypeDefinition @'
public class ActivationAbandonedMutexFixture {
    public bool Released;
    public bool WaitOne(int timeout) { throw new System.Threading.AbandonedMutexException(); }
    public void ReleaseMutex() { Released = true; }
}
'@
$fakeMutex=[ActivationAbandonedMutexFixture]::new()
$ownsFixtureMutex=$false
$abandonedRejected=$false
try { Enter-ActivationMutex $fakeMutex ([ref]$ownsFixtureMutex) }
catch { $abandonedRejected=$true }
finally { if($ownsFixtureMutex){$fakeMutex.ReleaseMutex()} }
Assert-Equal $abandonedRejected $true
Assert-Equal $ownsFixtureMutex $true
Assert-Equal $fakeMutex.Released $true
$validToken='A'*43
$validPairing=Get-UsablePairing @{pairings=@{'https://fixture.invalid'=@{token=$validToken}}}
Assert-Equal $validPairing.token $validToken
foreach($invalidToken in @('short',('A'*42+'B'),("A"*42+"`n"),('A'*5000),(' '+$validToken),($validToken+' '))){
    $rejectedPairing=Get-UsablePairing @{pairings=@{'https://fixture.invalid'=@{token=$invalidToken}}}
    if($null -ne $rejectedPairing){throw 'Unsafe token accepted.'}
}
if($null -ne (Get-UsablePairing @{pairings=@{'https://name:password@fixture.invalid'=@{token=$validToken}}})){throw 'Credential-bearing origin accepted.'}
$sensitiveFailure='X-Alorbach-Bridge-Token: should-never-appear'
try{throw $sensitiveFailure}catch{$redacted=Get-ActivationFailureMessage}
if($redacted.Contains('should-never-appear')){throw 'Failure message leaked exception contents.'}
$draftText=[IO.File]::ReadAllText($scriptPath)
if($draftText.Contains('$_.Exception.Message')){throw 'Raw exception interpolation remains.'}
if(-not $draftText.Contains('uploads-build31-$activationId')){throw 'Fresh activation upload root is missing.'}
if(-not $draftText.Contains('A separate real upload smoke test is still required.')){throw 'Startup overclaims upload validation.'}
$fixture=Join-Path $repository ('.build\activation-test-'+[Guid]::NewGuid().ToString('N'))
$fixture=Assert-FixturePath $fixture
if(Test-Path -LiteralPath $fixture){throw 'Fixture directory must be new.'}
$null=[IO.Directory]::CreateDirectory($fixture)
$null=Assert-FixturePath $fixture
$snapshots=@()
try{
    Assert-Rejected { Assert-FixturePath (Join-Path $repository 'outside-build-fixture') }
    # Simulate .build being a junction without requiring link-creation rights.
    # Use the real ancestor walker and real Get-Item for every other ancestor.
    & {
        $mockLinkedRoot=[IO.Path]::GetFullPath((Join-Path $repository '.build'))
        function Get-Item {
            param([string]$LiteralPath,[switch]$Force)
            if([IO.Path]::GetFullPath($LiteralPath) -ieq $mockLinkedRoot){
                return [pscustomobject]@{Attributes=[IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint}
            }
            Microsoft.PowerShell.Management\Get-Item -LiteralPath $LiteralPath -Force:$Force
        }
        Assert-Rejected { Assert-FixturePath (Join-Path $fixture 'not-created') }
    }
    $source=Join-Path $fixture 'source';$target=Join-Path $fixture 'target';$bundle=Join-Path $fixture 'bundle'
    foreach($path in @($source,$target,$bundle)){$null=[IO.Directory]::CreateDirectory($path)}
    $data='{"pairings":{"https://fixture.invalid":{"token":"fixture-only-token"}},"local_upscale":{"venv_path":"C:\\original\\model-venv"}}'
    $backup='{"pairings":{},"sentinel":"previous-state"}'
    [IO.File]::WriteAllText((Join-Path $source 'state.json'),$data)
    [IO.File]::WriteAllText((Join-Path $source 'state.json.bak'),$backup)
    $primary=Get-StateSnapshot (Join-Path $source 'state.json');$snapshots+=$primary
    $previous=Get-StateSnapshot (Join-Path $source 'state.json.bak');$snapshots+=$previous
    Assert-StateQuiescent $source
    Assert-SnapshotStable $primary;Assert-SnapshotStable $previous
    Write-StateSnapshot $primary (Join-Path $target 'state.json')
    Write-StateSnapshot $previous (Join-Path $target 'state.json.bak')
    Assert-Equal ([IO.File]::ReadAllText((Join-Path $target 'state.json'))) $data
    Assert-Equal ([IO.File]::ReadAllText((Join-Path $target 'state.json.bak'))) $backup
    Assert-Equal ([IO.File]::ReadAllText((Join-Path $source 'state.json'))) $data
    Assert-Rejected { [IO.File]::WriteAllText((Join-Path $source 'state.json'),'changed') }
    Assert-Rejected { Write-StateSnapshot $primary (Join-Path $target 'state.json') }
    [IO.File]::WriteAllText((Join-Path $source 'state.json.fixture.tmp'),'pending')
    Assert-Rejected { Assert-StateQuiescent $source }
    [IO.File]::Delete((Join-Path $source 'state.json.fixture.tmp'))
    $null=[IO.Directory]::CreateDirectory((Join-Path $source 'state.json.lock'))
    Assert-Rejected { Assert-StateQuiescent $source }
    [IO.Directory]::Delete((Join-Path $source 'state.json.lock'))
    [IO.File]::WriteAllText((Join-Path $source 'malformed.json'),'{invalid and private fixture text')
    Assert-Rejected { Get-StateSnapshot (Join-Path $source 'malformed.json') }
    [IO.File]::Delete((Join-Path $source 'malformed.json'))
    $images=@{BLENDER='blender-pin';ENCODE='encode-pin';ASR='asr-pin'};$docker='fixture-docker'
    $settings=Get-ChildSettings 'new-private-state' @{BLENDER='b';ENCODE='e';ASR='a'} 'existing-uploads'
    foreach($key in @('AI_MODEL_RELAY_UPSCALE_SANDBOX_ENABLED','AI_MODEL_RELAY_UPSCALE_HOSTILE_INPUT_VERIFIED','AI_MODEL_RELAY_IMAGE_UPSCALE_ENABLED','AI_MODEL_RELAY_IMAGE_UPSCALE_ENFORCE_SANDBOX')){Assert-Equal $settings[$key] '0'}
    foreach($key in @('AI_MODEL_RELAY_BLENDER_SANDBOX_ENABLED','AI_MODEL_RELAY_ENCODE_SANDBOX_ENABLED','AI_MODEL_RELAY_ASR_SANDBOX_ENABLED')){Assert-Equal $settings[$key] '1'}
    if($settings.ContainsKey('AI_MODEL_RELAY_UPSCALE_TIMEOUT_MS')){throw 'Legacy shared timeout would be modified.'}
    $manifest=@{build=31;reference_sha256='package-pin';reference_provenance='LocalBuildOnly';independent_original_verified=$false;activation_allowed=$false;files=@{}}
    $names=@('AI Model Relay.exe','resources/app.asar')+@(1..78 | ForEach-Object {"nested/file-$_.bin"})
    foreach($name in $names){$file=Join-Path $bundle $name;$null=[IO.Directory]::CreateDirectory((Split-Path -Parent $file));[IO.File]::WriteAllText($file,$name);$manifest.files[$name]=@{bytes=(Get-Item -LiteralPath $file).Length;sha256=(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()}}
    $expectedPackage='package-pin';$expectedExe=$manifest.files['AI Model Relay.exe'].sha256;$expectedAsar=$manifest.files['resources/app.asar'].sha256
    $manifestPath=Join-Path $bundle 'verified-bundle-manifest.json';[IO.File]::WriteAllText($manifestPath,($manifest | ConvertTo-Json -Depth 6))
    $expectedManifest=(Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash.ToLowerInvariant()
    Assert-Bundle $bundle
    [IO.File]::WriteAllText((Join-Path $bundle 'extra.bin'),'unexpected');Assert-Rejected {Assert-Bundle $bundle};[IO.File]::Delete((Join-Path $bundle 'extra.bin'))
    [IO.File]::WriteAllText((Join-Path $bundle 'nested/file-1.bin'),'tampered');Assert-Rejected {Assert-Bundle $bundle}
    Write-Output 'Protected activation fixtures passed: abandoned mutex release, canonical tokens, exception redaction, fresh-upload/smoke gates, frozen State/backup snapshots, no overwrite, lock/temp rejection, backend gates and 80-file tampering checks. Activation entrypoint not run.'
}finally{
    foreach($snapshot in $snapshots){$snapshot.handle.Dispose()}
    $resolved=Assert-FixturePath $fixture
    # Refuse cleanup if a child was replaced with a link during the test.
    foreach($item in Get-ChildItem -LiteralPath $resolved -Recurse -Force){
        $null=Assert-FixturePath $item.FullName
    }
    $null=Assert-FixturePath $resolved
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
