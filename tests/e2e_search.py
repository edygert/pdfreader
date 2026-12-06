"""End-to-end check of the PWA's vim-style search (/, n, N, Esc) in headless Chromium.

Not collected by pytest (no test_ prefix): Playwright is not a project dependency.
Run from the repo root:

    uv run --no-project --with playwright python -I tests/e2e_search.py [PDF] [PAGE]

PDF   a PDF with body text containing "the" (default: testdocs/EvadingEDR.pdf,
      which is gitignored; its pages 1-20 have no extractable text).
PAGE  1-based page to start on; it must contain "the" (default: 51).

Browser: $PDFREADER_CHROMIUM if set, otherwise the newest Playwright
chromium_headless_shell-* under ~/.cache/ms-playwright. The executable is passed
explicitly, because the newest playwright on PyPI can expect a browser revision
that is not installed.

Writes search1.png (highlights) and search2.png (rotated 90°) to
$E2E_SHOT_DIR (default: the system temp directory) and exits non-zero on the
first failed check.
"""

import glob
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
PDF = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "testdocs" / "EvadingEDR.pdf"
START_PAGE = int(sys.argv[2]) if len(sys.argv) > 2 else 51
SHOT_DIR = Path(os.environ.get("E2E_SHOT_DIR", tempfile.gettempdir()))


def find_browser():
    env = os.environ.get("PDFREADER_CHROMIUM")
    if env:
        return env
    pattern = os.path.expanduser(
        "~/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell"
    )
    found = sorted(glob.glob(pattern), key=lambda p: int(p.split("chromium_headless_shell-")[1].split("/")[0]))
    if not found:
        sys.exit(f"No headless Chromium found ({pattern}); set PDFREADER_CHROMIUM.")
    return found[-1]


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def check(cond, label, detail=""):
    print(("PASS " if cond else "FAIL ") + label + (f"  ({detail})" if detail else ""))
    if not cond:
        raise SystemExit(1)


def main():
    if not PDF.is_file():
        sys.exit(f"Test PDF not found: {PDF}")
    port = free_port()
    srv = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1", "-d", str(WEB)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(1)
    errors = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=find_browser())
            pg = browser.new_page(viewport={"width": 1100, "height": 900})
            pg.on("pageerror", lambda e: errors.append(str(e)))
            pg.on("console", lambda m: m.type == "error" and errors.append(m.text))

            status = lambda: pg.inner_text("#status")
            # [all highlight spans, current-match spans]
            hl = lambda: pg.evaluate(
                "[document.querySelectorAll('.search-hl').length,"
                " document.querySelectorAll('.search-hl.current').length]"
            )

            pg.goto(f"http://localhost:{port}/")
            pg.set_input_files("#file-input", str(PDF))
            pg.wait_for_selector("#status:has-text('Page 1 /')")
            # Jump with the : dialog: 20+ undelayed key presses leave the page unchanged.
            pg.once("dialog", lambda d: d.accept(str(START_PAGE)))
            pg.keyboard.press(":")
            pg.wait_for_selector(f"#status:has-text('Page {START_PAGE} /')")
            pg.wait_for_selector("#text-layer span", state="attached")

            # Prompt opens focused; letters are typed, not run as commands.
            pg.keyboard.press("/")
            check(pg.evaluate("document.activeElement.id") == "search-input", "/ opens a focused prompt")
            pg.keyboard.type("og")
            check(pg.input_value("#search-input") == "og", "o/g type into the prompt")
            pg.keyboard.press("Backspace")
            pg.keyboard.press("Backspace")
            pg.keyboard.type("the")
            pg.keyboard.press("Enter")
            pg.wait_for_selector(".search-hl.current", state="attached")
            all_hl, cur_hl = hl()
            check(all_hl > 1 and cur_hl == 1, "/the highlights matches, one current", f"{all_hl}, {cur_hl}")
            check(not pg.is_visible("#search-line"), "Enter closes the prompt")
            check(status().startswith("/the [1/"), "status shows match 1", status())
            pg.screenshot(path=str(SHOT_DIR / "search1.png"))

            pg.keyboard.press("n")
            pg.wait_for_timeout(300)
            check(status().startswith("/the [2/"), "n -> match 2", status())
            pg.keyboard.press("N")
            pg.wait_for_timeout(300)
            check(status().startswith("/the [1/"), "N -> match 1", status())

            for _ in range(60):
                pg.keyboard.press("n")
                pg.wait_for_timeout(60)
            pg.wait_for_timeout(800)
            check(f"on page {START_PAGE} " not in status() + " ", "60 x n crosses to another page", status())

            pg.keyboard.press("+")
            pg.wait_for_timeout(1500)
            check(hl()[1] == 1, "highlights survive zoom")
            pg.keyboard.press("r")
            pg.wait_for_timeout(1500)
            check(hl()[1] == 1, "highlights survive rotation")
            pg.screenshot(path=str(SHOT_DIR / "search2.png"))
            pg.keyboard.press("R")
            pg.keyboard.press("W")
            pg.wait_for_timeout(1500)

            pg.keyboard.press("Escape")
            pg.wait_for_timeout(200)
            check(hl() == [0, 0], "Esc hides highlights")
            pg.keyboard.press("n")
            pg.wait_for_timeout(500)
            check(hl()[1] == 1, "n after Esc shows highlights again")
            pg.keyboard.press("/")
            pg.keyboard.type("x")
            pg.keyboard.press("Escape")
            pg.wait_for_timeout(200)
            check(hl()[1] == 1 and pg.is_visible("#status"), "Esc in prompt cancels, keeps highlights")

            pg.keyboard.press("/")
            pg.keyboard.type("zqxjzqxj")
            pg.keyboard.press("Enter")
            pg.wait_for_selector("#status:has-text('Pattern not found')", timeout=60000)
            check(hl() == [0, 0], "missing pattern: not found, no highlights")

            pg.keyboard.press("/")
            pg.keyboard.type("EDR")
            pg.keyboard.press("Enter")
            pg.wait_for_selector(".search-hl.current", state="attached", timeout=60000)
            pg.wait_for_timeout(300)
            texts = pg.evaluate("[...document.querySelectorAll('.search-hl')].map(e => e.textContent)")
            check(all(t == "EDR" for t in texts), "smartcase: EDR matches only exact case", str(texts[:5]))

            pg.keyboard.press("?")
            check(pg.evaluate("document.getElementById('help').classList.contains('show')"), "? still opens Help")
            pg.keyboard.press("Escape")
            check(hl()[1] == 1, "Esc closes Help first, keeps highlights")

            pg.evaluate("document.getElementById('toolbar').classList.add('show')")
            check(pg.is_visible('[data-act="searchnext"]'), "toolbar shows next-match button")
            before = status()
            pg.click('[data-act="searchnext"]')
            pg.wait_for_timeout(400)
            check(status().startswith("/EDR [") and status() != before, "toolbar next steps", status())
            browser.close()
    finally:
        srv.terminate()
    check(not errors, "no page errors", json.dumps(errors))
    print(f"Screenshots: {SHOT_DIR / 'search1.png'}, {SHOT_DIR / 'search2.png'}")


if __name__ == "__main__":
    main()
