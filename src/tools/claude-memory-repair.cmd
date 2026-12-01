@echo off
REM claude-memory-repair.cmd - launcher for claude-memory-repair.mjs.
REM Dry run (default):  claude-memory-repair.cmd
REM Apply:               claude-memory-repair.cmd --apply
setlocal
node "%~dp0claude-memory-repair.mjs" %*
echo.
pause
