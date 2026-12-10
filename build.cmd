@echo off
REM Double-click to build. Optional args, e.g.: build.cmd portable
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0build.ps1" %*
pause
