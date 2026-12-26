@echo off
rem One-command setup for Civilization III: Conquests (WebAssembly).
rem Includes C3X R28 by default; pass --no-c3x for vanilla Civ 3.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\setup_wasm.ps1" %*
exit /b %ERRORLEVEL%
