# /// script
# requires-python = ">=3.12"
# dependencies = ["playwright"]
# ///
"""Synthetic browser regression for the read-only vouch graph.

    uv run --script cf_worker/admin_test.py

Requires local Google Chrome. No services or production credentials are used.
"""

import copy
import json
import subprocess
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parent.parent
ORIGIN = "https://dogwalk-admin.test"
T0 = 1_790_000_000


def main():
    html = subprocess.check_output([
        "node", "--input-type=module", "-e",
        "import fs from 'node:fs'; const s=fs.readFileSync('cf_worker/src/admin.ts','utf8');"
        "const m=await import('data:text/javascript;base64,'+Buffer.from(s).toString('base64'));"
        "process.stdout.write(m.ADMIN_HTML);",
    ], cwd=ROOT, text=True)
    # Users 1 and 2 predate Handles (labelled by Home), User 3 has one, and User 4 was reaped.
    # Users 1 and 2 have deliberately identical masked suffixes: navigation must use identity,
    # not labels.
    phones = ["+15555550101", "+15556660101", "+15557770101"]

    registrations = [
        {"diagnostic_id": f"user-{i + 1}", "user_id": i + 1, "root": i == 0,
         "phone_number": phones[i] if i < 3 else None, "home_used_at": T0 + i if i < 3 else None,
         "registered_at": T0 + i, "last_seen_at": T0 + i, "reaped_at": T0 + 50 if i == 3 else None,
         "state": "running" if i < 3 else "revoked"}
        for i in range(4)
    ]
    vouches = [{"sponsor": "user-1", "recipient": "user-2"}, {"sponsor": "user-2", "recipient": "user-3"}]
    errors = []
    requests = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page(viewport={"width": 1250, "height": 950})
        page.on("pageerror", lambda error: errors.append(str(error)))

        def route(request):
            url = urlparse(request.request.url)
            if url.path == "/admin":
                request.fulfill(body=html, content_type="text/html")
            elif url.path == "/admin/api/events":
                verbose = parse_qs(url.query).get("verbose") == ["1"]
                requests.append(verbose)
                data = {"verbose": verbose, "generated_at": T0 + 60,
                        "registrations": copy.deepcopy(registrations),
                        "vouches": vouches, "live_calls": [], "audit": []}
                if not verbose:
                    for r in data["registrations"]:
                        if r["phone_number"]:
                            r["phone_number"] = "********0101"

                request.fulfill(body="event: state\ndata: " + json.dumps(data) + "\n\n",
                                content_type="text/event-stream")
            else:
                request.abort()

        page.route(ORIGIN + "/**", route)
        page.goto(ORIGIN + "/admin")
        page.locator("#tree button").filter(has_text="Root:").click()
        detail = page.locator("#detail")
        assert not any(phone in page.locator("body").inner_text() for phone in phones)
        detail.get_by_role("button", name="Vouches for ********0101").click()
        page.locator("#verbose").check()
        detail.get_by_role("cell", name=phones[1], exact=True).wait_for()
        detail.get_by_role("button", name="Vouches for " + phones[2]).click()
        detail.get_by_role("button", name="Vouched for by " + phones[1]).click()
        assert "Root: " + phones[0] in detail.inner_text()
        page.locator("#verbose").uncheck()
        detail.get_by_role("cell", name="********0101", exact=True).wait_for()
        assert not any(phone in page.locator("body").inner_text() for phone in phones)
        assert requests[:3] == [False, True, False], requests
        assert not errors, errors
        browser.close()
    print("admin vouch graph browser checks passed")


if __name__ == "__main__":
    main()
