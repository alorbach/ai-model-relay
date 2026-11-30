$ErrorActionPreference = 'Stop'
# Metadata only. No package installation or model/media loading on the host.
$versions = [ordered]@{
    torch='2.5.1'; av='18.1.1'; numpy='1.26.4'; 'opencv-python-headless'='4.10.0.84'
    filelock='3.16.1'; 'typing-extensions'='4.12.2'; networkx='3.4.2'; jinja2='3.1.6'
    fsspec='2024.10.0'; sympy='1.13.1'; mpmath='1.3.0'; MarkupSafe='3.0.2'; triton='3.1.0'
    'nvidia-cuda-nvrtc-cu12'='12.4.127'; 'nvidia-cuda-runtime-cu12'='12.4.127'
    'nvidia-cuda-cupti-cu12'='12.4.127'; 'nvidia-cudnn-cu12'='9.1.0.70'
    'nvidia-cublas-cu12'='12.4.5.8'; 'nvidia-cufft-cu12'='11.2.1.3'
    'nvidia-curand-cu12'='10.3.5.147'; 'nvidia-cusolver-cu12'='11.6.1.9'
    'nvidia-cusparse-cu12'='12.3.1.170'; 'nvidia-nccl-cu12'='2.21.5'
    'nvidia-nvtx-cu12'='12.4.127'; 'nvidia-nvjitlink-cu12'='12.4.127'
}
$artifacts = @()
foreach ($name in $versions.Keys) {
    $version = $versions[$name]
    $metadata = Invoke-RestMethod "https://pypi.org/pypi/$name/$version/json"
    $wheels = @($metadata.urls | Where-Object {
        $_.packagetype -eq 'bdist_wheel' -and -not $_.yanked -and
        ($_.filename -match '-(cp311-cp311|cp311-abi3|cp37-abi3|py3-none|py2.py3-none)-') -and
        ($_.filename -match '(-any\.whl|manylinux[^/]*x86_64\.whl)$')
    })
    if ($wheels.Count -ne 1) { throw "Ambiguous/missing compatible wheel: $name ($($wheels.Count))" }
    $wheel = $wheels[0]
    if (-not $wheel.url.StartsWith('https://files.pythonhosted.org/')) { throw 'Unexpected package origin' }
    $artifacts += [ordered]@{ name=$name; version=$version; filename=$wheel.filename;
        url=$wheel.url; sha256=$wheel.digests.sha256; bytes=$wheel.size;
        metadata="https://pypi.org/pypi/$name/$version/json" }
}
$sources = @(
    @{name='rrdbnet_arch.py';url='https://raw.githubusercontent.com/XPixelGroup/BasicSR/651835a1b9d38dbbdaf45750f56906be2364f01a/basicsr/archs/rrdbnet_arch.py'},
    @{name='arch_util.py';url='https://raw.githubusercontent.com/XPixelGroup/BasicSR/651835a1b9d38dbbdaf45750f56906be2364f01a/basicsr/archs/arch_util.py'},
    @{name='basicsr-LICENSE.txt';url='https://raw.githubusercontent.com/XPixelGroup/BasicSR/651835a1b9d38dbbdaf45750f56906be2364f01a/LICENSE.txt'},
    @{name='utils.py';url='https://raw.githubusercontent.com/xinntao/Real-ESRGAN/a4abfb2979a7bbff3f69f58f58ae324608821e27/realesrgan/utils.py'},
    @{name='realesrgan-LICENSE';url='https://raw.githubusercontent.com/xinntao/Real-ESRGAN/a4abfb2979a7bbff3f69f58f58ae324608821e27/LICENSE'}
)
foreach ($source in $sources) {
    $response = Invoke-WebRequest $source.url
    $bytes = [Text.Encoding]::UTF8.GetBytes($response.Content)
    $source.sha256 = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
    $source.bytes = $bytes.Length
}
$models = @(
    @{name='RealESRGAN_x2plus.pth';url='https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.1/RealESRGAN_x2plus.pth';sha256='49fafd45f8fd7aa8d31ab2a22d14d91b536c34494a5cfe31eb5d89c2fa266abb';bytes=67061725},
    @{name='RealESRGAN_x4plus.pth';url='https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth';sha256='4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1';bytes=67040989}
)
$plan = [ordered]@{platform='linux/amd64';python='3.11';base='python:3.11.14-slim-bookworm@sha256:83f339c1be6340ae1096010fdccf6552ac932d8f410d45d206014916bdf37e48';wheels=$artifacts;sources=$sources;models=$models}
$plan | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'experiment-artifacts.json') -Encoding utf8NoBOM
$downloadBytes = 0L
foreach ($artifact in @($artifacts) + @($models)) { $downloadBytes += $artifact.bytes }
"Pinned compressed download bytes: $downloadBytes"
