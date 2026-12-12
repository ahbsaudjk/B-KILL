@echo off
title Boss HR Radar
cd /d "%~dp0"

echo.
echo   ============================================
echo        Boss HR Radar - Recruiting Workbench
echo   ============================================
echo.

set "NODE=%~dp0runtime\node.exe"
if exist "%NODE%" goto :node_ready

where node >nul 2>nul
if errorlevel 1 goto :no_node
set "NODE=node"
goto :node_ready

:no_node
echo   [X] Node.js not found
echo       Install Node.js 18+ or put node.exe in runtime\
pause
exit /b 1

:node_ready

REM ---------- 检查依赖（CloakBrowser 是必需的了） ----------
if not exist "node_modules\cloakbrowser" (
  echo   [!] dependencies missing, running npm install ...
  call npm install
  if errorlevel 1 (
    echo   [X] npm install failed
    pause
    exit /b 1
  )
)

REM ---------- 启动服务 ----------
echo   [1/2] starting service on port 5188 ...
powershell -NoProfile -Command "try{Invoke-WebRequest 'http://127.0.0.1:5188/api/health' -TimeoutSec 2 -UseBasicParsing|Out-Null;exit 0}catch{exit 1}" >nul 2>&1
if errorlevel 1 (
  start "BossHRRadar-Service" /min cmd /c ""%NODE%" server.mjs"
  ping -n 7 127.0.0.1 >nul
) else (
  echo         service already running
)

REM ---------- 打开工作台 ----------
REM 浏览器由工作台左下角「打开专用浏览器」拉起（CloakBrowser），这里不再启动本机 Chrome
echo   [2/2] opening workbench ...
start "" "http://127.0.0.1:5188"
ping -n 2 127.0.0.1 >nul

echo.
echo   ============================================
echo   Ready
echo.
echo   Workbench : http://127.0.0.1:5188
echo.
echo   How it works now
echo   ----------------
echo   Collection and greeting run inside CloakBrowser,
echo   a stealth Chromium. Your own Chrome is NOT used:
echo   no debug port, no extension, no automation flags.
echo.
echo   First time only: open the "Browser" tab,
echo   click "Start browser", scan the QR code once.
echo   ============================================
echo.
ping -n 4 127.0.0.1 >nul
exit /b 0
