"""Dynamic Windows installed application discovery (Registry, Start Menu, PATH, UWP)."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import asdict, dataclass
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any


@dataclass
class DiscoveredApp:
    name: str
    executable: str | None = None
    launch_target: str = ""
    launch_method: str = "path"  # exe | shortcut | uwp | protocol | alias
    source: str = "registry"
    aliases: list[str] | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


# Built-in Windows protocol/alias entries + Tamil/English friendly synonyms
BUILTIN_ALIASES: dict[str, dict[str, Any]] = {
    "notepad": {
        "name": "Notepad",
        "executable": "notepad.exe",
        "launch_target": "notepad.exe",
        "launch_method": "exe",
        "aliases": ["notepad", "note pad", "text editor", "நோட்பேட்"],
    },
    "chrome": {
        "name": "Google Chrome",
        "executable": "chrome.exe",
        "launch_target": "chrome.exe",
        "launch_method": "exe",
        "aliases": ["chrome", "google chrome", "குரோம்"],
    },
    "edge": {
        "name": "Microsoft Edge",
        "executable": "msedge.exe",
        "launch_target": "msedge.exe",
        "launch_method": "exe",
        "aliases": ["edge", "microsoft edge", "browser"],
    },
    "settings": {
        "name": "Windows Settings",
        "executable": None,
        "launch_target": "ms-settings:",
        "launch_method": "protocol",
        "aliases": ["settings", "windows settings", "bluetooth", "wifi", "அமைப்புகள்"],
    },
    "calculator": {
        "name": "Calculator",
        "executable": "calc.exe",
        "launch_target": "calc.exe",
        "launch_method": "exe",
        "aliases": ["calculator", "calc", "கால்குலேட்டர்"],
    },
    "word": {
        "name": "Microsoft Word",
        "executable": "WINWORD.EXE",
        "launch_target": "winword.exe",
        "launch_method": "exe",
        "aliases": ["word", "microsoft word", "ms word", "doc", "வேர்ட்"],
    },
    "excel": {
        "name": "Microsoft Excel",
        "executable": "EXCEL.EXE",
        "launch_target": "excel.exe",
        "launch_method": "exe",
        "aliases": ["excel", "microsoft excel", "ms excel"],
    },
    "vscode": {
        "name": "Visual Studio Code",
        "executable": "code.cmd",
        "launch_target": "code",
        "launch_method": "exe",
        "aliases": ["vscode", "vs code", "visual studio code", "code"],
    },
    "whatsapp": {
        "name": "WhatsApp",
        "executable": None,
        "launch_target": "whatsapp:",
        "launch_method": "protocol",
        "aliases": ["whatsapp", "whats app", "வாட்ஸ்அப்"],
    },
    "paint": {
        "name": "Paint",
        "executable": "mspaint.exe",
        "launch_target": "mspaint.exe",
        "launch_method": "exe",
        "aliases": ["paint", "ms paint"],
    },
    "explorer": {
        "name": "File Explorer",
        "executable": "explorer.exe",
        "launch_target": "explorer.exe",
        "launch_method": "exe",
        "aliases": ["file explorer", "files", "explorer", "folder"],
    },
    "camera": {
        "name": "Camera",
        "executable": None,
        "launch_target": "microsoft.windows.camera:",
        "launch_method": "protocol",
        "aliases": ["camera", "cam", "கேமரா"],
    },
    "mail": {
        "name": "Mail",
        "executable": None,
        "launch_target": "mailto:",
        "launch_method": "protocol",
        "aliases": ["mail", "email", "outlook", "மெயில்"],
    },
    "youtube": {
        "name": "YouTube",
        "executable": None,
        "launch_target": "https://www.youtube.com",
        "launch_method": "protocol",
        "aliases": ["youtube", "yt", "யூடியூப்"],
    },
    "spotify": {
        "name": "Spotify",
        "executable": "Spotify.exe",
        "launch_target": "spotify:",
        "launch_method": "protocol",
        "aliases": ["spotify", "music", "ஸ்பாட்டிபை"],
    },
}

SETTINGS_DEEP_LINKS: dict[str, str] = {
    "bluetooth": "ms-settings:bluetooth",
    "wifi": "ms-settings:network-wifi",
    "wi-fi": "ms-settings:network-wifi",
    "network": "ms-settings:network",
    "display": "ms-settings:display",
    "sound": "ms-settings:sound",
    "apps": "ms-settings:appsfeatures",
    "update": "ms-settings:windowsupdate",
    "privacy": "ms-settings:privacy",
    "battery": "ms-settings:batterysaver",
    "storage": "ms-settings:storagesense",
}


class WindowsAppDiscovery:
    """Discovers installed Windows apps via Registry, Start Menu shortcuts, PATH, and UWP."""

    def __init__(self, *, is_windows: bool | None = None) -> None:
        self.is_windows = (sys.platform == "win32") if is_windows is None else is_windows
        self._cache: list[DiscoveredApp] = []

    def _scan_registry_app_paths(self) -> list[DiscoveredApp]:
        if not self.is_windows:
            return []
        found: list[DiscoveredApp] = []
        try:
            import winreg  # type: ignore[import-not-found]
        except ImportError:
            return []

        roots = [
            (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths"),
            (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths"),
        ]
        for hive, subkey in roots:
            try:
                with winreg.OpenKey(hive, subkey) as key:
                    count = winreg.QueryInfoKey(key)[0]
                    for idx in range(count):
                        try:
                            exe_name = winreg.EnumKey(key, idx)
                            with winreg.OpenKey(key, exe_name) as app_key:
                                exe_path, _ = winreg.QueryValueEx(app_key, "")
                                if exe_path and Path(str(exe_path).strip('"')).exists():
                                    clean_path = str(exe_path).strip('"')
                                    display = Path(exe_name).stem.replace("_", " ").replace("-", " ").title()
                                    found.append(
                                        DiscoveredApp(
                                            name=display,
                                            executable=clean_path,
                                            launch_target=clean_path,
                                            launch_method="exe",
                                            source="winreg_app_paths",
                                        )
                                    )
                        except OSError:
                            continue
            except OSError:
                continue
        return found

    def _scan_start_menu_shortcuts(self) -> list[DiscoveredApp]:
        if not self.is_windows:
            return []
        found: list[DiscoveredApp] = []
        dirs = [
            Path(os.environ.get("PROGRAMDATA", "")) / "Microsoft" / "Windows" / "Start Menu" / "Programs",
            Path(os.environ.get("APPDATA", "")) / "Microsoft" / "Windows" / "Start Menu" / "Programs",
        ]
        for base in dirs:
            if not base.exists():
                continue
            for lnk in base.rglob("*.lnk"):
                stem = lnk.stem
                if any(skip in stem.lower() for skip in ("uninstall", "readme", "help", "documentation")):
                    continue
                found.append(
                    DiscoveredApp(
                        name=stem,
                        executable=None,
                        launch_target=str(lnk),
                        launch_method="shortcut",
                        source="start_menu",
                    )
                )
        return found

    def _scan_uwp_apps(self) -> list[DiscoveredApp]:
        if not self.is_windows:
            return []
        found: list[DiscoveredApp] = []
        try:
            proc = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    "Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress",
                ],
                capture_output=True,
                text=True,
                timeout=8,
                check=False,
            )
            if proc.returncode != 0 or not proc.stdout.strip():
                return []
            raw = json.loads(proc.stdout.strip())
            items = raw if isinstance(raw, list) else [raw]
            for item in items:
                name = str(item.get("Name") or "").strip()
                app_id = str(item.get("AppID") or "").strip()
                if not name or not app_id:
                    continue
                found.append(
                    DiscoveredApp(
                        name=name,
                        executable=None,
                        launch_target=f"shell:AppsFolder\\{app_id}",
                        launch_method="uwp",
                        source="uwp_startapps",
                    )
                )
        except Exception:
            return []
        return found

    def _scan_builtin_aliases(self) -> list[DiscoveredApp]:
        results: list[DiscoveredApp] = []
        for entry in BUILTIN_ALIASES.values():
            target = entry["launch_target"]
            exe = entry.get("executable")
            if exe and self.is_windows:
                resolved = shutil.which(exe)
                if resolved:
                    target = resolved
                    exe = resolved
            results.append(
                DiscoveredApp(
                    name=entry["name"],
                    executable=exe,
                    launch_target=target,
                    launch_method=entry["launch_method"],
                    source="builtin_alias",
                    aliases=list(entry.get("aliases") or []),
                )
            )
        return results

    def discover(self, force_refresh: bool = False) -> list[DiscoveredApp]:
        if self._cache and not force_refresh:
            return list(self._cache)

        combined: list[DiscoveredApp] = []
        combined.extend(self._scan_registry_app_paths())
        combined.extend(self._scan_start_menu_shortcuts())
        combined.extend(self._scan_uwp_apps())
        combined.extend(self._scan_builtin_aliases())

        dedup: dict[str, DiscoveredApp] = {}
        for app in combined:
            key = app.name.lower().strip()
            if key not in dedup:
                dedup[key] = app
        self._cache = list(dedup.values())
        return list(self._cache)

    def resolve_settings_page(self, query: str) -> str | None:
        lower = query.lower()
        for keyword, uri in SETTINGS_DEEP_LINKS.items():
            if keyword in lower:
                return uri
        return None

    def find_app(self, query: str) -> DiscoveredApp | None:
        raw = re.sub(r"\b(open|launch|start|run|the|app|திற|பண்ணு)\b", " ", query, flags=re.I)
        needle = re.sub(r"\s+", " ", raw).strip().lower()
        if not needle:
            return None

        # Direct Windows Settings sub-page handling (e.g. "Open Settings and go to Bluetooth")
        if "settings" in needle or "அமைப்புகள்" in needle:
            sub_uri = self.resolve_settings_page(needle)
            if sub_uri:
                return DiscoveredApp(
                    name=f"Windows Settings ({sub_uri.split(':', 1)[1].title()})",
                    executable=None,
                    launch_target=sub_uri,
                    launch_method="protocol",
                    source="settings_deeplink",
                )

        apps = self.discover()
        best_app: DiscoveredApp | None = None
        best_score = 0.0

        for app in apps:
            candidates = [app.name.lower()]
            if app.aliases:
                candidates.extend(a.lower() for a in app.aliases)
            if app.executable:
                candidates.append(Path(app.executable).stem.lower())

            for cand in candidates:
                if needle == cand:
                    return app
                if needle in cand or cand in needle:
                    score = 0.92 - abs(len(cand) - len(needle)) * 0.005
                else:
                    score = SequenceMatcher(None, needle, cand).ratio()
                if score > best_score:
                    best_score = score
                    best_app = app

        if best_score >= 0.58:
            return best_app
        return None
