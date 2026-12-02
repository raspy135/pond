@echo off
REM Pond — start the server; it opens the app in your browser once it is ready
cd /d "%~dp0"
node server.js --open
