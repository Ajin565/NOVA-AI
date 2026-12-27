@echo off
setlocal
cd /d "%~dp0"
echo === Building NOVA AI Windows Desktop Companion EXE ===
if not exist ".venv\Scripts\python.exe" (
  echo Creating virtual environment...
  python -m venv .venv
)
call .venv\Scripts\activate.bat
python -m pip install --upgrade pip
pip install -r requirements.txt
echo Installing Playwright Chromium browser support (optional, for automated Maps/YouTube)...
python -m playwright install chromium || echo Warning: Playwright browser install skipped.
echo Running PyInstaller...
pyinstaller --clean --noconfirm nova_companion.spec
if exist "dist\NovaAICompanion.exe" (
  echo.
  echo SUCCESS: Built dist\NovaAICompanion.exe
) else (
  echo.
  echo ERROR: Build failed. Check output above.
  exit /b 1
)
endlocal
