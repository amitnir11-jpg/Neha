@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"

REM A Windows installation owns the standard ports and persistent customer data.
REM Delegate to its launcher so browser and Desktop always use the same backend.
if exist "%LOCALAPPDATA%\Perfect Daksh\PerfectDaksh.exe" (
  start "" "%LOCALAPPDATA%\Perfect Daksh\PerfectDaksh.exe"
  exit /b 0
)

REM Permanent local launcher: HTTP backend on 3302 and HTTPS application on 3444.
REM Run this file, then install .local-https\daksh-local-root-ca.cer on each phone once.
where node >NUL 2>NUL
if errorlevel 1 (
  echo Node.js is required to start Daksh.
  pause
  exit /b 1
)
if not exist "node_modules" (
  echo Dependencies are missing. Run npm ci in this folder once.
  pause
  exit /b 1
)
if not exist ".env" (
  echo Configuration is missing. Copy .env.local.example to .env and configure the database.
  pause
  exit /b 1
)
set CONNECTION_MODE=LOCAL
set HOST=0.0.0.0
set PORT=3302
set APP_PORT=3302
set DAKSH_HTTP_PORT=3302
set DAKSH_HTTPS_PORT=3444
set DAKSH_LOCAL_HTTPS_ENABLED=true

node scripts\local-health-check.js http://127.0.0.1:3302/api/health >NUL 2>NUL
if errorlevel 1 start "Daksh backend" /min cmd /c "node server.js"
set "BACKEND_READY=0"
for /l %%i in (1,1,30) do (
  if "!BACKEND_READY!"=="0" (
    node scripts\local-health-check.js http://127.0.0.1:3302/api/health >NUL 2>NUL
    if not errorlevel 1 set "BACKEND_READY=1"
    if "!BACKEND_READY!"=="0" timeout /t 1 /nobreak >NUL
  )
)
if "!BACKEND_READY!"=="0" (
  echo Backend did not start on port 3302. Check the Daksh backend window.
  pause
  exit /b 1
)
node scripts\local-health-check.js https://127.0.0.1:3444/api/health >NUL 2>NUL
if errorlevel 1 start "Daksh HTTPS application" /min cmd /c "node scripts\local-https-proxy.js"
set "HTTPS_READY=0"
for /l %%i in (1,1,30) do (
  if "!HTTPS_READY!"=="0" (
    node scripts\local-health-check.js https://127.0.0.1:3444/api/health >NUL 2>NUL
    if not errorlevel 1 set "HTTPS_READY=1"
    if "!HTTPS_READY!"=="0" timeout /t 1 /nobreak >NUL
  )
)
if "!HTTPS_READY!"=="0" (
  echo HTTPS application did not start on port 3444. Check the Daksh HTTPS application window.
  pause
  exit /b 1
)
start "" "https://127.0.0.1:3444/"
endlocal
