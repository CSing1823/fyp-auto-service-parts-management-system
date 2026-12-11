@echo off
setlocal
rem One Agent for both the local dashboard (npm start) and the Vercel site.
rem http://127.0.0.1:5501 is only accepted in development mode, which also routes its tickets to the local backend.
set "FYP_LOCAL_BACKUP_DEVELOPMENT_MODE=true"
set "FYP_LOCAL_BACKUP_ALLOWED_ORIGINS=http://127.0.0.1:5501,https://chai-huah-auto-service.vercel.app"
"D:\Tools\NodeJS\node-v22.23.5-win-x64\node.exe" "D:\FYP\scripts\local-backup-agent.js"
exit /b %ERRORLEVEL%
