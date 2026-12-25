@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || goto :failed
for %%N in (node.exe) do set "NEARDROP_NODE=%%~$PATH:N"
if not defined NEARDROP_NODE goto :missing
"%NEARDROP_NODE%" -e "if (parseInt(process.versions.node, 10) < 20) process.exit(1)" >nul 2>&1
if errorlevel 1 goto :missing
"%NEARDROP_NODE%" server.js --background --open
set "NEARDROP_RESULT=%errorlevel%"
popd
if "%NEARDROP_RESULT%"=="0" exit /b 0
goto :failed

:missing
popd
echo Please install Node.js 20 or newer, then reopen this file.
:failed
echo NearDrop could not start.
pause
exit /b 1
