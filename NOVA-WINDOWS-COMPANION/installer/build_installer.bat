@echo off
setlocal
cd /d "%~dp0\.."

echo [1/2] Building NOVA AI Companion.exe...
call build.bat
if errorlevel 1 exit /b 1

echo [2/2] Compiling Windows Setup Installer with Inno Setup 6...
set "ISCC=C:\Program Files (x86)\Inno Setup 6\ISCC.exe"
if not exist "%ISCC%" set "ISCC=C:\Program Files\Inno Setup 6\ISCC.exe"
if not exist "%ISCC%" (
    where iscc >nul 2>nul
    if errorlevel 1 (
        echo [INFO] Inno Setup 6 was not found.
        echo Install it from https://jrsoftware.org/isinfo.php then re-run this script.
        echo Your standalone executable is already ready at: dist\NOVA AI Companion.exe
        exit /b 0
    )
    set "ISCC=iscc"
)

"%ISCC%" "installer\NovaAICompanion.iss"
if errorlevel 1 (
    echo [ERROR] Installer compilation failed.
    exit /b 1
)

echo.
echo [DONE] Installer created at: installer\output\NOVA-AI-Companion-Setup.exe
endlocal
