# NOVA AI — Windows Personal AI System Control Agent

Real Windows 10/11 automation backend that runs locally on your PC and connects securely to your single **NOVA AI Live Voice Agent** web interface over `http://127.0.0.1:8765`.

## What Works on Windows 10/11
- **Dynamic App Discovery (`app_discovery.py`)**: Scans Windows Registry (`App Paths`), Start Menu `.lnk` shortcuts, `PATH`, and UWP apps (`Get-StartApps`), plus Tamil/English aliases and Windows Settings deep links (e.g., `ms-settings:bluetooth`).
- **Real Window & Process Control (`window_control.py`)**: Launches, verifies window appearance, gracefully closes, focuses/switches, minimizes, maximizes, and restores windows via `win32gui` and `psutil` (blocks terminating critical Windows/security processes).
- **Real Mouse, Keyboard & Unicode Tamil Typing (`input_engine.py`)**: Moves/clicks/double-clicks/right-clicks/scrolls via `pyautogui`, enforces a safe hotkey allowlist, and types **Tamil Unicode** reliably using clipboard backup/restore + `Ctrl+V` with a Win32 UTF-16 `SendInput` (`KEYEVENTF_UNICODE`) fallback.
- **Screen Understanding (`screen_observer.py`)**: Reads the active foreground window title and UI Automation accessibility controls via `pywinauto`. Screenshot upload is **off by default** (`NOVA_ALLOW_SCREEN_UPLOAD=false`).
- **Intelligent Writing (`content_writer.py`)**: Preserves requested language (`Tamil command -> Tamil writing`, `English command -> English writing`, or explicit override) using `GEMINI_API_KEY` from `.env`, opens the target app, and types the text.
- **Email Composition & Confirmation Gate (`email_service.py`)**: Validates recipients, opens a real draft (`mailto:`), and **never sends via SMTP without explicit confirmation ID approval**.
- **Voice / CLI Modes (`main.py`)**: Supports `--bridge` (default for NOVA AI web integration), `--cli`, and `--voice` (Tamil/English via `SpeechRecognition` + `pyttsx3`).

## Installation on Windows 10/11
1. Install **Python 3.10+** (check *"Add Python to PATH"*).
2. Copy `windows_agent/.env.example` to `windows_agent/.env` and add your keys if needed.
3. Double-click `windows_agent/start_nova_windows.bat` (or run manually):
   ```powershell
   python -m venv windows_agent\.venv
   windows_agent\.venv\Scripts\activate
   pip install -r windows_agent\requirements.txt
   python -m windows_agent --bridge
   ```
4. The bridge listens strictly on `http://127.0.0.1:8765` and auto-generates a private pairing token at `windows_agent/.nova_pairing_token`.

## Auto-Start at Windows Login (Optional)
Press `Win + R`, type `shell:startup`, and drop a shortcut pointing to `windows_agent\start_nova_windows.bat`.

## Required Permissions & External Setup
- **Windows Accessibility / UI Automation**: Required by `pywinauto` to read controls inside desktop apps.
- **Microphone Permission**: Required only for `--voice` mode.
- **Gmail / SMTP (`SMTP_USER`, `SMTP_PASSWORD`)**: Required only for direct email sending (use an App Password, never your main login password).
- **Gemini API (`GEMINI_API_KEY`)**: Required for AI document generation inside `content_writer.py`.
- **Privacy**: Set `NOVA_ALLOW_SCREEN_UPLOAD=true` only when you explicitly want screenshots sent over the bridge.

## Run Automated Tests
```bash
python3 -m unittest discover -s windows_agent/tests -v
```
*(Platform-independent discovery, Tamil Unicode selection, security gates, email confirmation, dedup, and HTTP bridge auth tests run on Windows, Linux, and macOS. Live OS launch/mouse/UIA execution runs on Windows 10/11.)*
