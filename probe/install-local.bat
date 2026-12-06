@echo off
REM Put a Pond probe on this PC - the one Pond itself runs on - so Pond can use it like any other machine
REM (Agent Hub > Machines). No pairing code needed from here. Output goes to install-local.log next to this file.
setlocal
cd /d "%~dp0.."
set "PORT=8787"
for /f "tokens=2 delims==" %%p in ('findstr /B /C:"PORT=" .env 2^>nul') do set "PORT=%%p"
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm 'http://127.0.0.1:%PORT%/probe/install.ps1?code=LOCAL&name=%COMPUTERNAME%' | iex" > "%~dp0install-local.log" 2>&1
type "%~dp0install-local.log"
