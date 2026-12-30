# NOVA AI Windows Companion (Windows 11 Desktop Application)

Complete standalone Python desktop companion that connects your actual **Windows 10/11 PC** to your existing **NOVA AI** web application. The **Windows Companion is the ONLY source of the pairing code** — the web app never generates pairing codes or QR codes.

---

## Project Structure

```text
NOVA-WINDOWS-COMPANION/
├── main.py                       # App entry point, single-instance mutex, CLI & headless modes
├── companion_ui.py               # Windows 11 system tray UI displaying pairing code + controls
├── pairing_client.py             # Generates local pairing code, registers/claims with backend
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
    └── test_companion.py         # Automated unit + pairing/WS contract tests
```

---

## Exact Backend Protocol (No Duplicate Pairing System)

| Purpose | Exact Endpoint / Protocol |
|---|---|
| Register Windows Companion's local pairing code | `POST /api/companion/pair/request` |
| Verify code entered in NOVA AI web app (Owner Auth) | `POST /api/companion/pair/approve` |
| Claim issued credentials (with secret `pollToken`) | `POST /api/companion/pair/claim` |
| Refresh 15-min WebSocket access token | `POST /api/companion/token/refresh` |
| Authenticated live relay | `wss://<host>/api/companion/ws` (first frame `{"type":"auth","accessToken":"..."}` → awaits `auth_ok`) |

Default backend URL in `config.py`:
`https://ais-pre-vrb4e2see6rcd3v77qdzae-390378942324.asia-east1.run.app`

---

## Pairing Workflow (Manual Tray Code)

1. Launch **`NOVA AI Companion.exe`** on your Windows 11 PC.
2. It generates a secure pairing code locally (e.g., `NOVA-4829-K7`, valid for 10 minutes, single-use), registers it with the backend, and displays it directly in the **system tray menu** (`Pairing Code: NOVA-XXXX-XX`).
3. Right-click the tray icon and click **Copy Pairing Code** (or view it in **Connection Status**).
4. Sign in to **NOVA AI** in your browser, open the **Windows PC** panel in the header, paste the code into **"Enter Windows Companion Pairing Code"**, and click **Connect PC**.
5. Once the backend verifies the code, the Windows Companion claims its DPAPI-protected credentials (`%APPDATA%\NovaAICompanion\device_auth.json`), authenticates over encrypted `wss://`, and the web app switches from **Connecting** to **Connected** with your Windows device name.

---

## Build `NOVA AI Companion.exe` (on Windows 10/11)

1. Install **Python 3.11+** (enable *"Add Python to PATH"*).
2. Copy the `NOVA-WINDOWS-COMPANION\` folder to your Windows 11 PC.
3. Double-click **`build.bat`** to create `.venv`, install dependencies, generate `assets\nova_icon.ico`, run unit tests, and produce **`dist\NOVA AI Companion.exe`**.
4. *(Optional)* Double-click **`installer\build_installer.bat`** (requires [Inno Setup 6](https://jrsoftware.org/isinfo.php)) to produce **`installer\output\NOVA-AI-Companion-Setup.exe`**.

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
- `python main.py --headless` — terminal mode displaying the pairing code and waiting for web approval
- `python main.py --show-code` — registers and prints a fresh pairing code as JSON, then exits
- `python main.py --relay-url https://your-domain` — override backend URL
- `python main.py --unpair` — delete saved DPAPI credentials

---

## System Tray Menu

- **Status** (live Connected / Waiting for pairing / Connecting / Disconnected)
- **Pairing Code: NOVA-XXXX-XX** (click to copy when unpaired)
- **Start Companion**
- **Copy Pairing Code** / **Generate New Pairing Code**
- **Connection Status** & **Device Information**
- **Open Nova AI**
- **Emergency Stop**
- **Disconnect**
- **Start Automatically with Windows** (`HKCU\...\Run`)
- **View Logs** (`%APPDATA%\NovaAICompanion\companion.log`)
- **Exit**

---

## Security Design

- **Companion-generated CSPRNG pairing codes** (`secrets` module), single-use, 10-minute expiration, verified with hashed `pollToken`.
- **Strict action allowlist** matching `server/companionRelay.ts` (`COMPANION_ACTIONS`) — never executes arbitrary remote shell, PowerShell, or `cmd` commands.
- **Protected Windows processes** and **blocked dangerous shortcuts**.
- **Explicit user confirmation** required for sensitive actions and closing apps.
- **Screen capture upload is OFF by default.**

---

## Troubleshooting

| Symptom | Cause & Fix |
|---|---|
| Web app says **Pairing code not found or expired** | Copy the latest code from the Windows Companion tray menu (or click **Generate New Pairing Code** in the tray). Codes expire after 10 minutes and are single-use. |
| Tray says **Generating...** / cannot reach backend | Verify internet access and confirm `NOVA_RELAY_URL` matches your active app URL. Check **View Logs**. |
| Status stays **Disconnected** after pairing | Check outbound port `443` (`wss://`) access in firewall/proxy and click **Reconnect**. |
| Re-pair prompted after backend restart | If the server uses an ephemeral signing secret, re-pair once using the fresh code shown in the tray menu. |
