@echo off
rem Stops a family member's Pond; their data is kept unless you add --delete-data. See docs/container.md.
chcp 65001 >nul
cd /d "%~dp0"
node scripts\family.mjs remove %*
pause
