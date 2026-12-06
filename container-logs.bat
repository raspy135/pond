@echo off
rem Saves the last lines of Pond's container log to container.log and shows them.
cd /d "%~dp0"
docker compose ps > container.log 2>&1
docker compose logs --no-color --tail 300 pond >> container.log 2>&1
type container.log
pause
