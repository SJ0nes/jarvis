@echo off
rem Restarts Jarvis: waits 5 seconds, closes it, waits until it has gone, then opens it again the
rem way the Start menu shortcut does (this folder's electron.exe with the repo folder). No rebuild:
rem run `npm run build` first. Start it outside Jarvis's own process tree, for example with
rem `explorer.exe <path to this file>`, or closing Jarvis ends this script too.
rem Progress goes to %TEMP%\jarvis-restart.log.
setlocal
for %%I in ("%~dp0..") do set "REPO=%%~fI"
set "EXE=%REPO%\node_modules\electron\dist\electron.exe"
set "LOG=%TEMP%\jarvis-restart.log"
echo %DATE% %TIME% restart asked> "%LOG%"
timeout /t 5 /nobreak >nul

rem No /F: Jarvis gets to shut its sessions down. Give up after 90 seconds and leave it running.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$mine = { @(Get-CimInstance -ClassName Win32_Process | Where-Object { $_.Name -eq 'electron.exe' -and $_.ExecutablePath -eq $env:EXE }) }; foreach ($p in (& $mine | Where-Object { $_.CommandLine -notmatch '--type=' })) { taskkill /PID $p.ProcessId | Out-Null }; for ($i = 0; $i -lt 90; $i++) { if ((& $mine).Count -eq 0) { exit 0 }; Start-Sleep -Seconds 1 }; exit 1"
if errorlevel 1 (
  echo %DATE% %TIME% Jarvis was still running after 90 seconds; not restarted.>> "%LOG%"
  exit /b 1
)
echo %DATE% %TIME% closed>> "%LOG%"

set ELECTRON_RUN_AS_NODE=
start "" /D "%REPO%" "%EXE%" "%REPO%"
echo %DATE% %TIME% started>> "%LOG%"
exit /b 0
