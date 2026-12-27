@echo off
setlocal
cd /d "%~dp0.."

if not exist "windows_agent\.venv\Scripts\python.exe" (
    echo Creating Python virtual environment...
    python -m venv windows_agent\.venv
)

echo Installing/updating dependencies...
windows_agent\.venv\Scripts\python.exe -m pip install --upgrade pip >nul
windows_agent\.venv\Scripts\pip.exe install -r windows_agent\requirements.txt

echo Starting NOVA AI Windows Companion Bridge on http://127.0.0.1:8765 ...
windows_agent\.venv\Scripts\python.exe -m windows_agent --bridge
pause
