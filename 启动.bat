@echo off
chcp 65001 >nul
cd /d "%~dp0"
setlocal enabledelayedexpansion

echo ============================================
echo   Agent 遥控台 - 电脑端
echo ============================================
echo.

rem ---- 检查 Node.js ----
where node >nul 2>nul
if errorlevel 1 (
    echo [错误] 没有找到 Node.js
    echo.
    echo 请先安装 Node.js LTS 版： https://nodejs.org/
    echo 安装完成后重新双击本文件。
    echo.
    pause
    exit /b 1
)

rem ---- 检查依赖 ----
if not exist "node_modules" (
    echo [提示] 第一次运行，正在安装依赖，约 1-3 分钟...
    echo.
    call npm install
    if errorlevel 1 (
        echo.
        echo [错误] 依赖安装失败，请检查网络后重试。
        pause
        exit /b 1
    )
    echo.
)

rem ---- 交互配置 ----
set "PIN="
set /p "PIN=配对码 (6位数字, 回车随机): "

set "ROOT="
set /p "ROOT=授权目录 (回车=整台电脑都可访问, 或填单个目录): "
if not defined ROOT set "ROOT=*"
set "ALLOW_ROOTS=!ROOT!"

set "FRP_HOST="
set /p "FRP_HOST=frp 服务器地址 (同一个 Wi-Fi 直接连接请回车): "

if not defined PORT set "PORT=8787"
if not defined UDP_PORT set "UDP_PORT=18788"
if not defined STUN_PORT set "STUN_PORT=18790"
if not defined BITRATE_MBPS set "BITRATE_MBPS=12"
if not defined FPS set "FPS=120"

rem 桥接凭据: 必须与 dsh 插件配置里的 token 完全一致
if not defined BRIDGE_TOKEN set "BRIDGE_TOKEN=remotepc-bridge-2026"

echo.
echo --------------------------------------------
echo 手机与电脑连同一个 Wi-Fi
echo App 地址填: http://电脑的局域网IPv4:%PORT%
echo   (在终端执行 ipconfig, 看 IPv4 地址那一行)
echo.
echo 下面出现「配对码」后, 在手机上输入它。
echo 按 Ctrl+C 停止服务。
echo --------------------------------------------
echo.

node "%~dp0agent\index.js"
echo.
echo 服务已停止。
pause
