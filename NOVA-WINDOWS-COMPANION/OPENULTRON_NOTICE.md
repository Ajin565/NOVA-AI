# OpenUltron Attribution Notice

NOVA AI's Windows 11 autonomous computer-use architecture incorporates and adapts selected open-source modules and engineering patterns from:

- **OpenUltron (`codeWithNitish01/OpenUltron`)**
  - Repository: https://github.com/codeWithNitish01/OpenUltron
  - Copyright 2026 Nitish
  - License: **Apache License, Version 2.0**
- **OpenJarvis** (upstream base of OpenUltron)
  - Repository: https://github.com/open-jarvis/OpenJarvis
  - Developed at Hazy Research and the Scaling Intelligence Lab, Stanford University
  - License: **Apache License, Version 2.0**

### Modules & Patterns Adapted
1. **`loop_guard.py` (and TypeScript mirror in `server/taskPlanner.ts`)**: SHA-256 repeated-call detection, ping-pong (`A-B-A-B`) cycling detection, per-tool poll budget, and warn-before-block guard (adapted from `src/ultron/agents/loop_guard.py`).
2. **`screen_text.py` + `ocr.ps1`**: Built-in Windows WinRT OCR fallback and multilingual secret/password field detection (`asks_for_secret`, extended with Tamil keywords) (adapted from `src/ultron/server/screen_text.py` and `ocr.ps1`).
3. **`pilot_stop.py`**: Hardware stop switch watching for double-`Esc` within 1 second or physical mouse movement during autonomous runs (adapted from `src/ultron/pilot_mode.py::_Stop`).
4. **Reliable Win32 foreground focus & normalized hotkey risk checks**: `AttachThreadInput` window focus sequence and modifier-sorted shortcut normalization (adapted from `src/ultron/server/desktop_control.py`).
5. **Dedicated Playwright background worker thread & UIA element naming**: Isolated single-thread Playwright sync worker (adapted from `src/ultron/server/browser_control.py::_Worker`) and human-readable `"Name (ControlType)"` formatting (adapted from `src/ultron/server/pilot_mode.py::_plain`).

OpenUltron and OpenJarvis are independent projects and are not affiliated with or endorsed by NOVA AI.
