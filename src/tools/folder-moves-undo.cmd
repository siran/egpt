@echo off
REM folder-moves-undo.cmd - launcher for folder-moves-undo.mjs.
REM Dry run (default):  folder-moves-undo.cmd
REM Undo one:           folder-moves-undo.cmd --apply <id>
REM Undo since a time:  folder-moves-undo.cmd --apply --all-since 2026-12-14T10:00
REM --apply is refused while this node's spine runs.
setlocal
node "%~dp0folder-moves-undo.mjs" %*
echo.
pause
