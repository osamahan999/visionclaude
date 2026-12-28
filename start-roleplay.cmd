@echo off
rem Opens the private chat page: the model runs on beast through an encrypted connection, the voice on this PC.
title Private chat - close this window when you are done
echo Connecting to beast and starting the voice...
start "" /b E:\abl\orpheus\venv\Scripts\python.exe "%~dp0ClaudeVision\roleplay\voice.py"
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for ($i = 0; $i -lt 40; $i++) { try { $c = New-Object Net.Sockets.TcpClient('127.0.0.1', 8799); $c.Close(); Start-Process 'http://localhost:8799'; break } catch { Start-Sleep -Milliseconds 500 } }"
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:8799:127.0.0.1:8790 beast
echo.
echo The connection ended. If the page is already open in another window, use that one.
pause
