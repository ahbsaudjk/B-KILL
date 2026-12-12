@echo off
title B Kill - Service Only
cd /d "%~dp0"

set "NODE=%~dp0runtime\node.exe"
if exist "%NODE%" goto :ready

where node >nul 2>nul
if errorlevel 1 (
  echo [!] Node runtime not found.
  echo     Keep the "runtime" folder next to this file.
  pause
  exit /b 1
)
set "NODE=node"

:ready
echo.
echo   ============================================
echo     B Kill - service only
echo   ============================================
echo.
echo   Workbench: http://127.0.0.1:5188
echo   Open it with your own Chrome.
echo   Press Ctrl+C to stop.
echo.
"%NODE%" server.mjs
pause
