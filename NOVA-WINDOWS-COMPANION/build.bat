@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo ================================================================
echo   NOVA AI Windows Companion - Build Script (Windows 10/11)
echo ================================================================
echo.

where python >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Python 3.11+ was not found in PATH.
    echo Install Python from https://www.python.org/downloads/ and check "Add Python to PATH".
    exit /b 1
)

echo [1/5] Creating Python virtual environment (.venv)...
if not exist ".venv\Scripts\python.exe" (
    python -m venv .venv
    if errorlevel 1 (
        echo [ERROR] Failed to create virtual environment.
        exit /b 1
    )
)

echo [2/5] Upgrading pip and installing dependencies from requirements.txt...
".venv\Scripts\python.exe" -m pip install --upgrade pip
if errorlevel 1 exit /b 1
".venv\Scripts\python.exe" -m pip install -r requirements.txt
if errorlevel 1 (
    echo [ERROR] Failed to install required Python packages.
    exit /b 1
)

echo [3/5] Generating application icon asset (assets\nova_icon.ico)...
".venv\Scripts\python.exe" assets\generate_icon.py
if errorlevel 1 (
    echo [WARN] Could not generate icon asset; building without custom icon.
)

echo [4/5] Running automated unit tests before packaging...
".venv\Scripts\python.exe" -m unittest discover -s tests -v
if errorlevel 1 (
    echo [ERROR] Unit tests failed. Aborting build.
    exit /b 1
)

echo [5/5] Building "dist\NOVA AI Companion.exe" with PyInstaller...
".venv\Scripts\python.exe" -m PyInstaller --clean --noconfirm nova_ai_companion.spec
if errorlevel 1 (
    echo [ERROR] PyInstaller build failed.
    exit /b 1
)

copy /Y ".env.example" "dist\.env.example" >nul 2>nul

echo.
echo ================================================================
echo   BUILD COMPLETE: dist\NOVA AI Companion.exe
echo ================================================================
echo   Run "dist\NOVA AI Companion.exe" directly, or run
echo   "installer\build_installer.bat" to build the Setup wizard.
echo.
endlocal
