[CmdletBinding()]
param(
    [string]$TargetDir = (Join-Path $env:USERPROFILE '.gemini\config\plugins\agy-model-bridge'),
    [string]$RepoUrl = $(if ($env:AGY_MODEL_BRIDGE_REPO) { $env:AGY_MODEL_BRIDGE_REPO } else { 'https://github.com/zjyzip/agy-model-bridge.git' }),
    [string]$Branch = 'main',
    [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw '此插件目前仅支持 Windows。' }
$nodeCommand = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$node = if ($nodeCommand) { $nodeCommand.Source } else { Join-Path $env:ProgramFiles 'nodejs\node.exe' }
if (-not (Test-Path -LiteralPath $node -PathType Leaf)) { throw '请先安装 Node.js 22 或更新版本，并重新打开 PowerShell。' }
$major = & $node -p "process.versions.node.split('.')[0]"
if ($LASTEXITCODE -ne 0 -or [int]$major -lt 22) { throw '需要 Node.js 22 或更新版本。' }

$stageDir = $null
try {
    if ($PSScriptRoot -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'plugin.json')) -and -not $PSBoundParameters.ContainsKey('RepoUrl') -and -not $env:AGY_MODEL_BRIDGE_REPO) {
        $sourceDir = $PSScriptRoot
    } else {
        if (-not $RepoUrl -or $RepoUrl -notmatch '^https://[^\s]+$') {
            throw '请从已克隆的仓库运行脚本，或通过 -RepoUrl 提供可信的 HTTPS Git 仓库地址。'
        }
        $gitCommand = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $gitCommand) { throw '远程安装需要 Git for Windows。' }
        $stageDir = Join-Path ([System.IO.Path]::GetTempPath()) ('agy-model-bridge-install-' + [guid]::NewGuid().ToString('N'))
        & $gitCommand.Source clone --depth 1 --branch $Branch -- $RepoUrl $stageDir
        if ($LASTEXITCODE -ne 0) { throw '仓库下载失败，未更新安装目录。' }
        $sourceDir = $stageDir
    }
    $managePath = Join-Path $sourceDir 'manage.mjs'
    if (-not (Test-Path -LiteralPath $managePath -PathType Leaf)) { throw '源目录缺少 manage.mjs。' }
    $nodeArgs = @($managePath, 'setup', '--source', $sourceDir, '--target', $TargetDir)
    if ($NoStart) { $nodeArgs += '--no-start' }
    & $node @nodeArgs
    if ($LASTEXITCODE -ne 0) { throw '安装中止，请按上方错误提示处理后重试。' }
} finally {
    if ($stageDir -and (Test-Path -LiteralPath $stageDir)) {
        & $node -e "require('node:fs').rmSync(process.argv[1], {recursive:true,force:true})" $stageDir
    }
}

Write-Output ('安装完成：' + [System.IO.Path]::GetFullPath($TargetDir))
Write-Output '请在 Antigravity 的 Customizations -> Plugins 中确认“第三方模型”已启用，再打开左侧“模型连接”。'
