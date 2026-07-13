@echo off
title duck bridge (127.0.0.1:8791)
cd /d "%~dp0"
:loop
node duck_bridge.js
echo.
echo [bridge] process exited — restarting in 3s… (Ctrl+C to stop)
timeout /t 3 /nobreak >nul
goto loop
