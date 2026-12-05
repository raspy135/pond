@echo off
REM Pond - rebuild and restart: stop server on port 8787, syntax-check all modules, start fresh.
setlocal EnableDelayedExpansion
cd /d "%~dp0"

set "KILLED=0"
echo [Pond] Stopping anything listening on port 8787...
for /f "tokens=5" %%a in ('netstat -ano -p TCP ^| findstr /R /C:":8787 .*LISTENING"') do (
  if not "%%a"=="0" (
    echo   killing PID %%a
    taskkill /PID %%a /T /F >nul 2>&1
    set "KILLED=1"
  )
)
if "!KILLED!"=="1" ping -n 2 127.0.0.1 >nul

echo [Pond] Checking syntax...
node --check server.js
if errorlevel 1 goto :syntax_err
for %%f in (lib\*.js) do (
  node --check "%%f"
  if errorlevel 1 goto :syntax_err
)

echo [Pond] Starting Pond on http://localhost:8787 (close this window to stop)
REM If Pond stops unexpectedly (crashed, or a script stopped node.exe), it starts again by itself.
set "RESTARTS=0"
:run
node server.js
set "CODE=!errorlevel!"
if "!CODE!"=="0" exit /b 0
REM Another Pond already answers on the port (a newer rebuild.bat run): leave it to that one.
netstat -ano -p TCP | findstr /R /C:":8787 .*LISTENING" >nul && (echo [Pond] Another Pond is running on port 8787 - this window stops here. & exit /b 0)
echo [Pond] Pond stopped unexpectedly (exit !CODE!) - starting again in 3 seconds. Close this window to stop it.
set /a RESTARTS+=1
if !RESTARTS! GEQ 20 (echo [Pond] Pond keeps stopping - not restarting any more. Check the errors above. & exit /b 1)
ping -n 4 127.0.0.1 >nul
goto run

:syntax_err
echo [Pond] Syntax error - not starting. Fix the error above and re-run.
exit /b 1
