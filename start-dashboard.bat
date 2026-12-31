@echo off
rem Starts a local web server for the dashboard and opens it in the default browser.
rem Close this window to stop the server.
title Interactive DDR
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0serve.ps1"
if errorlevel 1 pause
