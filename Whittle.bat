@echo off
rem Whittle launcher: starts the production server if it is not already running.
rem "Whittle"        - start server if needed, then open the app in the default browser.
rem "Whittle serve"  - server only, no browser window (use for Task Scheduler / Startup).
cd /d "%~dp0web"
if not exist ".next\BUILD_ID" (
  echo Whittle: no production build found yet. Running npm run build once...
  call npm run build
)
powershell -NoProfile -Command "exit [int](-not [bool](Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue))"
if errorlevel 1 (
  echo Whittle: starting server on port 3000...
  start "Whittle server" /min cmd /c "npm run start"
  timeout /t 4 /nobreak >nul
)
if /i "%~1"=="serve" exit /b
start "" "http://localhost:3000/builder"
