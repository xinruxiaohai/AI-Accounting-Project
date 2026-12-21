@echo off
cd /d "%~dp0"
python tools/quickstart.py --demo
if errorlevel 1 pause
