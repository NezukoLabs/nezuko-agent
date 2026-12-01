@echo off
chcp 65001 >nul
node "%~dp0launcher.mjs" stop
if errorlevel 1 pause
