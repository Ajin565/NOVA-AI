"""Thin top-level launcher used by PyInstaller so package imports resolve cleanly."""

from windows_agent.main import main

if __name__ == "__main__":
    raise SystemExit(main())
