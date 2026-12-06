@echo off
rem Lists the family members' Ponds. See docs/container.md.
chcp 65001 >nul
cd /d "%~dp0"
node scripts\family.mjs list %*
pause
