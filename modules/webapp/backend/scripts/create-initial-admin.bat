@echo off
setlocal
cd /d "%~dp0\.."
node scripts\create-initial-admin.js
set EXITCODE=%ERRORLEVEL%
if not "%EXITCODE%"=="0" pause
exit /b %EXITCODE%
