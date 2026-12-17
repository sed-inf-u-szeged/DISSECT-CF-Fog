# Runs the real Windows installer with mock Java, Node.js, Maven and npm commands.
$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$fixture = Join-Path $tempRoot ('dissect install test ' + [guid]::NewGuid().ToString('N'))
$modules = Join-Path $fixture 'modules'
$bin = Join-Path $fixture 'bin'
$trace = Join-Path $fixture 'steps.log'
$environmentNames = @('Path', 'JAVA_HOME', 'JAVACMD', 'DISSECT_TEST_NODE', 'DISSECT_TEST_ROOT',
    'DISSECT_TEST_TRACE', 'DISSECT_TEST_FAIL_STEP', 'DISSECT_TEST_EXIT_CODE')
$savedEnvironment = @{}
foreach ($name in $environmentNames) {
    $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}

function Write-Stub($Path, $Content) {
    Set-Content -LiteralPath $Path -Value $Content -Encoding Ascii
}

$steps = @(
    @{ Id = 'root-maven'; Label = 'root Maven build (mvnw clean install)' }
    @{ Id = 'executor-maven'; Label = 'executor Maven build (mvnw clean package)' }
    @{ Id = 'frontend-install'; Label = 'frontend dependency installation (npm install)' }
    @{ Id = 'frontend-build'; Label = 'frontend build (npm run build)' }
    @{ Id = 'backend-install'; Label = 'backend dependency installation (npm install)' }
)

function Test-Install($FailedIndex = -1) {
    if (Test-Path -LiteralPath $trace) { Remove-Item -LiteralPath $trace }
    $expectedCode = 0
    $failedLabel = $null
    if ($FailedIndex -ge 0) {
        $expectedCode = 40 + $FailedIndex
        $env:DISSECT_TEST_FAIL_STEP = $steps[$FailedIndex].Id
        $failedLabel = $steps[$FailedIndex].Label
    } else {
        $env:DISSECT_TEST_FAIL_STEP = 'none'
    }
    $env:DISSECT_TEST_EXIT_CODE = [string]$expectedCode

    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $env:ComSpec
    $start.Arguments = '/d /c call modules\install.bat'
    $start.WorkingDirectory = $fixture
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.RedirectStandardInput = $true
    $process = [Diagnostics.Process]::Start($start)
    try {
        $process.StandardInput.Close()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(30000)) {
            $process.Kill()
            throw 'install.bat did not exit within 30 seconds.'
        }
        $stdoutText = $stdout.GetAwaiter().GetResult()
        $stderrText = $stderr.GetAwaiter().GetResult()
        $exitCode = $process.ExitCode
    } finally {
        $process.Dispose()
    }

    $last = if ($FailedIndex -ge 0) { $FailedIndex } else { $steps.Count - 1 }
    $expected = $steps[0..$last].Id -join ','
    $actual = if (Test-Path -LiteralPath $trace) { (Get-Content -LiteralPath $trace) -join ',' } else { '' }
    if ($exitCode -ne $expectedCode -or $actual -cne $expected) {
        throw "Expected exit $expectedCode and [$expected]; got exit $exitCode and [$actual].$([Environment]::NewLine)$stdoutText$stderrText"
    }

    $success = $stdoutText.Contains('All dependencies installed successfully!')
    if ($FailedIndex -lt 0) {
        if (-not $success -or $stderrText.Contains('Installation failed')) { throw 'Incorrect success message.' }
        Write-Output 'PASS: all five steps completed in order.'
    } else {
        $expectedError = "Installation failed while $failedLabel [exit code $expectedCode]."
        if ($success -or -not $stderrText.Contains($expectedError)) {
            throw "Expected error on stderr: $expectedError. Actual: $stderrText"
        }
        Write-Output "PASS: $failedLabel returned $expectedCode and stopped the installer."
    }
}

try {
    foreach ($rel in @('bin', 'modules\executor', 'modules\webapp\frontend', 'modules\webapp\backend')) {
        New-Item -ItemType Directory -Path (Join-Path $fixture $rel) -Force | Out-Null
    }
    Copy-Item -LiteralPath (Join-Path $repo 'modules\install.bat') -Destination $modules
    Copy-Item -LiteralPath (Join-Path $repo '.nvmrc') -Destination $fixture

    $env:JAVA_HOME = ''
    $env:JAVACMD = Join-Path $bin 'java.cmd'
    $env:Path = "$bin;$env:Path"
    $env:DISSECT_TEST_NODE = 'v' + (Get-Content -Raw -LiteralPath (Join-Path $fixture '.nvmrc')).Trim()
    $env:DISSECT_TEST_ROOT = $fixture
    $env:DISSECT_TEST_TRACE = $trace

    Write-Stub (Join-Path $bin 'java.cmd') @'
@echo openjdk version "21.0.1"
'@
    Write-Stub (Join-Path $bin 'javac.cmd') '@echo javac 21.0.1'
    Write-Stub (Join-Path $bin 'node.cmd') '@echo %DISSECT_TEST_NODE%'
    Write-Stub (Join-Path $bin 'record-step.cmd') @'
@echo off
>> "%DISSECT_TEST_TRACE%" echo %~1
if "%~1"=="%DISSECT_TEST_FAIL_STEP%" exit /b %DISSECT_TEST_EXIT_CODE%
exit /b 0
'@
    Write-Stub (Join-Path $fixture 'mvnw.cmd') @'
@echo off
if /I "%CD%|%*"=="%DISSECT_TEST_ROOT%|clean install" goto root
if /I "%CD%|%*"=="%DISSECT_TEST_ROOT%\modules\executor|clean package" goto executor
exit /b 97
:root
call "%DISSECT_TEST_ROOT%\bin\record-step.cmd" root-maven
exit /b %errorlevel%
:executor
call "%DISSECT_TEST_ROOT%\bin\record-step.cmd" executor-maven
exit /b %errorlevel%
'@
    Write-Stub (Join-Path $bin 'npm.cmd') @'
@echo off
if /I "%CD%|%*"=="%DISSECT_TEST_ROOT%\modules\webapp\frontend|install" goto frontend_install
if /I "%CD%|%*"=="%DISSECT_TEST_ROOT%\modules\webapp\frontend|run build" goto frontend_build
if /I "%CD%|%*"=="%DISSECT_TEST_ROOT%\modules\webapp\backend|install" goto backend_install
exit /b 98
:frontend_install
call "%DISSECT_TEST_ROOT%\bin\record-step.cmd" frontend-install
exit /b %errorlevel%
:frontend_build
call "%DISSECT_TEST_ROOT%\bin\record-step.cmd" frontend-build
exit /b %errorlevel%
:backend_install
call "%DISSECT_TEST_ROOT%\bin\record-step.cmd" backend-install
exit /b %errorlevel%
'@

    Test-Install
    for ($i = 0; $i -lt $steps.Count; $i++) { Test-Install $i }
} finally {
    foreach ($name in $environmentNames) {
        [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name], 'Process')
    }
    if (Test-Path -LiteralPath $fixture) {
        $resolved = (Resolve-Path -LiteralPath $fixture).Path
        if ([IO.Path]::GetDirectoryName($resolved).TrimEnd('\') -ne $tempRoot.TrimEnd('\') -or
            [IO.Path]::GetFileName($resolved) -notmatch '^dissect install test [0-9a-f]{32}$') {
            throw "Refusing to remove unexpected test directory: $resolved"
        }
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
