@echo off
rem Stops Pond's container. Its data stays in the "pond" volume for the next container-start.bat.
cd /d "%~dp0"
docker compose down
echo [pond] Stopped. To run Pond without the container again: start.bat
pause
