@echo off
setlocal EnableExtensions DisableDelayedExpansion

rem 1. Find Java and verify that a JDK 11 or newer is available.
set "_JAVACMD=%JAVACMD%"
if "%_JAVACMD"=="" (
  if not "%JAVA_HOME%"=="" (
    if exist "%JAVA_HOME%\bin\java.exe" set "_JAVACMD=%JAVA_HOME%\bin\java.exe"
  )
)
if "%_JAVACMD%"=="" set _JAVACMD=java

rem Parses x out of 1.x; for example 8 out of java version 1.8.0_xx
rem Otherwise, parses the major version; 9 out of java version 9-ea
set JAVA_VERSION=0
for /f "tokens=3" %%g in ('call "%_JAVACMD%" -Xms32M -Xmx32M -version 2^>^&1 ^| findstr /i "version"') do (
  set JAVA_VERSION=%%g
)
set JAVA_VERSION=%JAVA_VERSION:"=%
for /f "delims=.-_ tokens=1-2" %%v in ("%JAVA_VERSION%") do (
  if /I "%%v" EQU "1" (
    set JAVA_VERSION=%%w
  ) else (
    set JAVA_VERSION=%%v
  )
)


set "JDK="
set "_JAVACCMD=javac"
if defined JAVA_HOME if exist "%JAVA_HOME%\bin\javac.exe" set "_JAVACCMD=%JAVA_HOME%\bin\javac.exe"
for /f "tokens=*" %%i in ('call "%_JAVACCMD%" -version 2^>nul') do set JDK=true
if not defined JDK (
    >&2 echo Please install Java JDK 11+ and re-run this script.
    exit /b 1
) else (
    echo Java JDK is installed.
)

if %JAVA_VERSION% LSS 11 (
    echo Java version 11 or higher is required.
    echo Please install JDK 11 or higher and re-run this script.
    exit /b 1
)

rem 2. Read the required Node.js version and use it for the webapp builds.
pushd "%~dp0"
if errorlevel 1 exit /b %errorlevel%

set "NODE_VERSION="
for /f "delims=" %%v in ('powershell -NoProfile -NonInteractive -Command "$v=(Get-Content -Raw -LiteralPath '..\.nvmrc' -ErrorAction Stop).TrimEnd([char]13,[char]10); if ($v -cmatch '^\d+\.\d+\.\d+$') { $v }" 2^>nul') do set "NODE_VERSION=v%%v"
if not defined NODE_VERSION (
    >&2 echo .nvmrc must contain an exact Node.js version.
    popd
    exit /b 1
)
set "INSTALLED_NODE="
for /f "delims=" %%v in ('node --version 2^>nul') do set "INSTALLED_NODE=%%v"
where npm >nul 2>&1
if not errorlevel 1 if "%INSTALLED_NODE%"=="%NODE_VERSION%" goto :build
echo Node.js %NODE_VERSION% with npm is required.
set "STEP=setting up Node.js and npm"
call :setup_npm
if errorlevel 1 goto :failed

:build
rem 3. Build the simulator, executor and frontend; install backend dependencies.
echo Installing all the dependencies for the project

set "STEP=opening the root Maven project"
cd /d "%~dp0.."
if errorlevel 1 goto :failed
echo Installing root Maven project...
set "STEP=root Maven build (mvnw clean install)"
rem Do not override the Java release set in pom.xml.
call "%~dp0..\mvnw.cmd" clean install
if errorlevel 1 goto :failed

set "STEP=opening the executor directory"
cd /d "%~dp0executor"
if errorlevel 1 goto :failed
echo Installing executor...
set "STEP=executor Maven build (mvnw clean package)"
call "%~dp0..\mvnw.cmd" clean package
if errorlevel 1 goto :failed

set "STEP=opening the webapp frontend directory"
cd /d "%~dp0webapp\frontend"
if errorlevel 1 goto :failed
echo Installing webapp frontend...
set "STEP=frontend dependency installation (npm install)"
call npm install
if errorlevel 1 goto :failed
set "STEP=frontend build (npm run build)"
call npm run build
if errorlevel 1 goto :failed

set "STEP=opening the webapp backend directory"
cd /d "%~dp0webapp\backend"
if errorlevel 1 goto :failed
echo Installing webapp backend...
set "STEP=backend dependency installation (npm install)"
call npm install
if errorlevel 1 goto :failed

echo All dependencies installed successfully!
popd
exit /b 0

rem Cleanup and optional tool setup.
:failed
set "INSTALL_EXIT_CODE=%errorlevel%"
>&2 echo Installation failed while %STEP% [exit code %INSTALL_EXIT_CODE%].
popd
exit /b %INSTALL_EXIT_CODE%

:setup_npm
echo The configured Node.js version with npm was not found on PATH.
set "NPM_CHOICE="
set /p "NPM_CHOICE=Download a portable Node.js version with npm? (Y/N): "
if /I not "%NPM_CHOICE%"=="Y" (
    >&2 echo Please install Node.js %NODE_VERSION% with npm and re-run this script.
    exit /b 1
)
set "NODE_DIST=node-%NODE_VERSION%-win-x64"
set "TOOL_URL=https://nodejs.org/dist/%NODE_VERSION%/%NODE_DIST%.zip"
call :download_tool
if errorlevel 1 exit /b %errorlevel%
set "NODE_HOME=%TOOL_DIR%\%NODE_DIST%"
if not exist "%NODE_HOME%\node.exe" exit /b 1
if not exist "%NODE_HOME%\npm.cmd" exit /b 1
set "PATH=%NODE_HOME%;%PATH%"
echo Temporary Node.js and npm setup complete.
exit /b 0

:download_tool
set "TOOL_DIR=%TEMP%\dissect-install-%RANDOM%-%RANDOM%"
mkdir "%TOOL_DIR%"
if errorlevel 1 exit /b %errorlevel%
echo Downloading %TOOL_URL%...
powershell -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; $zip=Join-Path $env:TOOL_DIR 'tool.zip'; Invoke-WebRequest -UseBasicParsing -Uri $env:TOOL_URL -OutFile $zip; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($zip, $env:TOOL_DIR)"
exit /b %errorlevel%
