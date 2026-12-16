@echo off
chcp 65001 >nul
title KiaShell
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Falta instalar Node.js. Descargalo de https://nodejs.org ^(version LTS^) y volve a abrir este archivo.
  echo.
  pause
  exit /b 1
)
if not exist node_modules (
  echo   Preparando KiaShell por primera vez...
  call npm install --omit=dev
)
node src/cli.ts
pause
