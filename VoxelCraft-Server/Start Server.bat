@echo off
title VoxelCraft Server
cd /d "%~dp0"

if not exist "runtime\node.exe" (
  echo.
  echo   Missing runtime\node.exe - the server folder is incomplete.
  echo   Copy the whole VoxelCraft-Server folder again, including "runtime".
  echo.
  pause
  exit /b 1
)

"runtime\node.exe" "server\server.js" %*

echo.
echo   The server has stopped.
pause
