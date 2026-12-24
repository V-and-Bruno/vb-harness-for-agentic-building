@echo off
rem SPDX-License-Identifier: LicenseRef-MITNC-1.0
rem Copyright 2026 V and Bruno LLC
rem
rem Double-click this file to start VB Harness on Windows.
rem It checks for Node.js 22.18+ and Git. For each one that is missing it says what it is for and,
rem only after you press Y, installs it with winget (the package manager built into Windows) from the
rem official winget catalog. If that is not possible it opens the official download page instead.
rem The first time it also gets the app window (Electron, from npm; about 120 MB) into the desktop folder.
rem Then it opens VB Harness in its own window. If the window cannot be set up, it opens in the browser.
rem It never asks for administrator rights itself; an installer may ask, and Windows shows you when it does.

setlocal
title VB Harness
cd /d "%~dp0"

echo.
echo   VB Harness
echo   ==========
echo.

if not exist "src\cli\main.ts" goto :not_unzipped

set "INSTALLED="
set "NODE_MISSING="

rem --- Git -----------------------------------------------------------------
where git >nul 2>nul
if not errorlevel 1 goto :git_ok
echo   Git is missing. VB Harness uses Git to keep every change on its own branch, so a build can always
echo   be undone.
call :offer "Git" "Git.Git" "https://git-scm.com/downloads/win"
echo.
:git_ok

rem --- Node.js 22.18 or newer ----------------------------------------------
where node >nul 2>nul
if errorlevel 1 goto :node_missing
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)" >nul 2>nul
if not errorlevel 1 goto :node_ok
echo   Your Node.js is older than 22.18, which VB Harness needs.
goto :node_offer
:node_missing
echo   Node.js is missing. VB Harness runs on it, so it cannot start without it.
:node_offer
set "NODE_MISSING=1"
call :offer "Node.js" "OpenJS.NodeJS.LTS" "https://nodejs.org/en/download"
if not errorlevel 1 set "NODE_MISSING="
echo.
:node_ok

if defined INSTALLED goto :restart
if defined NODE_MISSING goto :no_node

rem --- The app window -------------------------------------------------------
if exist "desktop\node_modules\electron\dist\electron.exe" goto :start
echo   Getting the app window ready. This happens once and downloads about 120 MB.
echo.
call npm ci --prefix desktop --no-fund --no-audit
if errorlevel 1 goto :browser
node desktop\node_modules\electron\install.js
if not exist "desktop\node_modules\electron\dist\electron.exe" goto :browser

:start
start "" "desktop\node_modules\electron\dist\electron.exe" desktop
exit /b 0

:browser
echo.
echo   The app window could not be set up, so VB Harness opens in your browser instead.
echo   Keep this window open while you use it. Close it to stop VB Harness.
echo.
node src\cli\main.ts ui
if errorlevel 1 goto :crashed
exit /b 0

rem --- Messages ------------------------------------------------------------
:not_unzipped
echo   This file has to run from the unzipped folder.
echo   Right-click the ZIP you downloaded, choose "Extract All...", open the new folder and
echo   double-click "Start VB Harness" there.
goto :wait_and_fail

:restart
if defined NODE_MISSING (
  echo   Node.js 22.18 or newer is still missing; install it from https://nodejs.org/en/download
)
echo   Done installing. Close this window and double-click "Start VB Harness" again,
echo   so Windows picks up the new tools.
echo.
pause
exit /b 0

:no_node
echo   VB Harness cannot start without Node.js 22.18 or newer.
echo   Install it from https://nodejs.org/en/download then double-click "Start VB Harness" again.
goto :wait_and_fail

:crashed
echo.
echo   VB Harness stopped with an error; the message is above.
echo   If it says it cannot listen on port 4567, VB Harness is probably already open in another window.
goto :wait_and_fail

:wait_and_fail
echo.
pause
exit /b 1

rem --- :offer NAME WINGET-ID DOWNLOAD-PAGE ---------------------------------
rem Asks before installing anything. Sets INSTALLED when winget finished without an error.
:offer
choice /c YN /n /m "  Install %~1 now? Press Y for yes or N for no: "
if errorlevel 2 goto :offer_skipped
where winget >nul 2>nul
if errorlevel 1 goto :offer_no_winget
echo   Installing %~1 with winget from the official catalog.
echo   If Windows asks "Do you want to allow this app to make changes to your device?", choose Yes.
winget install --id %~2 --exact --source winget
if errorlevel 1 goto :offer_failed
set "INSTALLED=1"
exit /b 0

:offer_skipped
echo   Skipped. You can install %~1 yourself from %~3
exit /b 1

:offer_no_winget
echo   winget is not available on this computer, so the official download page opens instead:
echo   %~3
start "" "%~3"
exit /b 1

:offer_failed
echo   The installer did not finish. The official download page opens instead:
echo   %~3
start "" "%~3"
exit /b 1
