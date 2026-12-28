@echo off
rem Opens the private chat page. The model runs on beast; this window is the encrypted connection to it.
title Private chat - close this window when you are done
echo Connecting to beast...
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for ($i = 0; $i -lt 40; $i++) { try { $c = New-Object Net.Sockets.TcpClient('127.0.0.1', 8790); $c.Close(); Start-Process 'http://localhost:8790'; break } catch { Start-Sleep -Milliseconds 500 } }"
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:8790:127.0.0.1:8790 beast
echo.
echo The connection ended. If the page is already open in another window, use that one.
pause
