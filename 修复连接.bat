@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "NEARDROP_SHELL=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "NEARDROP_REPAIR=%~dp0scripts\repair-network.ps1"
if /i "%~1"=="-CheckOnly" goto :check
if not "%~1"=="" exit /b 1
"%NEARDROP_SHELL%" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%NEARDROP_REPAIR%" -Repair
set "NEARDROP_RESULT=%errorlevel%"
pause
exit /b %NEARDROP_RESULT%

:check
"%NEARDROP_SHELL%" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%NEARDROP_REPAIR%" -CheckOnly
exit /b %errorlevel%
