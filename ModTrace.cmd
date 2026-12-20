@echo off
setlocal
set "ModTracePort=38766"
if not "%~1"=="" set "ModTracePort=%~1"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0router\start.ps1" -DevDirectory "%LOCALAPPDATA%\ModTrace\dev" -Port "%ModTracePort%" -OfferUpgrade
if errorlevel 1 (
  pause
  exit /b 1
)
