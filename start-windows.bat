@echo off
REM Double-click this file to start Stock Book. Keep this window open while the shop uses the app.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js is not installed on this computer.
  echo Install it from https://nodejs.org  ^(choose "LTS"^), then double-click this file again.
  echo.
  pause
  exit /b 1
)
node server.js
pause
