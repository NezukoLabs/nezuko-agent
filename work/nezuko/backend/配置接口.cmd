@echo off
chcp 65001 >nul
node "%~dp0launcher.mjs" config
if errorlevel 1 pause
