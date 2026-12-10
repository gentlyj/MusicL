param(
  # all / setup（安装包）/ portable（免安装单文件）
  [ValidateSet('all', 'setup', 'portable')]
  [string]$Target = 'all',

  # 可选：打包前改版本号，例如 -Version 0.1.1（不传则用 package.json 里的版本）
  [string]$Version = ''
)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw '没有找到 node，请先安装 Node.js 并确保在 PATH 里'
}

if (-not (Test-Path '.\node_modules')) {
  Write-Host '[1/3] 安装依赖 ...' -ForegroundColor Cyan
  npm install
  if ($LASTEXITCODE -ne 0) { throw 'npm install 失败' }
} else {
  Write-Host '[1/3] 依赖已存在，跳过 npm install' -ForegroundColor DarkGray
}

if ($Version) {
  $pkgPath = Join-Path $PSScriptRoot 'package.json'
  $pkg = Get-Content $pkgPath -Raw | ConvertFrom-Json
  $pkg.version = $Version
  $json = $pkg | ConvertTo-Json -Depth 20
  # 不带 BOM 写入，避免 package.json 被某些工具读挂
  [System.IO.File]::WriteAllText($pkgPath, $json, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "[i] 版本号已改为 $Version" -ForegroundColor Yellow
}

Write-Host "[2/3] 开始打包（$Target）..." -ForegroundColor Cyan
switch ($Target) {
  'setup' { npx electron-builder --win nsis --publish never }
  'portable' { npx electron-builder --win portable --publish never }
  default { npx electron-builder --win nsis portable --publish never }
}
if ($LASTEXITCODE -ne 0) { throw 'electron-builder 打包失败' }

Write-Host '[3/3] 打包完成，产物：' -ForegroundColor Green
$exe = Get-ChildItem '.\dist' -Filter *.exe -File | Sort-Object LastWriteTime -Descending
if ($exe) {
  $exe | Select-Object Name,
    @{ n = '大小(MB)'; e = { [math]::Round($_.Length / 1MB, 1) } },
    LastWriteTime | Format-Table -AutoSize
} else {
  Write-Host '（dist 目录里没找到 exe，请检查上面的日志）' -ForegroundColor Yellow
}

Start-Process explorer.exe (Join-Path $PSScriptRoot 'dist')
