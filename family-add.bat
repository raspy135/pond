@echo off
rem Gives a family member their own Pond (their own login, data and files), next to yours. See docs/container.md.
chcp 65001 >nul
cd /d "%~dp0"
node scripts\family.mjs add %*
pause
