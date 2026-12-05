@echo off
setlocal
set "FYP_LOCAL_BACKUP_ALLOWED_ORIGINS=https://chai-huah-auto-service.vercel.app"
"D:\Tools\NodeJS\node-v22.23.5-win-x64\node.exe" "D:\FYP\scripts\local-backup-agent.js"
exit /b %ERRORLEVEL%
