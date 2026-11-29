[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ArchivePath,
    [Parameter(Mandatory = $true)][string]$ChecksumPath,
    [Parameter(Mandatory = $true)][string]$BuildParent,
    [string]$Tag = 'relay-blender-prototype:4.5.9'
)
$ErrorActionPreference = 'Stop'
if ($Tag -notmatch '^[a-z0-9][a-z0-9._/-]*:[a-zA-Z0-9_.-]+$') { throw 'Invalid local image tag' }
$expected = 'dcdc3eca6c9825bb35a8033b689c053f3cb5a9b0cd2a61b2eac2a49436b4ad3d'
$archive = (Resolve-Path -LiteralPath $ArchivePath).Path
$checksums = (Resolve-Path -LiteralPath $ChecksumPath).Path
$listed = ((Get-Content -LiteralPath $checksums | Where-Object { $_ -match 'blender-4.5.9-linux-x64.tar.xz$' }) -split '\s+')[0]
if ($listed -ne $expected -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLower() -ne $expected) { throw 'Official Blender 4.5.9 checksum mismatch' }
if (-not [System.IO.Path]::IsPathRooted($BuildParent)) { throw 'BuildParent must be a dedicated absolute directory' }
New-Item -ItemType Directory -Force -Path $BuildParent | Out-Null
$context = Join-Path $BuildParent ('blender-build-' + [Guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $context | Out-Null
foreach ($name in @('Dockerfile', '.dockerignore', 'bootstrap.py', 'stream-bootstrap.py', 'project_archive.py', 'verify-video.py', 'video-checks.py')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination (Join-Path $context $name)
}
Copy-Item -LiteralPath $archive -Destination (Join-Path $context 'blender-4.5.9-linux-x64.tar.xz')
& docker build --pull --tag $Tag $context
if ($LASTEXITCODE -ne 0) { throw 'Docker build failed; context retained for inspection' }
& docker image inspect $Tag --format '{{.Id}}'
if ($LASTEXITCODE -ne 0) { throw 'Cannot read immutable image ID' }
Write-Output "Verified build context retained at $context"
