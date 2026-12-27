# NOVA AI Windows Companion (Windows 11 Desktop Application)

Complete standalone Python desktop companion that connects your actual **Windows 10/11 PC** to your existing **NOVA AI** web application using the exact existing pairing, authentication, and WebSocket relay APIs.

---

## Project Structure

```text
NOVA-WINDOWS-COMPANION/
├── main.py                       # App entry point, single-instance mutex, CLI/QR/headless modes
├── companion_ui.py               # Windows 11 system tray UI & Tkinter approval/status dialogs
├── pairing_client.py             # Auto-detect pending pairing, verify code, QR pairing, token refresh
├── websocket_client.py           # Authenticated outbound WSS client, heartbeat & auto-reconnect
├── system_control.py             # Allowlisted Windows app/window/input/browser control + confirmation gates
├── config.py                     # Relay URL defaults, DPAPI credential storage, logging, HKCU startup
├── requirements.txt              # Python dependencies
├── build.bat                     # Builds dist\NOVA AI Companion.exe via PyInstaller
├── nova_ai_companion.spec        # PyInstaller packaging spec
├── .env.example                  # Optional relay/device overrides (zero secrets)
├── assets/
│   └── generate_icon.py          # Generates multi-resolution assets\nova_icon.ico
├── installer/
│   ├── NovaAICompanion.iss       # Inno Setup 6 Windows installer configuration
│   └── build_installer.bat       # Builds EXE + NOVA-AI-Companion-Setup.exe
└── tests/
    └── test_companion.py         # Automated unit + mock backend pairing/WS integration tests
```

---

## Exact Existing Backend Compatibility (No Invented Endpoints)

| Purpose | Exact Endpoint / Protocol |
|---|---|
| Auto-detect pending pairing request | `GET /api/companion/pair/pending` (`Cache-Control: no-store`) |
| Confirm pairing code / QR payload | `POST /api/companion/pair/confirm` |
| Refresh 15-min WebSocket access token | `POST /api/companion/token/refresh` (reads `accessTokenExpiresAt`) |
| Authenticated live relay | `wss://<host>/api/companion/ws` (first frame `{"type":"auth","accessToken":"..."}` within 8s → awaits `auth_ok`) |

Default backend URL in `config.py`:
`https://ais-pre-vrb4e2see6rcd3v77qdzae-390378942324.asia-east1.run.app`

No new backend endpoints are required — everything matches `server.ts` and `server/companionRelay.ts` verbatim.

---

## Build `NOVA AI Companion.exe` (on Windows 10/11)

1. Install **Python 3.11+** (enable *"Add Python to PATH"*).
2. Copy the `NOVA-WINDOWS-COMPANION\` folder to your Windows 11 PC.
3. Double-click **`build.bat`**:
   - Creates `.venv`
   - Installs dependencies from `requirements.txt` (including `pywin32`)
   - Generates `assets\nova_icon.ico`
   - Runs all unit tests
   - Builds **`dist\NOVA AI Companion.exe`** (windowless system tray app)
4. *(Optional)* Double-click **`installer\build_installer.bat`** (requires [Inno Setup 6](https://jrsoftware.org/isinfo.php)) to produce **`installer\output\NOVA-AI-Companion-Setup.exe`**:
   - Installs per-user into `%LOCALAPPDATA%\Programs\NovaAICompanion`
   - Creates Start Menu shortcut + clean **Uninstall** entry
   - Optional Desktop shortcut and **Start automatically with Windows** (`HKCU\...\Run`)
   - Never disables Windows Defender or UAC

---

## Run Without Packaging (Development Mode)

```bat
cd NOVA-WINDOWS-COMPANION
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python main.py
```

### Useful CLI Flags
- `python main.py --headless` — terminal mode with interactive `[y/N]` pairing approval
- `python main.py --check-once` — probes `/api/companion/pair/pending` and prints status JSON
- `python main.py --pair-qr "<json-or-file>"` — validates and confirms a QR pairing payload directly
- `python main.py --pair-qr-image "<screenshot.png>"` — decodes QR image (requires optional `pyzbar` or `opencv-python`)
- `python main.py --relay-url https://your-domain` — override backend URL
- `python main.py --unpair` — delete saved DPAPI credentials

---

## Pairing Workflow (Automatic — No Manual Credentials)

1. Sign in to **NOVA AI** in your browser and click **CONNECT WINDOWS** in the header popover.
2. The web app generates a unique 5-minute single-use code (`NOVA-XXXX-XX`) and scannable QR code.
3. Launch **`NOVA AI Companion.exe`** (system tray).
4. It automatically detects the pending request, opens an **Approve Pairing Request** dialog showing your account email and the matching code.
5. Click **Approve & Connect** on your Windows PC.
6. Device credentials are saved securely with **Windows DPAPI** (`%APPDATA%\NovaAICompanion\device_auth.json`), a 15-minute access token is used to authenticate over encrypted `wss://`, and both tray icon and web header update to **Connected** showing your Windows device name.

---

## System Tray Menu

- **Status** (live Connected / Waiting for pairing / Connecting / Disconnected)
- **Start Companion**
- **Connection Status** (live view, Check Pairing, QR Image, Paste QR JSON, Reconnect, Disconnect, Unpair PC, Permissions)
- **Device Information** (Device Name, OS, App Version, Device ID, Owner Email, Backend URL)
- **Open Nova AI**
- **Emergency Stop** (immediately halts active operations)
- **Disconnect** (closes WS while keeping pairing for instant Reconnect)
- **Start Automatically with Windows** (HKCU Run toggle)
- **View Logs** (`%APPDATA%\NovaAICompanion\companion.log`)
- **Exit**

---

## Security Design

- **Strict action allowlist** matching `server/companionRelay.ts` (`COMPANION_ACTIONS`) — never executes arbitrary remote shell, PowerShell, or `cmd` commands.
- **Protected Windows processes** (`explorer.exe`, `winlogon.exe`, `csrss.exe`, `lsass.exe`, `MsMpEng.exe`, etc.) cannot be closed remotely.
- **Blocked dangerous shortcuts** (`ctrl+alt+del`, `alt+f4`, `win+l`, `win+r`, etc.).
- **User confirmation prompts** required for sensitive actions and closing apps.
- **Screen capture upload is OFF by default.**
- **Zero hardcoded pairing codes or secrets.**

---

## Troubleshooting

| Symptom | Cause & Fix |
|---|---|
| Stays **Waiting for pairing** | Click **CONNECT WINDOWS** in the NOVA AI web app first, then click **Check Pairing** in the tray dialog. Verify `NOVA_RELAY_URL` matches your active app URL. |
| Pairing says **Expired (HTTP 410)** | Pairing codes expire after 5 minutes and are single-use. Click **New Code** in NOVA AI. |
| **HTTP 403 mismatch** | The code did not match the backend session. Approve only the latest active request. |
| Status stays **Disconnected** after pairing | Check internet/firewall access to outbound port `443` (`wss://`) and open **View Logs** from the tray menu. |
| Re-pair prompted after backend restart | If the server uses an ephemeral signing secret, re-pair once after server restarts (or configure `COMPANION_SIGNING_SECRET` on the backend). |
| QR Image option says missing package | Install optional `pyzbar` or `opencv-python`, or simply use automatic detection / **Paste QR JSON**. |
