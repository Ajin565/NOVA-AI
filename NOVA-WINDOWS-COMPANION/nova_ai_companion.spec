# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec file producing dist\\NOVA AI Companion.exe (Windows 11 tray app)."""

from pathlib import Path

block_cipher = None
root_dir = Path(SPECPATH)
icon_path = root_dir / "assets" / "nova_icon.ico"

datas = [
    (str(root_dir / ".env.example"), "."),
]
if icon_path.is_file():
    datas.append((str(icon_path), "assets"))

hiddenimports = [
    "pystray._win32",
    "PIL._tkinter_finder",
    "websockets.legacy.client",
    "websockets.asyncio.client",
    "win32gui",
    "win32con",
    "win32api",
    "win32process",
    "pyperclip",
    "pyautogui",
]

a = Analysis(
    [str(root_dir / "main.py")],
    pathex=[str(root_dir)],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["pytest", "unittest"],
    noarchive=False,
    cipher=block_cipher,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.zipfiles,
    a.datas,
    [],
    name="NOVA AI Companion",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,  # Background system tray application (no console window)
    disable_windowed_traceback=False,
    icon=str(icon_path) if icon_path.is_file() else None,
)
