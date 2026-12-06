# 打包分发包：生成一个别人可以直接用的 zip
#
# 用法：powershell -ExecutionPolicy Bypass -File tools\pack.ps1
#
# 会自动排除：
#   - node_modules（对方 npm install 重建）
#   - 日志文件
#   - 任何 .env（含你的私钥）
#   - 开发过程产物
#
# 产物：dist/remote-pc-<日期>.zip

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
Set-Location $root

$stamp = Get-Date -Format 'yyyyMMdd'
$distDir = Join-Path $root 'dist'
$outZip = Join-Path $distDir "remote-pc-$stamp.zip"
$stage = Join-Path $distDir ("stage-" + [System.Guid]::NewGuid().ToString('N').Substring(0, 8))

New-Item -ItemType Directory -Force -Path $distDir | Out-Null
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stage | Out-Null

# 要带走的内容
# 注意：AGENT-WORKSPACE 是给开发者和接手 Agent 看的内部分档（含本机路径、开发过程），
# 不进分发包；要给别人看技术细节时单独发。
$include = @(
  'agent',
  'client',
  'dsh-plugin',
  'android-app',
  'test',
  'frp',
  'package.json',
  'package-lock.json',
  '启动.bat',
  '快速开始.md',
  '使用说明.md',
  '屏幕遥控验收.md'
)

# 排除规则
# android-app/build 下除 debug.jks（签名密钥）外全是构建中间产物，不能带走。
$excludeDirs = @('node_modules', '.git', 'dist', '.pnpm', '__pycache__', 'apk.*', 'classes', 'dex', 'gen', 'stage')
$excludeFiles = @('*.log', '*.log.err', '.env', '.env.*', '*.apk.idsig', 'doublecheck-spec.md', 'base.apk', 'aligned.apk')

function Copy-Filtered {
  param([string]$src, [string]$dstDir)
  $item = Get-Item $src -Force
  if ($item.PSIsContainer) {
    # 按名字排除整个目录（支持 apk.xxxx 这种通配）
    foreach ($pat in $excludeDirs) {
      if ($item.Name -like $pat) { return }
    }
    $target = Join-Path $dstDir $item.Name
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    foreach ($child in Get-ChildItem $item.FullName -Force) {
      Copy-Filtered -src $child.FullName -dstDir $target
    }
  } else {
    foreach ($pat in $excludeFiles) {
      if ($item.Name -like $pat) { return }
    }
    if ($item.Extension -eq '.log' -or $item.Extension -eq '.class') { return }
    Copy-Item $item.FullName (Join-Path $dstDir $item.Name) -Force
  }
}

Write-Host "打包中..." -ForegroundColor Cyan
# 全部内容放进一个以产品名命名的根目录，解压后不会散落一地
$inner = Join-Path $stage 'Agent遥控台'
New-Item -ItemType Directory -Force -Path $inner | Out-Null
foreach ($entry in $include) {
  $p = Join-Path $root $entry
  if (-not (Test-Path $p)) { Write-Host "  跳过（不存在）: $entry"; continue }
  Copy-Filtered -src $p -dstDir $inner
}

# 在包根放一个「先看我」，解压后第一眼就能看到
$readme = @'
====================================
 Agent 遥控台 —— 请先读这个
====================================

这是一个用手机遥控电脑上 AI 的工具。

【开始之前，确认一件事】
  你电脑上的 dsh（DeepSeek Harness）必须已经能用，
  能在里面正常对话。这个 App 自己不提供 AI，
  它只是把电脑上的 AI 接到手机上。

【4 步用起来】

  1. 装手机 App
     把 android-app\AgentRemote.apk 传到安卓手机安装
     （提示未知来源，允许即可）

  2. 双击 启动.bat
     第一次运行会自动装依赖，等 1-3 分钟

  3. 按提示操作
     配对码：自己设一个 6 位数字
     授权目录：直接回车
     frp 服务器：直接回车
     ＊ 窗口别关

  4. 手机连上
     电脑上 ipconfig 查到 IPv4 地址，比如 192.168.1.102
     App 里填： http://192.168.1.102:8787
     输入你设的配对码

【详细说明】
  快速开始.md        ← 带截图说明和图解，遇到问题先看这个
  使用说明.md        ← 完整功能说明
  dsh-plugin\README.md ← 如果手机下命令没反应，看这个（插件配置）

【常见问题】
  连不上电脑 → 检查是否同一 Wi-Fi；Windows 防火墙放行 Node.js
  下命令没反应 → dsh 插件没装，看 dsh-plugin\README.md
  语音没声音 → 需要自己配腾讯云 TTS 密钥，不配不影响文字回复

====================================
'@
$readmePath = Join-Path $inner '★先看我.txt'
[System.IO.File]::WriteAllText($readmePath, $readme, (New-Object System.Text.UTF8Encoding $true))

# 安全检查：确认没有密钥泄漏
Write-Host "安全检查..." -ForegroundColor Cyan
$leaks = @()
Get-ChildItem $stage -Recurse -File -Force | ForEach-Object {
  if ($_.Name -match '^\.env') { $leaks += "发现环境变量文件: $($_.FullName.Replace($stage,''))" }
}
# 扫描已知的密钥模式
# 注意：`TC_SECRET_ID=xxx` 这类文档示例不算泄漏，所以要求值足够长、且不是占位符。
$patterns = @(
  'TC_SECRET_ID\s*=\s*["'']?[A-Za-z0-9]{20,}',
  'TC_SECRET_KEY\s*=\s*["'']?[A-Za-z0-9]{20,}',
  'AKID[A-Za-z0-9]{16,}',
  'appSecret\s*:\s*["'']?[A-Za-z0-9]{20,}'
)
$placeholders = @('xxx', 'your', 'YOUR', '***', '<', 'REDACTED', 'placeholder', '换成')
Get-ChildItem $stage -Recurse -File -Include *.js,*.md,*.yml,*.yaml,*.json,*.bat,*.ps1 -Force | ForEach-Object {
  $text = Get-Content $_.FullName -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
  if (-not $text) { return }
  foreach ($pat in $patterns) {
    foreach ($m in [regex]::Matches($text, $pat)) {
      $val = $m.Value
      $isPlaceholder = $false
      foreach ($ph in $placeholders) { if ($val -like "*$ph*") { $isPlaceholder = $true; break } }
      if (-not $isPlaceholder) { $leaks += "疑似密钥泄漏: $($_.Name)" }
    }
  }
}
if ($leaks.Count -gt 0) {
  Write-Host "  ⚠️ 发现可疑内容，请人工确认：" -ForegroundColor Yellow
  $leaks | Select-Object -Unique | ForEach-Object { Write-Host "    $_" }
} else {
  Write-Host "  ✅ 未发现密钥泄漏" -ForegroundColor Green
}

# 压缩
Write-Host "压缩..." -ForegroundColor Cyan
if (Test-Path $outZip) { Remove-Item $outZip -Force }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $outZip -CompressionLevel Optimal
Remove-Item $stage -Recurse -Force

$zipItem = Get-Item $outZip
$mb = [math]::Round($zipItem.Length / 1MB, 2)

# 统计
Write-Host ''
Write-Host "打包完成：$($zipItem.FullName)" -ForegroundColor Green
Write-Host "  大小：$mb MB"
Write-Host ''
Write-Host "拿到这个包的人需要做：" -ForegroundColor Cyan
Write-Host "  1. 解压，安装 android-app\AgentRemote.apk"
Write-Host "  2. 项目目录执行 npm install"
Write-Host "  3. 双击 启动.bat"
Write-Host "  4. 手机填 http://<电脑IP>:8787 + 配对码"
Write-Host ''
Write-Host "他还要自己准备：" -ForegroundColor Cyan
Write-Host "  - 已登录的 dsh（AI 能力来源）"
Write-Host "  - 把 dsh-plugin\lib\index.js 复制到 ~/.dsh/profiles/web/node_modules/im-remotepc/lib/"
Write-Host "  - （可选）腾讯云 TTS 密钥，否则语音朗读不可用"
