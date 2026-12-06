@echo off
rem Pond in a container (Docker Desktop): build, copy this folder's data in the first time, start.
rem The Pond started by start.bat must be stopped first. Back to it: container-stop.bat, then start.bat.
cd /d "%~dp0"
call :main > container-start.log 2>&1
type container-start.log
pause
exit /b

:main
netstat -ano | findstr /r /c:":8787 .*LISTENING" >nul
if not errorlevel 1 (
  echo [pond] Something is already listening on port 8787 - stop the Pond started by start.bat first.
  exit /b 1
)
docker info >nul 2>&1
if errorlevel 1 (
  echo [pond] Starting Docker Desktop...
  start "" "%ProgramFiles%\Docker\Docker\Docker Desktop.exe"
  for /l %%i in (1,1,60) do (
    docker info >nul 2>&1 && goto :docker_up
    ping -n 3 127.0.0.1 >nul
  )
  echo [pond] Docker did not start.
  exit /b 1
)
:docker_up
echo [pond] Building the image...
docker compose build || exit /b 1
echo [pond] Copying data\ and your skills into the container (only the first time)...
docker compose run --rm import
echo [pond] Starting...
docker compose up -d || exit /b 1
docker compose ps
echo [pond] Pond is starting in the container: http://localhost:8787
exit /b 0
