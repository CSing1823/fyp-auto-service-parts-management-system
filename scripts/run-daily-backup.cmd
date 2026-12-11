@echo off
rem Launcher for the "FYP MongoDB Daily Backup" scheduled task.
rem Task Scheduler does not get the terminal's PATH, so node and the MongoDB Database Tools are set here.
setlocal
set "NODE_DIR=D:\Tools\NodeJS\node-v22.23.5-win-x64"
set "MONGO_TOOLS_DIR=D:\Tools\MongoDB\DatabaseTools"
set "PATH=%NODE_DIR%;%MONGO_TOOLS_DIR%;%PATH%"
cd /d "D:\FYP" || exit /b 1
"%NODE_DIR%\node.exe" "D:\FYP\scripts\backup-database.js"
exit /b %ERRORLEVEL%
