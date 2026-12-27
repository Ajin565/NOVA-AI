# NOVA AI Windows Desktop Companion — Installation, Pairing & Troubleshooting Guide

## Architecture (No Port Forwarding Needed)

```
Google AI Studio (Browser)
        │  HTTPS / WSS (Firebase Owner Auth)
        ▼
NOVA AI Backend Relay (server.ts /api/companion/*)
        ▲  Outbound WSS + Short-lived Access Token (15 min TTL)
        │  (Encrypted TLS, zero open ports on your router)
NOVA AI Windows Companion (System Tray EXE on Windows 10/11)
```

---

## 1. Build the Windows Executable & Installer (on Windows 10/11)

> **Why built on Windows?** PyInstaller and Inno Setup compile native Windows `.exe` binaries (`NovaAICompanion.exe` and `NovaAICompanionSetup.exe`) and bind Windows APIs (`pywin32`, `pywinauto`, DPAPI). They must be built on a Windows 10/11 PC.

1. Install **Python 3.11+** (check *"Add Python to PATH"*).
2. Install **Inno Setup 6** (https://jrsoftware.org/isinfo.php) if you want the installable setup wizard (`NovaAICompanionSetup.exe`).
3. Download/copy the `windows_agent\` folder from this project to your Windows PC.
4. Double-click **`windows_agent\installer\build_installer.bat`**:
   - Creates `.venv` and installs all dependencies from `requirements.txt`.
   - Installs Playwright Chromium (enables automated Google Maps Satellite toggle & YouTube playback verification).
   - Packages `dist\NovaAICompanion.exe` (background tray app, no console window).
   - Compiles `installer\output\NovaAICompanionSetup.exe`.
5. Run **`NovaAICompanionSetup.exe`**:
   - Installs under `%LOCALAPPDATA%\Programs\NovaAICompanion` (no need to disable Windows Defender or UAC).
   - Adds Start Menu shortcut and clean **Uninstall** entry.
   - Optional **Desktop shortcut** and **Start automatically with Windows** (`HKCU\...\Run`).

### Quick Run Without Packaging (Development Mode)
```bat
cd windows_agent
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python -m playwright install chromium
python -m windows_agent.main --tray
```

---

## 2. Pair Your Windows PC with Google AI Studio (One-Time Setup)

1. Open **NOVA AI** in Google AI Studio and sign in as your owner account (`ajingd31@gmail.com`).
2. Click the **Windows PC** status badge at the top of the Live Agent screen, then click **CONNECT WINDOWS**.
3. The backend generates a unique temporary pairing code (e.g., `NOVA-4829-K7`, valid for **5 minutes**, single-use) and displays both the **pairing code** and a **QR code** directly in the web app.
4. Launch **NOVA AI Windows Companion** on your Windows PC from the Start Menu (or right-click the tray icon → **Check for Pairing Request**).
5. The Windows Companion automatically detects the pending pairing request, shows your account email and the matching pairing code, and asks you to approve.
6. Click **Approve & Connect** on your Windows PC (or pass `--pair-qr <json-or-file>` in headless mode).
7. Your Windows Companion saves its device credential (protected with Windows DPAPI in `%APPDATA%\NovaCompanion\device_auth.json`), fetches a 15-minute access token, and connects outbound over encrypted `wss://`.
8. The web header badge updates automatically from **Disconnected** → **Connecting** → **Connected**, displaying your Windows device name along with **Reconnect** and **Disconnect** controls.

---

## 3. Supported Real Commands (Tamil & English)

- *"Open Chrome."*
- *"Open Notepad and type Hello."* (opens Notepad, focuses editor, types, verifies text entry!)
- *"Open Notepad and type வணக்கம்."* (Unicode Tamil typing via clipboard backup/restore + `SendInput` fallback)
- *"Open Google Maps, search Chennai Airport, and switch to satellite view."*
- *"Open YouTube and play Fa Fa song."*
- *"Close Chrome."* / *"Switch to Word."* / *"Open Settings Bluetooth."*
- *"Write a leave letter in Tamil in Notepad."*
- *"Send an email to someone@example.com..."* (always pauses for explicit owner approval before sending)

---

## 4. Security & Emergency Stop

- **Allowlisted actions only** — no arbitrary shell/PowerShell execution from AI prompts.
- **Permission toggles** in both the Windows tray menu and the Google AI Studio popover:
  - Allow Mouse & Keyboard
  - Allow Browser Automation
  - Allow Screen Capture Upload (default: **OFF**)
- **Emergency Stop** button in both the tray menu and the Google AI Studio header popover immediately halts pending automation.
- **Sensitive actions** (sending emails, deleting files, installing software, purchases, irreversible actions) always require explicit confirmation.

---

## 5. External Credentials / Cloud Notes

- **`NOVA_RELAY_URL`**: Defaults to `https://ais-pre-vrb4e2see6rcd3v77qdzae-390378942324.asia-east1.run.app` in `windows_agent/config.py`. Override in `windows_agent/.env` if you deploy to another domain.
- **`COMPANION_SIGNING_SECRET`** (optional server secret in AI Studio Settings → Secrets): If unset, the backend uses a fresh random in-memory secret per server restart (meaning you would re-pair after a server restart; setting a stable secret keeps sessions across restarts).
- **SMTP credentials (`SMTP_USER`, `SMTP_PASSWORD`, `EMAIL_FROM`)**: Optional in `windows_agent/.env`, only needed for direct confirmed email sending (otherwise drafts open via `mailto:`).
- **Gemini API key (`GEMINI_API_KEY`)**: Kept strictly on the AI Studio server; only optionally needed inside `windows_agent/.env` for offline standalone local content generation.

---

## 6. Troubleshooting

| Issue | Cause & Fix |
|---|---|
| Badge stays **Disconnected** | Verify the tray app is running and `NOVA_RELAY_URL` matches your active app URL. Check **View Logs** in the tray menu. |
| Pairing code says **Expired / Not found** | Codes expire after 5 minutes and are single-use. Click **New Code** or **CONNECT WINDOWS** in the Nova AI web app to issue a fresh pairing session. |
| Google Maps didn't toggle Satellite automatically | Run `python -m playwright install chromium` so Playwright can click the Layers/Satellite UI control directly. |
| Notepad opens but typing isn't verified | Keep the Notepad window unfocused-free for ~1s while NOVA enters text; check that **Allow Mouse & Keyboard** is checked. |
| Server restarted and PC asks to pair again | Set a persistent `COMPANION_SIGNING_SECRET` in server environment secrets. Note that Cloud Run single-instance temp storage resets on cold redeploy. |
