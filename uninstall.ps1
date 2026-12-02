[CmdletBinding()]
param(
    [string]$TargetDir = (Join-Path $env:USERPROFILE '.gemini\config\plugins\agy-model-bridge'),
    [string]$DataDir = (Join-Path $env:USERPROFILE '.gemini\antigravity\plugin_data\agy-model-bridge'),
    [switch]$PurgeData
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw '此插件目前仅支持 Windows。' }
$nodeCommand = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$node = if ($nodeCommand) { $nodeCommand.Source } else { Join-Path $env:ProgramFiles 'nodejs\node.exe' }
if (-not (Test-Path -LiteralPath $node -PathType Leaf)) { throw '卸载需要 Node.js 22 或更新版本。' }
$major = & $node -p "process.versions.node.split('.')[0]"
if ($LASTEXITCODE -ne 0 -or [int]$major -lt 22) { throw '需要 Node.js 22 或更新版本。' }

$targetFull = [System.IO.Path]::GetFullPath($TargetDir)
$dataFull = [System.IO.Path]::GetFullPath($DataDir)
$managePath = Join-Path $targetFull 'manage.mjs'
if (-not (Test-Path -LiteralPath $managePath -PathType Leaf)) {
    $managePath = Join-Path $PSScriptRoot 'manage.mjs'
}
if (-not (Test-Path -LiteralPath $managePath -PathType Leaf)) {
    if (-not (Test-Path -LiteralPath $targetFull) -and -not $PurgeData) {
        Write-Output '插件目录已不存在，本地数据未改动。'
        return
    }
    throw '未找到管理入口。请从完整源码目录运行卸载脚本，不要直接删除运行中的插件。'
}

$previousLocation = (Get-Location).Path
$previousDirectory = [System.Environment]::CurrentDirectory
$tempDirectory = [System.IO.Path]::GetTempPath()
try {
    Set-Location -LiteralPath $tempDirectory
    [System.Environment]::CurrentDirectory = $tempDirectory
    $nodeArgs = @($managePath, 'uninstall', '--target', $targetFull, '--data-dir', $dataFull)
    if ($PurgeData) { $nodeArgs += '--purge-data' }
    & $node @nodeArgs
    if ($LASTEXITCODE -ne 0) { throw '卸载中止，未跳过恢复或目录安全检查。请按上方错误处理。' }
} finally {
    if (Test-Path -LiteralPath $previousLocation -PathType Container) { Set-Location -LiteralPath $previousLocation }
    if (Test-Path -LiteralPath $previousDirectory -PathType Container) {
        [System.Environment]::CurrentDirectory = $previousDirectory
    }
}

if ($PurgeData) { Write-Output '指定插件目录及本地数据已清理。' }
else { Write-Output ('本地连接与用量数据已保留：' + $dataFull) }
Write-Output '如宿主仍显示插件，请在 Customizations -> Plugins 中刷新并确认其已停用。'
