@echo off
REM Pond - start the server; it opens the app in your browser once it is ready.
REM If Pond stops unexpectedly (crashed, or a script stopped node.exe), it starts again by itself.
REM Close this window to stop Pond.
setlocal
cd /d "%~dp0"
set "PORT=8787"
for /f "tokens=2 delims==" %%p in ('findstr /B /C:"PORT=" .env 2^>nul') do set "PORT=%%p"
set "OPEN=--open"
set "RESTARTS=0"
:run
node server.js %OPEN%
set "CODE=%errorlevel%"
set "OPEN="
if "%CODE%"=="0" exit /b 0
REM Another Pond already answers on the port (e.g. rebuild.bat started a new one): leave it to that one.
netstat -ano -p TCP | findstr /R /C:":%PORT% .*LISTENING" >nul && (echo [Pond] Another Pond is running on port %PORT% - this window stops here. & exit /b 0)
echo [Pond] Pond stopped unexpectedly (exit %CODE%) - starting again in 3 seconds. Close this window to stop it.
set /a RESTARTS+=1
if %RESTARTS% GEQ 20 (echo [Pond] Pond keeps stopping - not restarting any more. Check the errors above. & exit /b 1)
ping -n 4 127.0.0.1 >nul
goto run
