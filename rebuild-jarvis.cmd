@echo off
rem Closes Jarvis, rebuilds it and opens it again. The window stays open so the message can be read.
node "%~dp0scripts\rebuild.ts"
set "code=%errorlevel%"
pause
exit /b %code%
