@echo off
setlocal
cd /d "%~dp0"
echo === Building NOVA AI Windows Companion Installer ===
call ..\build_exe.bat
if errorlevel 1 (
  echo PyInstaller step failed. Stopping.
  exit /b 1
)

set ISCC_PATH=
if exist "%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe" set "ISCC_PATH=%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe"
if exist "%ProgramFiles%\Inno Setup 6\ISCC.exe" set "ISCC_PATH=%ProgramFiles%\Inno Setup 6\ISCC.exe"
if not defined ISCC_PATH (
  where iscc >nul 2>nul && set "ISCC_PATH=iscc"
)

if not defined ISCC_PATH (
  echo.
  echo Inno Setup 6 (ISCC.exe) was not found on this PC.
  echo Install it from https://jrsoftware.org/isinfo.php and re-run this script.
  echo Your standalone executable is already built at: ..\dist\NovaAICompanion.exe
  exit /b 1
)

"%ISCC_PATH%" NovaAICompanion.iss
if exist "output\NovaAICompanionSetup.exe" (
  echo.
  echo SUCCESS: Built installer\output\NovaAICompanionSetup.exe
) else (
  echo.
  echo ERROR: Installer compilation failed.
  exit /b 1
)
endlocal
