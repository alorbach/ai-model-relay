#requires -Version 7.5
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-Test($Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}

function Assert-Rejected([scriptblock]$Operation) {
    try { & $Operation } catch { return }
    throw 'The unsafe fixture was accepted.'
}

function Get-RunnerStartupCommands([Management.Automation.Language.ScriptBlockAst]$Runner) {
    $launch = @($Runner.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.TryStatementAst] })
    Assert-Test ($launch.Count -eq 1) 'The runner must have one top-level launch block.'
    foreach ($outer in $Runner.EndBlock.Statements) {
        $statements = if ($outer -eq $launch[0]) { $outer.Body.Statements } else { $outer }
        foreach ($statement in $statements) {
            $pipeline = if ($statement -is [Management.Automation.Language.AssignmentStatementAst]) { $statement.Right } else { $statement }
            if ($pipeline -is [Management.Automation.Language.PipelineAst] -and $pipeline.PipelineElements.Count -eq 1 -and
                $pipeline.PipelineElements[0] -is [Management.Automation.Language.CommandAst]) {
                $pipeline.PipelineElements[0]
            }
        }
    }
}

function Assert-RunnerStartupOrder([Management.Automation.Language.ScriptBlockAst]$Runner) {
    $commands = @(Get-RunnerStartupCommands $Runner)
    $firstImport = $commands | Where-Object InvocationOperator -eq 'Dot' | Select-Object -First 1
    Assert-Test ($null -ne $firstImport) 'The first startup code import was not found.'
    $prior = @($commands | Where-Object { $_.Extent.StartOffset -lt $firstImport.Extent.StartOffset } | ForEach-Object GetCommandName)
    $required = [ordered]@{
        'Read-RunnerBootstrapJson' = 2
        'Assert-RunnerSourcePin' = 1
        'Assert-RunnerSourceInventory' = 1
    }
    foreach ($name in $required.Keys) {
        Assert-Test (@($prior | Where-Object { $_ -ceq $name }).Count -ge $required[$name]) 'Protected startup checks must precede the first code import.'
    }
}

$wrapper = Join-Path $PSScriptRoot '../scripts/run-build45-upscale-failure-acceptance.ps1'
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($wrapper, [ref]$null, [ref]$parseErrors)
Assert-Test (-not $parseErrors.Count) 'The runner wrapper does not parse.'
Assert-RunnerStartupOrder $ast

# Move the actual startup check behind the import. Leave a same-named check
# in a function definition before the import to guard against a recursive AST scan.
$commands = @(Get-RunnerStartupCommands $ast)
$inventory = ($commands | Where-Object { $_.GetCommandName() -ceq 'Assert-RunnerSourceInventory' }).Extent
$import = ($commands | Where-Object InvocationOperator -eq 'Dot' | Select-Object -First 1).Extent
$launch = $ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.TryStatementAst] }
$source = $ast.Extent.Text
$length = $inventory.EndOffset - $inventory.StartOffset
$reordered = $source.Remove($inventory.StartOffset, $length).Insert($import.EndOffset - $length, "`n    $($inventory.Text)")
$reordered = $reordered.Insert($launch.Extent.StartOffset, "function Invoke-NestedInventoryCheck { $($inventory.Text) }`n`n")
$parseErrors = $null
$negative = [Management.Automation.Language.Parser]::ParseInput($reordered, [ref]$null, [ref]$parseErrors)
Assert-Test (-not $parseErrors.Count) 'The reordered wrapper fixture must parse.'
Assert-Rejected { Assert-RunnerStartupOrder $negative }

foreach ($name in @('Read-RunnerBootstrapBytes','Read-PinnedRunnerBytes','Assert-RunnerSourcePin','Assert-RunnerSourceInventory')) {
    $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $name }, $true)
    . ([scriptblock]::Create($definition.Extent.Text))
}
. (Join-Path $PSScriptRoot '../scripts/upscale-operator-runner-common.ps1')

$root = [IO.Directory]::CreateTempSubdirectory('build45-runner-source-').FullName
try {
    # Keep the fixture portable. The production ACL policy is separate from
    # coverage of the pre-import ordering, trusted hash and file inventory.
    function Assert-FixturePath([string]$Path, [switch]$Directory) {
        $allowedPrefix = $script:root + [IO.Path]::DirectorySeparatorChar
        $full = [IO.Path]::GetFullPath($Path)
        $comparison = if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
        if (-not [string]::Equals($full, $script:root, $comparison) -and -not $full.StartsWith($allowedPrefix, $comparison)) {
            throw 'Fixture escaped its root.'
        }
        $entry = Get-Item -LiteralPath $Path -Force
        Assert-Test ($entry.PSIsContainer -eq $Directory.IsPresent) 'Fixture path type differs.'
    }
    function Assert-RunnerBootstrapPath([string]$Path, [switch]$Directory, [switch]$ProtectAncestry) {
        Assert-FixturePath $Path -Directory:$Directory
    }
    function Assert-PrivatePath([string]$Path, [switch]$Directory) { Assert-FixturePath $Path -Directory:$Directory }

    $sources = [ordered]@{}
    foreach ($relative in @('scripts/run-build45-upscale-failure-acceptance.ps1','scripts/build45-upscale-failure-acceptance.js',
        'scripts/upscale-operator-runner-common.ps1','.build/activation-build45-reviewed.ps1','package.json')) {
        $file = Join-Path $root $relative
        $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
        [IO.File]::WriteAllText($file, 'fixture source only')
        $sources[$relative] = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    $manifestPath = Join-Path $root 'runner-manifest.json'
    $manifest = @{ scope = 'operator-build45-runner-source-v1'; files = $sources }
    $manifestJson = ConvertTo-Json -InputObject $manifest -Compress
    [IO.File]::WriteAllText($manifestPath, $manifestJson)
    $manifestHash = (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $before = @{ script_sha256 = 'a' * 64; target_manifest_sha256 = 'b' * 64 }
    $pin = @{ scope = 'operator-build45-runner-source-pin-v1'; runner_root = $root; manifest_sha256 = $manifestHash
        transition_sha256 = $before.script_sha256; target_manifest_sha256 = $before.target_manifest_sha256 }
    Assert-RunnerSourcePin $pin $before $root ''
    Assert-RunnerSourcePin $pin $before $root $manifestHash
    Assert-Rejected { Assert-RunnerSourcePin $pin $before $root ('0' * 64) }
    Assert-Rejected { Assert-RunnerSourcePin $pin $before (Join-Path $root 'wrong-stage') $manifestHash }
    Assert-Rejected { Assert-RunnerSourcePin $pin @{ script_sha256 = '0' * 64; target_manifest_sha256 = $before.target_manifest_sha256 } $root $manifestHash }
    Assert-RunnerSourceInventory $root $sources $manifestHash
    [IO.File]::WriteAllText((Join-Path $root 'scripts/upscale-operator-runner-common.ps1'), 'changed staged source')
    Assert-Rejected { Assert-RunnerSourceInventory $root $sources $manifestHash }
    Assert-Rejected { $null = Read-PinnedRunnerBytes $manifestPath ('0' * 64) 256KB }

    $start = [ordered]@{ scope = 'operator-failure-session-v1'; session_id = 'c' * 32; tray_pid = 25; server_pid = 30
        started_at = [DateTimeOffset]::UtcNow.ToString('O') }
    $first = Join-Path $root 'first-session'
    $null = [IO.Directory]::CreateDirectory($first)
    Open-PrivateRunnerFence $root $start
    Assert-Rejected { Assert-PrivateRunnerFenceClear $root }
    $later = [ordered]@{ scope = $start.scope; session_id = 'd' * 32; tray_pid = 26; server_pid = 31; started_at = $start.started_at }
    Assert-Rejected { Open-PrivateRunnerFence $root $later }
    $finalPath = Join-Path $first 'session-evidence.json'
    [IO.File]::WriteAllText($finalPath, (ConvertTo-Json -InputObject @{ safe_to_stop = $false } -Compress))
    Assert-Rejected { Close-PrivateRunnerFence $root $first }
    [IO.File]::WriteAllText($finalPath, (ConvertTo-Json -InputObject ($later + @{ safe_to_stop = $true }) -Compress))
    Assert-Rejected { Close-PrivateRunnerFence $root $first }
    Assert-Rejected { Assert-PrivateRunnerFenceClear $root }
    [IO.File]::WriteAllText($finalPath, (ConvertTo-Json -InputObject ($start + @{ safe_to_stop = $true }) -Compress))
    Close-PrivateRunnerFence $root $first
    Assert-PrivateRunnerFenceClear $root
    $closed = Read-PrivateJson (Join-Path $first 'session-coordination-closed.json') 4096
    Assert-Test ($closed.session_id -ceq $start.session_id -and $closed.safe_to_stop -eq $false) 'The closed audit record lost its opening identity.'
    Write-Output 'Build45 protected source bootstrap and cross-session durable fence fixtures passed.'
} finally {
    $resolved = (Resolve-Path -LiteralPath $root).ProviderPath
    if ($resolved -ceq $root -and [IO.Path]::GetFileName($resolved) -clike 'build45-runner-source-*' -and
        [IO.Path]::GetDirectoryName($resolved) -ieq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath())) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
