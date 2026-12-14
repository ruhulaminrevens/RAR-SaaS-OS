#!/usr/bin/env python3
"""Opt-in Chromium capture of trusted, synthetic loopback fixtures.

No automatic install or production access. Basic capture checks only.
"""
import argparse
import json
import tempfile
from pathlib import Path
from urllib.parse import urlsplit
from datetime import datetime, timezone

PROFILES = (
    ("desktop-light", 1440, 900, "light", "no-preference"),
    ("desktop-dark", 1440, 900, "dark", "no-preference"),
    ("mobile-light", 390, 844, "light", "reduce"),
    ("mobile-dark", 390, 844, "dark", "reduce"),
)


def origin(url):
    """Exact IPv4 loopback origin, explicit port, no credentials/query/fragment."""
    try:
        p = urlsplit(url)
        if (p.scheme != "http" or p.hostname != "127.0.0.1" or not p.port
                or p.netloc != f"127.0.0.1:{p.port}" or p.username or p.password):
            return None
        return (p.scheme, p.hostname, p.port)
    except ValueError:
        return None


def valid_target(url):
    return (origin(url) is not None and not any(c.isspace() or ord(c) < 32 for c in url)
            and "?" not in url and "#" not in url and "\\" not in url)


def allowed_request(url, method, target):
    return method in ("GET", "HEAD") and origin(url) == origin(target) and origin(target) is not None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Trusted synthetic http://127.0.0.1:PORT/path")
    parser.add_argument("--out", type=Path, help="New directory only; default is a new temp directory")
    parser.add_argument("--run", action="store_true", help="Explicitly execute capture")
    args = parser.parse_args(argv)
    if not valid_target(args.url):
        print("NOT RUN: use a plain HTTP IPv4 loopback URL with explicit port, no credentials/query/fragment")
        return 2
    if not args.run:
        print(json.dumps({"status": "NOT RUN", "profiles": [p[0] for p in PROFILES],
                          "note": "Preview only. Use --run with trusted synthetic read-only fixtures."}))
        return 2
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("NOT RUN: optional Playwright unavailable; see DESIGN_GUIDE.md")
        return 2
    try:
        if args.out:
            dest = args.out.absolute()
            dest.mkdir(parents=False, exist_ok=False)
        else:
            dest = Path(tempfile.mkdtemp(prefix="rar-visual-qa-"))
    except OSError:
        print("NOT RUN: output directory must be new and parent must exist")
        return 2
    result = {"schema": 1, "utc": datetime.now(timezone.utc).isoformat(),
              "status": "NOT RUN", "scope": "capture checks only; manual review and E2E required",
              "profiles": []}
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            result["browser"] = browser.version
            try:
                for name, width, height, theme, motion in PROFILES:
                    counters = {"page_errors": 0, "console_errors": 0, "blocked_requests": 0,
                                "http_errors": 0, "request_failures": 0}
                    row = {"profile": name, "width": width, "height": height,
                           "theme": theme, "motion": motion, "status": "FAIL"}
                    result["profiles"].append(row)
                    ctx = browser.new_context(viewport={"width": width, "height": height},
                                              color_scheme=theme, reduced_motion=motion,
                                              service_workers="block", accept_downloads=False,
                                              has_touch=width < 500, is_mobile=width < 500)
                    try:
                        def count(key):
                            counters[key] += 1

                        def route_request(route):
                            if allowed_request(route.request.url, route.request.method, args.url):
                                route.continue_()
                            else:
                                count("blocked_requests")
                                route.abort()

                        def block_socket(ws):
                            count("blocked_requests")
                            ws.close()

                        ctx.route("**/*", route_request)
                        ctx.route_web_socket("**/*", block_socket)
                        page = ctx.new_page()
                        page.on("pageerror", lambda _: count("page_errors"))
                        page.on("console", lambda msg: count("console_errors") if msg.type == "error" else None)
                        page.on("response", lambda response: count("http_errors") if response.status >= 400 else None)
                        page.on("requestfailed", lambda _: count("request_failures"))
                        response = page.goto(args.url, wait_until="load", timeout=15000)
                        if response is None or not response.ok or origin(page.url) != origin(args.url):
                            raise RuntimeError("Navigation check failed")
                        page.wait_for_function("document.fonts.status === 'loaded'", timeout=10000)
                        row["horizontal_overflow"] = page.evaluate(
                            "() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)")
                        page.screenshot(path=str(dest / (name + ".png")), animations="disabled",
                                        timeout=10000, full_page=False)
                        row["screenshot"] = name + ".png"
                        row["status"] = ("PASS" if row["horizontal_overflow"] <= 1
                                         and not any(counters.values()) else "FAIL")
                    except Exception:
                        row["reason"] = "Navigation, browser or capture error; inspect fixture locally"
                    finally:
                        row.update(counters)
                        ctx.close()
            finally:
                browser.close()
        result["status"] = ("PASS" if len(result["profiles"]) == len(PROFILES)
                            and all(x["status"] == "PASS" for x in result["profiles"]) else "FAIL")
    except Exception:
        result["reason"] = "Browser unavailable or runner interrupted; inspect local environment"
    (dest / "report.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"status": result["status"], "output": str(dest),
                      "manual_visual_review": "NOT RUN"}))
    return {"PASS": 0, "FAIL": 1, "NOT RUN": 2}[result["status"]]


if __name__ == "__main__":
    raise SystemExit(main())
