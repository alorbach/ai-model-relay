#requires -Version 7.0
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$draft = Join-Path (Split-Path -Parent $PSScriptRoot) 'docs\operations-snapshots\win11al-build31\stage-build31.ps1.txt'
$errors = $null
$tokens = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($draft, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Staging draft has parser errors.' }
# Evaluate only these three helpers with mocked ACL readers. The staging entrypoint,
# preflight and mutation code are never invoked by this test.
foreach ($name in @('Read-Exact', 'Assert-ZipEnvelope', 'Assert-PrivateAcl')) {
    $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    if (-not $definition) { throw "Missing helper: $name" }
    Invoke-Expression $definition.Extent.Text
}
$maximumZipBytes = 512MB
$maximumZipEntries = 4096
$maximumCentralDirectoryBytes = 4MB
function Assert-Rejected([scriptblock]$Operation, [string]$Reason) {
    $rejected = $false
    try { & $Operation } catch { $rejected = $true }
    if (-not $rejected) { throw "Expected rejection: $Reason" }
}
# ACL regression tests use in-memory security descriptors and mocked readers.
# No file/ACL is created or changed, inside or outside the workspace.
$operatorSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trustedSids = @($operatorSid, 'S-1-5-18', 'S-1-5-32-544')
function Assert-NoLinks([string]$Path) { }
function Get-Acl { param([string]$LiteralPath) return $script:mockAcl }
function New-MockAcl([string]$Inheritance = 'None', [string]$Propagation = 'None', [string]$Principal = $operatorSid, [string]$Type = 'Allow') {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($operatorSid))
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.SecurityIdentifier]::new($Principal), 'FullControl', $Inheritance, $Propagation, $Type))
    return $acl
}
$script:mockAcl = New-MockAcl
Assert-PrivateAcl 'mock-file'
Assert-Rejected { Assert-PrivateAcl 'mock-directory' -RequireInheritance } 'directory missing inheritance'
$script:mockAcl = New-MockAcl 'ContainerInherit,ObjectInherit'
Assert-PrivateAcl 'mock-directory' -RequireInheritance
$script:mockAcl = New-MockAcl 'ContainerInherit'
Assert-Rejected { Assert-PrivateAcl 'mock-directory' -RequireInheritance } 'directory missing ObjectInherit'
$script:mockAcl = New-MockAcl 'ObjectInherit'
Assert-Rejected { Assert-PrivateAcl 'mock-directory' -RequireInheritance } 'directory missing ContainerInherit'
$script:mockAcl = New-MockAcl 'ContainerInherit,ObjectInherit' 'InheritOnly'
Assert-Rejected { Assert-PrivateAcl 'mock-directory' -RequireInheritance } 'inherit-only control does not govern directory'
$script:mockAcl = New-MockAcl 'None' 'None' 'S-1-5-11'
Assert-Rejected { Assert-PrivateAcl 'mock-file' } 'untrusted Authenticated Users principal'
$script:mockAcl = New-MockAcl 'None' 'None' $operatorSid 'Deny'
Assert-Rejected { Assert-PrivateAcl 'mock-file' } 'ambiguous deny rule'
function New-DirectoryZip([int]$Count) {
    $stream = [IO.MemoryStream]::new()
    $zip = [IO.Compression.ZipArchive]::new($stream, 'Create', $true)
    try { for ($index = 0; $index -lt $Count; $index++) { $null = $zip.CreateEntry("directory-$index/") } }
    finally { $zip.Dispose() }
    $stream.Position = 0
    return ,$stream
}
$boundary = New-DirectoryZip 4096
try { if ((Assert-ZipEnvelope $boundary) -ne 4096) { throw '4096-directory boundary rejected.' } }
finally { $boundary.Dispose() }
$excessive = New-DirectoryZip 4097
try { Assert-Rejected { Assert-ZipEnvelope $excessive } '4097 directory-only entries' }
finally { $excessive.Dispose() }
$sample = New-DirectoryZip 1
try {
    $bytes = $sample.ToArray()
    $end = $bytes.Length - 22
    [BitConverter]::GetBytes([uint32](4MB + 1)).CopyTo($bytes, $end + 12)
    $metadata = [IO.MemoryStream]::new($bytes, $false)
    try { Assert-Rejected { Assert-ZipEnvelope $metadata } 'Central Directory above 4 MiB' }
    finally { $metadata.Dispose() }
    $maximumZipBytes = $sample.Length - 1
    Assert-Rejected { Assert-ZipEnvelope $sample } 'archive length above configured size ceiling'
    $maximumZipBytes = 512MB
    $bytes = $sample.ToArray()
    [BitConverter]::GetBytes([uint16]1).CopyTo($bytes, $end + 4)
    $multidisk = [IO.MemoryStream]::new($bytes, $false)
    try { Assert-Rejected { Assert-ZipEnvelope $multidisk } 'multidisk archive' }
    finally { $multidisk.Dispose() }
} finally { $sample.Dispose() }
$referencePath = Join-Path (Split-Path -Parent $PSScriptRoot) 'dist\AI-Model-Relay-1.0.12-build.31-win-x64.zip'
if (Test-Path -LiteralPath $referencePath -PathType Leaf) {
    $reference = [IO.File]::OpenRead($referencePath)
    try { $count = Assert-ZipEnvelope $reference; if ($count -ne 84) { throw 'Unexpected current build31 ZIP entry count.' } }
    finally { $reference.Dispose() }
    Write-Output 'Optional local build31 ZIP envelope check passed (84 entries); this does not verify package provenance or content.'
} else {
    Write-Output 'Optional local build31 ZIP envelope check skipped: dist package absent.'
}
Write-Output 'Staging preflight fixtures passed: file/directory ACLs and hostile ACL rejection; 4096/4097 directory entries, metadata/size caps and multidisk rejection. No staging performed.'
