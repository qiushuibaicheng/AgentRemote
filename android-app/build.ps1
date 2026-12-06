# build.ps1 — 构建 AgentRemote.apk（不需要 bash/python）
#
# 用法：powershell -ExecutionPolicy Bypass -File build.ps1
#
# 与旧 build.sh 的差别：
#   - 全程 PowerShell，不依赖 bash / python
#   - 复用同一个 debug.jks，签名指纹必须与已安装 APK 一致，否则拒绝覆盖
# 产物：AgentRemote.apk、AgentRemote.apk.idsig

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# 工具链位置：优先用环境变量，其次找常见安装位置；都没有就给出明确提示。
# （原来硬编码 E:\remote-pc-toolchain，别人拿到项目根本跑不起来。）
function Find-Toolchain {
  $candidates = @()
  if ($env:ANDROID_TOOLCHAIN) { $candidates += $env:ANDROID_TOOLCHAIN }
  $candidates += 'E:\remote-pc-toolchain'
  if ($env:ANDROID_HOME)     { $pe = Split-Path -Parent $env:ANDROID_HOME; $candidates += $pe }
  if ($env:ANDROID_SDK_ROOT) { $pe = Split-Path -Parent $env:ANDROID_SDK_ROOT; $candidates += $pe }
  foreach ($c in $candidates) {
    if ($c -and (Test-Path (Join-Path $c 'android'))) { return $c }
  }
  return $null
}

$ROOT = Find-Toolchain
if (-not $ROOT) {
  Write-Host ''
  Write-Host '找不到 Android 构建工具链。' -ForegroundColor Red
  Write-Host '请设置环境变量 ANDROID_TOOLCHAIN 指向包含 jdk/ 与 android/ 的目录，例如：'
  Write-Host '    set ANDROID_TOOLCHAIN=D:\android-toolchain'
  Write-Host '目录结构应为：'
  Write-Host '    <TOOLCHAIN>\jdk\jdk-21.x\bin\javac.exe'
  Write-Host '    <TOOLCHAIN>\android\build-tools\35.0.0\aapt2.exe'
  Write-Host '    <TOOLCHAIN>\android\platforms\android-35\android.jar'
  Write-Host ''
  Write-Host '提示：只有想重新打包 APK 时才需要它。只是用 App 的话不需要构建。'
  throw 'Android 工具链缺失'
}

# JDK 目录名不固定（版本会变），自动探测
$jdkRoot = Join-Path $ROOT 'jdk'
$JDK = if (Test-Path $jdkRoot) {
  (Get-ChildItem $jdkRoot -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'bin\javac.exe') } |
    Sort-Object Name -Descending | Select-Object -First 1).FullName
} else { $null }
if (-not $JDK) { throw "在 $jdkRoot 下找不到 JDK（需要 bin\javac.exe）" }

$SDK = Join-Path $ROOT 'android'
# build-tools 版本也自动探测，优先 35.x
$btRoot = Join-Path $SDK 'build-tools'
$BT = (Get-ChildItem $btRoot -Directory | Where-Object { $_.Name -like '35.*' } | Sort-Object Name -Descending | Select-Object -First 1).FullName
if (-not $BT) {
  $BT = (Get-ChildItem $btRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1).FullName
}
if (-not $BT) { throw "在 $btRoot 下找不到 build-tools" }

# platforms 同样探测
$platRoot = Join-Path $SDK 'platforms'
$PLATFORM = (Get-ChildItem $platRoot -Directory | Sort-Object Name -Descending |
  Where-Object { Test-Path (Join-Path $_.FullName 'android.jar') } | Select-Object -First 1).FullName
if (-not $PLATFORM) { throw "在 $platRoot 下找不到可用的 platform（需要 android.jar）" }
$ANDROID_JAR = Join-Path $PLATFORM 'android.jar'

$env:JAVA_HOME = $JDK
$env:PATH = "$JDK\bin;$env:PATH"

Write-Host "工具链: $ROOT"
Write-Host "  JDK:          $(Split-Path $JDK -Leaf)"
Write-Host "  build-tools:  $(Split-Path $BT -Leaf)"
Write-Host "  platform:     $(Split-Path $PLATFORM -Leaf)"
Write-Host ""

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

function Assert-Path($p, $label) {
  if (-not (Test-Path $p)) { throw "$label 不存在：$p" }
}
Assert-Path $JDK 'JDK'
Assert-Path $BT 'build-tools'
Assert-Path $ANDROID_JAR 'android.jar'

$buildDir = Join-Path $here 'build'
New-Item -ItemType Directory -Force -Path $buildDir | Out-Null
$work = Join-Path $buildDir ('apk.' + [System.Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path (Join-Path $work 'gen'), (Join-Path $work 'classes'), (Join-Path $work 'dex') | Out-Null

function Invoke-Step($name, $exe, [string[]]$argList) {
  Write-Host "==> $name" -ForegroundColor Cyan
  & $exe @argList
  if ($LASTEXITCODE -ne 0) { throw "$name 失败，退出码 $LASTEXITCODE" }
}

# 读取版本号（避免每次手改脚本）
[xml]$manifest = Get-Content (Join-Path $here 'AndroidManifest.xml') -Raw -Encoding UTF8
$versionCode = $manifest.manifest.versionCode
$versionName = $manifest.manifest.versionName

$baseApk = Join-Path $work 'base.apk'

Invoke-Step 'aapt2 link（打包资源与清单）' (Join-Path $BT 'aapt2.exe') @(
  'link', '-o', $baseApk, '-I', $ANDROID_JAR,
  '--manifest', (Join-Path $here 'AndroidManifest.xml'),
  '--java', (Join-Path $work 'gen'),
  '--min-sdk-version', '24',
  '--target-sdk-version', '35',
  '--version-code', "$versionCode",
  '--version-name', "$versionName"
)

$javaFiles = Get-ChildItem (Join-Path $here 'src\com\aaw\remotepc') -Filter *.java | ForEach-Object { $_.FullName }
Invoke-Step 'javac（编译 Java）' (Join-Path $JDK 'bin\javac.exe') (@(
  '-source', '8', '-target', '8', '-encoding', 'UTF-8',
  '-bootclasspath', $ANDROID_JAR, '-cp', $ANDROID_JAR,
  '-d', (Join-Path $work 'classes')
) + [string[]]$javaFiles)

$classFiles = Get-ChildItem (Join-Path $work 'classes') -Recurse -Filter *.class | ForEach-Object { $_.FullName }
Invoke-Step 'd8（转 dex）' (Join-Path $BT 'd8.bat') (@(
  '--lib', $ANDROID_JAR, '--output', (Join-Path $work 'dex')
) + [string[]]$classFiles)

# 把 classes.dex 塞进 APK。
# 注意：Windows PowerShell 5.1 下 System.IO.Compression.ZipArchiveMode 有时加载不到，
# 所以改用 JDK 自带的 jar 工具（更稳，不依赖 .NET 版本）。
$dexFile = Join-Path $work 'dex\classes.dex'
if (-not (Test-Path $dexFile)) { throw 'classes.dex 未生成' }

$stage = Join-Path $work 'stage'
New-Item -ItemType Directory -Force -Path $stage | Out-Null
Copy-Item $baseApk (Join-Path $stage 'base.apk') -Force
Copy-Item $dexFile (Join-Path $stage 'classes.dex') -Force

Write-Host '==> jar uf（写入 classes.dex）' -ForegroundColor Cyan
Push-Location $stage
try {
  & (Join-Path $JDK 'bin\jar.exe') uf 'base.apk' 'classes.dex'
  if ($LASTEXITCODE -ne 0) { throw "jar uf 失败，退出码 $LASTEXITCODE" }
} finally { Pop-Location }
Copy-Item (Join-Path $stage 'base.apk') $baseApk -Force

$alignedApk = Join-Path $work 'aligned.apk'
Invoke-Step 'zipalign（对齐）' (Join-Path $BT 'zipalign.exe') @('-f', '-p', '4', $baseApk, $alignedApk)

$ks = Join-Path $buildDir 'debug.jks'
if (-not (Test-Path $ks)) {
  throw "签名密钥缺失：$ks（删了就无法原地升级，必须先找回）"
}

$signedApk = Join-Path $work 'AgentRemote.apk'
Invoke-Step 'apksigner sign（签名）' (Join-Path $BT 'apksigner.bat') @(
  'sign', '--ks', $ks, '--ks-pass', 'pass:123456', '--key-pass', 'pass:123456',
  '--out', $signedApk, $alignedApk
)

# 签名指纹校验：和已存在的 APK 对比，不一致就拒绝覆盖
function Get-CertDigest($apk) {
  $out = & (Join-Path $BT 'apksigner.bat') verify --print-certs $apk 2>&1 | Out-String
  $m = [regex]::Match($out, 'certificate SHA-256 digest:\s*([0-9a-fA-F]+)')
  return $m.Groups[1].Value
}

$newDigest = Get-CertDigest $signedApk
$existingApk = Join-Path $here 'AgentRemote.apk'
if (Test-Path $existingApk) {
  $oldDigest = Get-CertDigest $existingApk
  Write-Host "旧 APK 指纹: $oldDigest"
  Write-Host "新 APK 指纹: $newDigest"
  if ($oldDigest -ne $newDigest) {
    throw '签名指纹不一致！已安装的 App 将无法原地升级，已中止。'
  }
  Write-Host '签名指纹一致，可以原地升级' -ForegroundColor Green
}

Copy-Item $signedApk $existingApk -Force
$idsig = "$signedApk.idsig"
if (Test-Path $idsig) { Copy-Item $idsig (Join-Path $here 'AgentRemote.apk.idsig') -Force }

$final = Get-Item $existingApk
Write-Host ''
Write-Host "构建完成：$($final.FullName)" -ForegroundColor Green
Write-Host ("版本：{0} (versionCode {1})" -f $versionName, $versionCode)
Write-Host ("大小：{0:N1} KB" -f ($final.Length / 1KB))
Write-Host '请用 adb install -r 或手机上覆盖安装'
