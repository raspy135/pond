@echo off
rem Brings Pond back from the container to running on this computer (start.bat), with its Windows sandbox:
rem  - stops the container and copies its data out of the "pond" volume into data\ (the old data\ is kept as
rem    data.before-container\; the volume itself stays as it is)
rem  - makes %USERPROFILE%\Pond the file root - the only folder run_python / run_powershell can use; the rest of
rem    this computer is reached through its probe - and moves Pond Share there.
rem Then start Pond with start.bat.
cd /d "%~dp0"
call :main > container-export.log 2>&1
type container-export.log
pause
exit /b

:main
set "NATIVE_ROOT=%USERPROFILE%\Pond"
if exist data-from-container (
  echo [pond] data-from-container\ already exists - delete or rename it first.
  exit /b 1
)
if exist data.before-container (
  echo [pond] data.before-container\ already exists - delete or rename it first.
  exit /b 1
)
echo [pond] Building the image (it carries the copy-out step)...
docker compose build pond || exit /b 1
echo [pond] Stopping the container...
docker compose stop pond || exit /b 1
mkdir data-from-container
echo [pond] Copying Pond's data out of the container...
docker compose run --rm -e POND_NATIVE_FS_ROOT="%NATIVE_ROOT%" export || exit /b 1
if not exist data-from-container\auth.json (
  echo [pond] The copy looks empty - data\ left as it is.
  exit /b 1
)
move data data.before-container >nul || exit /b 1
move data-from-container data >nul || exit /b 1
echo [pond] data\ is now the container's data. The previous data\ is in data.before-container\.

rem Pond Share: from the container's file folder into Pond's own folder.
set "FILES="
set "SUB="
for /f "tokens=1,* delims==" %%a in ('findstr /B /C:"POND_FILES_DIR=" .env 2^>nul') do set "FILES=%%b"
for /f "tokens=1,* delims==" %%a in ('findstr /B /C:"POND_SHARE_SUBDIR=" .env 2^>nul') do set "SUB=%%b"
if not defined SUB set "SUB=Pond Share"
set "SUB=%SUB:/=\%"
if not exist "%NATIVE_ROOT%" mkdir "%NATIVE_ROOT%"
if defined FILES if exist "%FILES%\%SUB%" (
  if exist "%NATIVE_ROOT%\Pond Share" (
    echo [pond] %NATIVE_ROOT%\Pond Share already exists - %FILES%\%SUB% left where it is.
  ) else (
    move "%FILES%\%SUB%" "%NATIVE_ROOT%\Pond Share" >nul && echo [pond] Moved Pond Share to %NATIVE_ROOT%\Pond Share.
  )
)
echo [pond] Done. Start Pond with start.bat. Pond's files are in %NATIVE_ROOT%.
exit /b 0
