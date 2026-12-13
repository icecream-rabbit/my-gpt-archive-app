@echo off
title My GPT Archive - Local Server
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo Node.js 22.6+ ^(recommended 22.18+ LTS or 24+^) is required to run My GPT Archive.
  echo Please install Node.js from https://nodejs.org/
  pause
  exit /b 1
)

node -e "const [maj,min]=process.versions.node.split('.').map(Number); if (maj<22||(maj===22&&min<6)) { console.error('Unsupported Node.js version v'+process.versions.node+'. Node.js 22.6.0+ is required (22.18+ LTS or 24+ recommended).'); process.exit(2); }"
if %errorlevel% neq 0 (
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Installing dependencies for first launch...
  call npm install --include=dev
  if %errorlevel% neq 0 (
    echo Failed to install dependencies. Please check your internet connection and retry.
    pause
    exit /b 1
  )
)

if not exist "dist\index.html" (
  echo Building My GPT Archive interface...
  call npm run build
  if %errorlevel% neq 0 (
    echo Failed to build My GPT Archive interface.
    pause
    exit /b 1
  )
)

echo Starting My GPT Archive on http://localhost:3000 ...
echo Keep this window open while using the archive, or click "Stop Local Server" in Settings.
node scripts/launcher.mjs
pause
