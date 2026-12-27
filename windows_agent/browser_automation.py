"""Real Windows browser automation module for navigation, Google Maps, and YouTube."""

from __future__ import annotations

import threading
import time
import webbrowser
from typing import Any
from urllib.parse import quote_plus

from .security import is_safe_public_url


def build_maps_url(query: str, satellite: bool = False) -> str:
    clean = query.strip()
    if not clean:
        return "https://www.google.com/maps"
    encoded = quote_plus(clean)
    if satellite:
        # Google Maps URL parameter `t=k` selects satellite/aerial imagery
        return f"https://www.google.com/maps/search/?api=1&query={encoded}"
    return f"https://www.google.com/maps/search/?api=1&query={encoded}"


def build_youtube_search_url(query: str) -> str:
    encoded = quote_plus(query.strip())
    return f"https://www.youtube.com/results?search_query={encoded}"


class WindowsBrowserAutomation:
    """Controls a real visible Chromium/Chrome window on Windows using Playwright when available."""

    def __init__(self, *, is_windows: bool = True) -> None:
        self.is_windows = is_windows
        self._lock = threading.Lock()
        self._playwright = None
        self._browser = None
        self._page = None

    def _ensure_page(self) -> Any:
        from playwright.sync_api import sync_playwright  # type: ignore

        if self._page is not None:
            try:
                if not self._page.is_closed():
                    return self._page
            except Exception:
                self._page = None

        if self._playwright is None:
            self._playwright = sync_playwright().start()

        # Prefer installed Chrome channel on Windows, then default Chromium
        try:
            self._browser = self._playwright.chromium.launch(headless=False, channel="chrome")
        except Exception:
            self._browser = self._playwright.chromium.launch(headless=False)

        context = self._browser.new_context(viewport={"width": 1280, "height": 800}, locale="en-US")
        self._page = context.new_page()
        return self._page

    def close(self) -> None:
        with self._lock:
            try:
                if self._browser:
                    self._browser.close()
            except Exception:
                pass
            try:
                if self._playwright:
                    self._playwright.stop()
            except Exception:
                pass
            self._page = None
            self._browser = None
            self._playwright = None

    def navigate(self, url: str, stop_event: threading.Event | None = None) -> dict[str, Any]:
        target = url.strip()
        if not target.startswith(("http://", "https://")):
            target = f"https://{target}"
        if not is_safe_public_url(target):
            return {
                "ok": False,
                "status": "Failed",
                "summary": f"Blocked unsafe URL: {target}",
                "verified": False,
            }
        if stop_event and stop_event.is_set():
            return {"ok": False, "status": "Failed", "summary": "Stopped by emergency stop.", "verified": False}

        with self._lock:
            try:
                page = self._ensure_page()
                page.goto(target, wait_until="domcontentloaded", timeout=20000)
                title = page.title()
                return {
                    "ok": True,
                    "status": "Completed and verified",
                    "summary": f"Opened '{title or target}' in Chrome.",
                    "url": page.url,
                    "title": title,
                    "verified": True,
                }
            except Exception as exc:
                # Honest fallback: open in default system browser if Playwright isn't installed
                if self.is_windows:
                    try:
                        webbrowser.open(target, new=2)
                        return {
                            "ok": True,
                            "status": "Waiting for user interaction",
                            "summary": f"Opened {target} in your default Windows browser (Playwright unavailable for DOM verification: {type(exc).__name__}).",
                            "url": target,
                            "verified": False,
                        }
                    except Exception as inner:
                        return {
                            "ok": False,
                            "status": "Failed",
                            "summary": f"Could not open {target}: {inner}",
                            "verified": False,
                        }
                return {
                    "ok": False,
                    "status": "Failed",
                    "summary": f"Browser automation unavailable in this environment ({type(exc).__name__}).",
                    "url": target,
                    "verified": False,
                }

    def open_google_maps(
        self,
        query: str,
        *,
        satellite: bool = False,
        stop_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        clean = query.strip()
        if not clean:
            return {"ok": False, "status": "Failed", "summary": "Location query is required for Google Maps.", "verified": False}
        if stop_event and stop_event.is_set():
            return {"ok": False, "status": "Failed", "summary": "Stopped by emergency stop.", "verified": False}

        url = build_maps_url(clean, satellite=satellite)
        with self._lock:
            try:
                page = self._ensure_page()
                page.goto(url, wait_until="domcontentloaded", timeout=25000)
                time.sleep(2.5)
                if stop_event and stop_event.is_set():
                    return {"ok": False, "status": "Failed", "summary": "Stopped by emergency stop.", "verified": False}

                satellite_switched = False
                if satellite:
                    # Attempt to click Google Maps Layers / Satellite control
                    for selector in [
                        "button[aria-label*='Layers']",
                        "button:has-text('Layers')",
                        "button[aria-label*='Satellite']",
                        "div[role='button']:has-text('Satellite')",
                    ]:
                        try:
                            loc = page.locator(selector).first
                            if loc.is_visible(timeout=2000):
                                loc.click(timeout=3000)
                                time.sleep(0.8)
                                if "Layers" in selector:
                                    sat = page.locator("button:has-text('Satellite'), div[role='menuitemradio']:has-text('Satellite'), button[aria-label*='Satellite']").first
                                    if sat.is_visible(timeout=2500):
                                        sat.click(timeout=3000)
                                        satellite_switched = True
                                        break
                                else:
                                    satellite_switched = True
                                    break
                        except Exception:
                            continue

                    if not satellite_switched:
                        # Direct fallback using Google Maps satellite tile parameter in URL
                        try:
                            current_url = page.url
                            if "!5m1!1e1" not in current_url and "maps" in current_url:
                                sep = "&" if "?" in current_url else "?"
                                page.goto(f"{current_url}{sep}layer=t", wait_until="domcontentloaded", timeout=15000)
                        except Exception:
                            pass

                title = page.title()
                note = (
                    f"Opened Google Maps for '{clean}' and switched to Satellite view."
                    if satellite_switched
                    else (
                        f"Opened Google Maps for '{clean}'. Could not confirm automatic Satellite toggle — click Layers > Satellite if needed."
                        if satellite
                        else f"Opened Google Maps and searched '{clean}'."
                    )
                )
                return {
                    "ok": True,
                    "status": "Completed and verified" if (not satellite or satellite_switched) else "Waiting for user interaction",
                    "summary": note,
                    "url": page.url,
                    "title": title,
                    "satelliteEnabled": satellite_switched,
                    "verified": bool(not satellite or satellite_switched),
                }
            except Exception as exc:
                if self.is_windows:
                    try:
                        webbrowser.open(url, new=2)
                        return {
                            "ok": True,
                            "status": "Waiting for user interaction",
                            "summary": f"Opened Google Maps for '{clean}' in your default browser. Install Playwright (`playwright install chromium`) for automatic Satellite view toggling ({type(exc).__name__}).",
                            "url": url,
                            "satelliteEnabled": False,
                            "verified": False,
                        }
                    except Exception as inner:
                        return {"ok": False, "status": "Failed", "summary": f"Failed to open Google Maps: {inner}", "verified": False}
                return {
                    "ok": False,
                    "status": "Failed",
                    "summary": f"Google Maps browser automation unavailable in this environment ({type(exc).__name__}).",
                    "url": url,
                    "verified": False,
                }

    def play_youtube_song(
        self,
        query: str,
        *,
        stop_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        clean = query.strip()
        if not clean:
            return {"ok": False, "status": "Failed", "summary": "Song or video query is required.", "verified": False}
        if stop_event and stop_event.is_set():
            return {"ok": False, "status": "Failed", "summary": "Stopped by emergency stop.", "verified": False}

        search_url = build_youtube_search_url(clean)
        with self._lock:
            try:
                page = self._ensure_page()
                page.goto(search_url, wait_until="domcontentloaded", timeout=25000)
                time.sleep(2.0)
                if stop_event and stop_event.is_set():
                    return {"ok": False, "status": "Failed", "summary": "Stopped by emergency stop.", "verified": False}

                video_link = page.locator("ytd-video-renderer a#video-title").first
                video_link.wait_for(state="visible", timeout=10000)
                video_title = (video_link.inner_text() or clean).strip()
                video_link.click(timeout=5000)
                time.sleep(2.8)

                # Inspect real HTML5 video playback state
                play_state = page.evaluate(
                    """() => {
                        const v = document.querySelector('video');
                        if (!v) return { found: false, paused: true, time: 0 };
                        if (v.paused) {
                            v.play().catch(() => {});
                        }
                        return { found: true, paused: v.paused, time: v.currentTime, duration: v.duration || 0 };
                    }"""
                )
                playing = bool(play_state.get("found") and not play_state.get("paused"))
                return {
                    "ok": True,
                    "status": "Playing" if playing else "Loading media",
                    "summary": (
                        f"Playing '{video_title}' on YouTube in Chrome."
                        if playing
                        else f"Opened '{video_title}' on YouTube in Chrome. Tap Play if autoplay was blocked."
                    ),
                    "url": page.url,
                    "title": video_title,
                    "playbackStarted": playing,
                    "verified": playing,
                }
            except Exception as exc:
                if self.is_windows:
                    try:
                        webbrowser.open(search_url, new=2)
                        return {
                            "ok": True,
                            "status": "Waiting for user interaction",
                            "summary": f"Opened YouTube search for '{clean}' in your default browser. Install Playwright to auto-click & verify playback ({type(exc).__name__}).",
                            "url": search_url,
                            "verified": False,
                        }
                    except Exception as inner:
                        return {"ok": False, "status": "Failed", "summary": f"Failed to open YouTube: {inner}", "verified": False}
                return {
                    "ok": False,
                    "status": "Failed",
                    "summary": f"YouTube browser automation unavailable in this environment ({type(exc).__name__}).",
                    "url": search_url,
                    "verified": False,
                }
