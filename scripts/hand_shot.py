#!/usr/bin/env python3
"""Render one hand photo through the debug page and save a screenshot.

Usage: shot.py <photo name> [out.png]
"""
import sys
from playwright.sync_api import sync_playwright

name = sys.argv[1]
out = sys.argv[2] if len(sys.argv) > 2 else f"/tmp/handtest/{name}.png"

with sync_playwright() as p:
    browser = p.chromium.launch(args=["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"])
    page = browser.new_page(viewport={"width": 640, "height": 480})
    logs: list[str] = []
    page.on("console", lambda m: logs.append(f"[{m.type}] {m.text}"))
    page.on("pageerror", lambda e: logs.append(f"[pageerror] {e}"))
    page.goto(f"http://127.0.0.1:8777/?test={name}")
    try:
        page.wait_for_function("document.title === 'done' || document.body.innerText.includes('fout')", timeout=90000)
    except Exception as exc:
        logs.append(f"[timeout] {exc}")
    page.wait_for_timeout(500)
    page.screenshot(path=out)
    print("screenshot:", out)
    print("text:", page.inner_text("body")[:200])
    for line in logs[-25:]:
        print(line)
    browser.close()
