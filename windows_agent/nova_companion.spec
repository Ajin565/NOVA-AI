# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec to package NOVA AI Windows Desktop Companion as NovaAICompanion.exe."""

block_cipher = None

a = Analysis(
    ['launcher.py'],
    pathex=['..'],
    binaries=[],
    datas=[('.env.example', '.')],
    hiddenimports=[
        'pystray._win32',
        'PIL.Image',
        'PIL.ImageDraw',
        'websockets',
        'websockets.legacy',
        'websockets.legacy.client',
        'win32gui',
        'win32con',
        'win32process',
        'win32crypt',
        'pywinauto',
        'playwright.sync_api',
        'pyautogui',
        'pyperclip',
        'psutil',
        'mss',
        'dotenv',
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['pytest'],
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.zipfiles,
    a.datas,
    [],
    name='NovaAICompanion',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,  # Tray app runs quietly in background without a black console window
    disable_windowed_traceback=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
