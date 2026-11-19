@echo off
chcp 936 >nul
cd /d "%~dp0"
title DS Whale Desktop
set "ELECTRON_RUN_AS_NODE="

set "EXE=node_modules\electron\dist\electron.exe"

if exist "%EXE%" goto run

echo.
echo  [*] First run: installing Electron, about 1-3 minutes, needs network.
echo      Using npmmirror mirror (see .npmrc).
echo.

where npm >nul 2>nul
if errorlevel 1 (
  echo  [!] npm not found. Install Node.js 16+ first: https://nodejs.org/
  pause
  exit /b 1
)

call npm install --no-audit --no-fund --loglevel=error
if errorlevel 1 (
  echo.
  echo  [!] npm install failed. Try manually:
  echo        set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
  echo        npm install
  echo.
  pause
  exit /b 1
)

:run
if not exist "%EXE%" (
  echo  [!] Electron binary still missing: %EXE%
  echo      Delete node_modules and run this file again.
  pause
  exit /b 1
)

start "" "%EXE%" .
exit /b 0
