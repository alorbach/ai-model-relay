[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ArchivePath,
    [Parameter(Mandatory = $true)][string]$BuildParent
)

$ErrorActionPreference = 'Stop'
$baseTag = 'relay-blender-progress:20261201-cf06ce7'
$baseId = 'sha256:bdddf050261f43d28e3ce561917e29c761b2ba50c7bea64333986d4946620f00'
$imageTag = 'relay-blender-optix:20261214-r615.78.08'
$archiveName = 'NVIDIA-Linux-x86_64-615.78.08-no-compat32.run'
$archiveSha256 = 'e9d5167f4ca67f58b2b3447584b1e4273218d5088aba210d3aef2a407e522892'

$base = & docker image inspect $baseTag | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $base.Id -cne $baseId -or $base.Os -cne 'linux' -or $base.Architecture -cne 'amd64') {
    throw "Expected local linux/amd64 base $baseTag at $baseId"
}
$archive = (Resolve-Path -LiteralPath $ArchivePath).Path
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ine $archiveSha256) {
    throw 'NVIDIA 615.78.08 archive checksum mismatch'
}
if (-not [System.IO.Path]::IsPathRooted($BuildParent)) {
    throw 'BuildParent must be a dedicated absolute directory'
}

$context = Join-Path $BuildParent ('optix-build-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $context | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Dockerfile') -Destination $context
Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../stream-bootstrap.py') -Destination $context
$bootstrapSha256 = (Get-FileHash -LiteralPath (Join-Path $context 'stream-bootstrap.py') -Algorithm SHA256).Hash.ToLowerInvariant()
Copy-Item -LiteralPath $archive -Destination (Join-Path $context $archiveName)

& docker build --platform linux/amd64 --network none --progress plain --tag $imageTag $context
if ($LASTEXITCODE -ne 0) {
    throw "OptiX candidate build failed. Build context retained at $context"
}

$image = & docker image inspect $imageTag | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) {
    throw "Could not inspect local OptiX candidate $imageTag"
}
$lastBaseLayer = $base.RootFS.Layers.Count - 1
if (($image.RootFS.Layers[0..$lastBaseLayer] -join ',') -cne ($base.RootFS.Layers -join ',') -or
    $image.Config.User -cne $base.Config.User -or
    ($image.Config.Entrypoint -join '|') -cne ($base.Config.Entrypoint -join '|')) {
    throw "OptiX candidate does not preserve the expected base layers, user, and entrypoint"
}

Write-Output "Image: $imageTag $($image.Id)"
Write-Output "Base: $baseTag $baseId"
Write-Output "Bootstrap source SHA256: $bootstrapSha256"
Write-Output "Build context: $context"
