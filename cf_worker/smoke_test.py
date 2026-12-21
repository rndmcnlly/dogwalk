#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["websockets==15.0.1"]
# ///
"""Assertion-based smoke test for the Dogwalk registration Worker."""

import argparse
import base64
import hashlib
import hmac
import json
import re
import os
import shutil
import signal
import socket
import shlex
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from websockets.exceptions import InvalidStatus
from websockets.sync.client import connect as ws_connect

LOCAL_TOKEN = "local-smoke-token"
LOCAL_ADMIN_PASSWORD = "local-admin-password"
# Ports derive from one base so worktrees can run the local suites at the same time:
# DOGWALK_TEST_PORT_BASE=8800 uses 8800 (Worker), 8803-8805 (mocks), and 10242 (inspector).
PORT_BASE = int(os.environ.get("DOGWALK_TEST_PORT_BASE", "8787"))
WORKER_PORT = PORT_BASE
INSPECTOR_PORT = PORT_BASE + 1442
DEFAULT_LOCAL = f"http://127.0.0.1:{WORKER_PORT}"
DEFAULT_REMOTE = "https://dogwalk.tools"
LOCAL_INVITE = "ahead almighty apple"
TEST_PHONE = "+15555550100"
OTHER_PHONE = "+15555550101"
# Every phone number the local tests use (fictional 555-01xx numbers), as a LIKE pattern.
TEST_NUMBERS = "+1555555%"
DONOR_PHONE = "+15555550109"
LOCAL_IDENTITY_SECRET = "local-identity-secret"
TEST_ACCOUNT = "AC" + "0" * 32
WORKER_DIR = Path(__file__).resolve().parent
DAYTONA_MOCK_PORT = PORT_BASE + 3


class DaytonaServer(ThreadingHTTPServer):
    # A diagnostics snapshot requests all assigned Sandboxes concurrently. Python 3.13's
    # default listen backlog of five is smaller than the reaping fixture alone.
    request_queue_size = 64


class DaytonaMock(BaseHTTPRequestHandler):
    exists = False
    searches = 0
    detail_reads = 0
    generation = 0
    create_count = 0
    last_create_payload: dict = {}
    openai_requests: list[tuple[str, dict]] = []
    # Seconds GPT-Live takes to accept a call, so a test can finish work before the attach.
    live_accept_delay = 0.0
    # A provider state to report instead of the normal creating-then-started sequence.
    force_state: str | None = None
    start_count = 0
    # Starts to refuse with 409, as Daytona does just after a stop.
    refuse_starts = 0
    # Reads since a forced "pausing"; the wait on it returns early, as a bounded wait can.
    pausing_reads = 0
    run_limits: list = []
    preview_reads = 0
    # Toolbox commands seen, and optional handlers that answer some of them.
    executed: list[str] = []
    execute_hooks: list = []
    # Optional handlers for other GETs (toolbox file reads): path -> (status, body, content type).
    get_hooks: list = []
    # Paths of every DELETE, answered or not, and optional handlers: path -> status or None.
    deleted: list[str] = []
    delete_hooks: list = []
    # Optional handlers for other POSTs: (path, payload, raw body) -> a JSON reply, or None to fall through.
    post_hooks: list = []

    def sandbox(self, status: str = "running") -> dict:
        return {
            "id": f"mock-sandbox-{self.generation}",
            "name": f"dogwalk-mock-{self.generation}",
            "status": status,
            "error": None,
            "ssh_gateway_host": "ssh.preview.test",
            "ssh_gateway_port": 2222,
            "toolbox_proxy_url": f"http://127.0.0.1:{DAYTONA_MOCK_PORT}/toolbox",
        }

    @staticmethod
    def process(answer: dict) -> dict:
        return {"id": "p_mock", "state": "terminal", "exitCode": answer["exitCode"],
                "logs": {"frames": [{"channel": "stdout", "data": answer["result"]}], "eof": True}}

    def do_PATCH(self) -> None:
        payload = json.loads(self.rfile.read(int(self.headers.get("content-length", "0"))) or b"{}")
        if self.path == f"/api/sandboxes/mock-sandbox-{self.generation}/lifecycle-policy":
            DaytonaMock.run_limits.append(payload.get("timeout_seconds"))
            self.reply({"id": f"mock-sandbox-{self.generation}", "lifecycle_policy": payload})
            return
        self.send_error(404)

    def reply(self, value: dict) -> None:
        body = json.dumps(value).encode()
        self.send_response(200)
        # This HTTP/1.0 server closes every connection, but workerd pools it unless told, and a
        # fetch right after a reply then gets the closed one ("Network connection lost.").
        self.send_header("connection", "close")
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path.startswith("/api/sandboxes/search?"):
            DaytonaMock.searches += 1
            self.reply(
                {"sandboxes": [self.sandbox()] if self.exists else [], "next_cursor": None}
            )
            return
        if self.path.split("?")[0] == f"/api/sandboxes/mock-sandbox-{self.generation}":
            # A deleted Sandbox stays readable, as deleted.
            if not self.exists:
                self.reply(self.sandbox("deleted"))
                return
            DaytonaMock.detail_reads += 1
            if self.force_state:
                DaytonaMock.pausing_reads += self.force_state == "pausing"
                self.reply(self.sandbox(self.force_state))
                return
            self.reply(
                self.sandbox("pending" if self.detail_reads == 1 else "running")
            )
            return
        for hook in DaytonaMock.get_hooks:
            answer = hook(self.path)
            if answer is not None:
                status, body, kind = answer
                self.send_response(status)
                self.send_header("connection", "close")
                self.send_header("content-type", kind)
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
        self.send_error(404)

    def do_POST(self) -> None:
        length = int(self.headers.get("content-length", "0"))
        raw = self.rfile.read(length)
        payload = (
            json.loads(raw or b"{}")
            if "application/json" in self.headers.get("content-type", "")
            else {}
        )
        if self.path == f"/api/sandboxes/mock-sandbox-{self.generation}/reset-idle-timer":
            self.reply({})
            return
        if self.path.startswith("/live/sessions/"):
            DaytonaMock.openai_requests.append((self.path, payload))
            if self.path.endswith("/accept"):
                time.sleep(DaytonaMock.live_accept_delay)
            self.reply({})
            return
        if self.path == f"/api/sandboxes/mock-sandbox-{self.generation}/ports/8765/preview-url":
            DaytonaMock.preview_reads += 1
            self.reply({"url": f"http://127.0.0.1:{PORT_BASE + 4}", "token": "local-preview-token"})
            return
        if self.path == "/api/sandboxes":
            DaytonaMock.exists = True
            DaytonaMock.detail_reads = 0
            DaytonaMock.generation += 1
            DaytonaMock.create_count += 1
            DaytonaMock.last_create_payload = payload
            self.reply(self.sandbox("pending"))
            return
        if self.path == f"/api/sandboxes/mock-sandbox-{self.generation}/start":
            # Daytona refuses to start a Sandbox that is still falling asleep.
            if self.force_state == "pausing" and DaytonaMock.pausing_reads < 3:
                self.send_error(409)
                return
            if DaytonaMock.refuse_starts:
                DaytonaMock.refuse_starts -= 1
                self.send_error(409)
                return
            DaytonaMock.start_count += 1
            self.reply(self.sandbox("assigned"))
            return
        if self.path == f"/api/sandboxes/mock-sandbox-{self.generation}/restart":
            self.reply(self.sandbox("stopping"))
            return
        if self.path.split("?")[0] == f"/toolbox/mock-sandbox-{self.generation}/processes":
            command = shlex.join(payload.get("argv", []))
            DaytonaMock.executed.append(command)
            for hook in DaytonaMock.execute_hooks:
                answer = hook(command)
                if answer is not None:
                    self.reply(self.process(answer))
                    return
            self.reply(self.process({"result": "uptime_seconds=9000\nmemory_percent=25\ndisk_percent=12\n", "exitCode": 0}))
            return
        for hook in DaytonaMock.post_hooks:
            answer = hook(self.path, payload, raw)
            if answer is not None:
                self.reply(answer)
                return
        self.send_error(404)

    def do_DELETE(self) -> None:
        DaytonaMock.deleted.append(self.path)
        for hook in DaytonaMock.delete_hooks:
            status = hook(self.path)
            if status == 200:
                self.reply({"id": self.path.rsplit("/", 1)[-1], "status": "deleting"})
                return
            if status is not None:
                self.send_error(status)
                return
        if self.exists and self.path == f"/api/sandboxes/mock-sandbox-{self.generation}":
            DaytonaMock.exists = False
            self.reply(self.sandbox("deleting"))
            return
        self.send_error(404)

    def log_message(self, _format: str, *_args: object) -> None:
        pass


def wait_port(host: str, port: int, timeout: float = 15.0) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        try:
            with socket.create_connection((host, port), timeout=0.5):
                return True
        except OSError:
            time.sleep(0.3)
    return False


def sign(url: str, params: dict[str, str], token: str) -> str:
    payload = url + "".join(k + (params[k] or "") for k in sorted(params))
    mac = hmac.new(token.encode(), payload.encode(), hashlib.sha1).digest()
    return base64.b64encode(mac).decode()


def post(
    base_url: str, path: str, params: dict[str, str], token: str
) -> tuple[int, str]:
    url = base_url + path
    signed_url = ("http://dogwalk.tools" + path) if base_url == DEFAULT_LOCAL else url
    body = urllib.parse.urlencode(params).encode()
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "x-twilio-signature": sign(signed_url, params, token),
            "content-type": "application/x-www-form-urlencoded",
            "user-agent": "twilio-smoke-test/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as response:
            return response.status, response.read().decode()
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode()


def get(base_url: str, path: str, headers: dict | None = None) -> tuple[int, str]:
    try:
        req = urllib.request.Request(
            base_url + path, headers={"user-agent": "twilio-smoke-test/1.0", **(headers or {})}
        )
        with urllib.request.urlopen(req, timeout=5) as response:
            return response.status, response.read().decode()
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode()


def first_sse_event(
    base_url: str, username: str, password: str, verbose: bool = False
) -> tuple[int, str, dict]:
    credentials = base64.b64encode(f"{username}:{password}".encode()).decode()
    request = urllib.request.Request(
        base_url + "/admin/api/events" + ("?verbose=1" if verbose else ""),
        headers={
            "authorization": f"Basic {credentials}",
            "accept": "text/event-stream",
            "user-agent": "dogwalk-smoke-test/1.0",
        },
    )
    with urllib.request.urlopen(request, timeout=15) as response:
        event = ""
        data = ""
        for _ in range(10):
            line = response.readline().decode().rstrip("\r\n")
            if line.startswith("event: "):
                event = line[7:]
            elif line.startswith("data: "):
                data = line[6:]
            elif not line and event and data:
                break
        return response.status, event, json.loads(data)


# Every run gets private D1 and Durable Object storage. Never reset a developer's local database.
TEST_STATE = tempfile.TemporaryDirectory(prefix="dogwalk-test-")
PERSIST = ["--persist-to", TEST_STATE.name]

def d1_local(sql: str) -> list[dict]:
    result = subprocess.run(
        [project_wrangler(), "d1", "execute", "dogwalk", "--local", *PERSIST, "--json", "--command", sql],
        cwd=WORKER_DIR, check=True, capture_output=True, text=True,
    )
    return json.loads(result.stdout)[0]["results"]


def require(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def request_workspace(base_url: str, token: str, phone: str, sid: str) -> str:
    """The signed status command explicitly requests a command inside this caller's Sandbox."""
    status, body = post(base_url, "/voice/menu", {"From": phone, "CallSid": sid, "SpeechResult": "status"}, token)
    require(status == 200, f"workspace request failed: {status} {body}")
    return body


def run_tests(
    base_url: str, label: str, token: str, mock_daytona: bool = False
) -> int:
    print(f"testing {label}: {base_url}")

    status, body = get(base_url, "/healthz")
    require((status, body) == (200, "ok\n"), f"healthz: {status} {body!r}")

    status, body = get(base_url, "/")
    require(
        status == 200
        and "Take your coding agents" in body
        and "github.com/rndmcnlly/dogwalk" in body,
        f"landing page: {status} {body[:100]!r}",
    )

    status, _ = post(
        base_url, "/voice", {"From": TEST_PHONE, "CallSid": "CA_BOGUS"}, "bogus"
    )
    require(status == 403, f"bogus signature returned {status}")

    status, body = post(
        base_url, "/voice", {"From": "anonymous", "CallSid": "CA_INVALID"}, token
    )
    require(
        status == 200 and "could not verify" in body,
        f"invalid phone accepted: {status} {body}",
    )

    for route in ("claim", "confirm", "identity", "practice", "reenrollment", "donation", "identity/heard"):
        assert post(base_url, "/voice/" + route, {"From": TEST_PHONE, "CallSid": "CA_LEGACY"}, token)[0] == 404
    status, body = post(base_url, "/voice", {"From": OTHER_PHONE, "CallSid": "CA_TEST1"}, token)
    assert status == 200 and "vouch" in body and "<Hangup" in body and DaytonaMock.create_count == 0
    status, body = post(base_url, "/voice", {"From": TEST_PHONE, "CallSid": "CA_TEST1"}, token)
    assert status == 200 and "<Hangup" in body and "<Dial" not in body

    # An admitted call needs no Daytona requests.
    status, body = post(
        base_url, "/voice", {"From": TEST_PHONE, "CallSid": "CA_TEST2"}, token
    )
    require(
        status == 200
        and '<Dial action="/voice/after-live"' in body
        and 'timeLimit="' in body
        and "sip:proj_test@sip.api.openai.com;transport=tls;secure=true" in body
        and "x-dogwalk-context=" in body
        and "wake" not in body
        and "<Say" not in body,
        f"immediate dial without provisioning: {status} {body}",
    )
    if mock_daytona:
        assert DaytonaMock.searches == DaytonaMock.create_count == DaytonaMock.preview_reads == 0
        # Recovery may replace a SIP leg, but never restarts the telephone clock.
        clock = {"From": TEST_PHONE, "CallSid": "CA_CLOCK"}
        post(base_url, "/voice", clock, token)
        d1_local("UPDATE voice_calls SET started_at=unixepoch()-3300 WHERE call_sid='CA_CLOCK'")
        _, dial = post(base_url, "/voice", clock, token)
        assert 0 < int(dial.split('timeLimit="')[1].split('"')[0]) <= 300
        d1_local("UPDATE voice_calls SET started_at=unixepoch()-3592 WHERE call_sid='CA_CLOCK'")
        _, end = post(base_url, "/voice/after-live", clock, token)
        assert "one-hour limit" in end and "<Gather" not in end
        d1_local("UPDATE voice_calls SET started_at=unixepoch()-3601 WHERE call_sid='CA_CLOCK'")
        for path in ["/voice/after-live", "/voice/recovery", "/voice/recovery/confirm", "/voice"]:
            _, end = post(base_url, path, {**clock, "Digits": "3"}, token)
            assert "one-hour limit" in end and "<Hangup" in end and "<Dial" not in end, path
        d1_local("UPDATE voice_calls SET ended_at=unixepoch() WHERE call_sid='CA_CLOCK'")
        assert "starting" in request_workspace(base_url, token, TEST_PHONE, "CA_TEST2")
        require(
            DaytonaMock.create_count == 1,
            "initial sandbox was not created exactly once",
        )
        require(
            DaytonaMock.last_create_payload.get("image") == "dogwalk-test-image",
            "sandbox image was not configured",
        )
        policy = DaytonaMock.last_create_payload.get("lifecycle_policy", {})
        require(
            DaytonaMock.last_create_payload.get("persistent") is True
            and (policy.get("on_idle_timeout"), policy.get("on_timeout"), policy.get("timeout_seconds")) == ("pause", "pause", 86400)
            and policy.get("wake_on_request") is False,
            f"sandbox lifecycle: {DaytonaMock.last_create_payload}",
        )
        require(
            DaytonaMock.last_create_payload.get("secrets") == [
                "DOGWALK_TEST_AGENT_SECRET", "DOGWALK_TAVILY_API_KEY", "DOGWALK_APIFY_TOKEN"],
            "Agent inference secret was not attached by name",
        )
        reads = DaytonaMock.detail_reads
        status, body = post(
            base_url, "/voice", {"From": TEST_PHONE, "CallSid": "CA_TEST2"}, token
        )
        require(status == 200 and "<Dial" in body, f"voice re-entry: {status} {body}")
        assert DaytonaMock.detail_reads == reads and DaytonaMock.preview_reads == 0


        # Only an explicit Workspace request starts a stopped Sandbox, through transient refusals.
        time.sleep(3.1)
        DaytonaMock.force_state = "stopped"
        DaytonaMock.refuse_starts = 2
        status, body = post(
            base_url, "/voice", {"From": TEST_PHONE, "CallSid": "CA_STOPPED"}, token
        )
        assert DaytonaMock.start_count == 0 and DaytonaMock.detail_reads == reads
        assert "starting" in request_workspace(base_url, token, TEST_PHONE, "CA_STOPPED")
        DaytonaMock.force_state = None
        require(
            status == 200 and "<Dial" in body and DaytonaMock.start_count == 1,
            f"stopped sandbox not started and dialed: {status} {body}",
        )

        # One caught pausing is started once it has paused, without holding up the call.
        time.sleep(3.1)
        DaytonaMock.force_state = "pausing"
        DaytonaMock.pausing_reads = 0
        status, body = post(
            base_url, "/voice", {"From": TEST_PHONE, "CallSid": "CA_PAUSING"}, token
        )
        assert DaytonaMock.pausing_reads == 0
        request_workspace(base_url, token, TEST_PHONE, "CA_PAUSING")
        deadline = time.time() + 5
        while DaytonaMock.start_count < 2 and time.time() < deadline:
            time.sleep(0.1)
        DaytonaMock.force_state = None
        require(status == 200 and "<Dial" in body and DaytonaMock.start_count == 2 and DaytonaMock.pausing_reads >= 3, f"pausing sandbox not started: {status} {body}")

        # One already running has its wall-clock limit restarted, so it outlasts the call.
        time.sleep(3.1)
        DaytonaMock.run_limits.clear()
        post(base_url, "/voice", {"From": TEST_PHONE, "CallSid": "CA_RUNNING"}, token)
        assert not DaytonaMock.run_limits
        request_workspace(base_url, token, TEST_PHONE, "CA_RUNNING")
        deadline = time.time() + 5
        while not DaytonaMock.run_limits and time.time() < deadline:
            time.sleep(0.1)
        require(DaytonaMock.run_limits == [86400], f"run limit not renewed: {DaytonaMock.run_limits}")

        # A broken Sandbox cannot block voice. A Workspace request reports the failure.
        time.sleep(3.1)
        DaytonaMock.force_state = "failed"
        status, body = post(
            base_url, "/voice", {"From": TEST_PHONE, "CallSid": "CA_BROKEN"}, token
        )
        assert "could not read workspace status" in request_workspace(base_url, token, TEST_PHONE, "CA_BROKEN")
        DaytonaMock.force_state = None
        require(
            status == 200 and "<Dial" in body,
            f"broken sandbox blocked voice: {status} {body}",
        )

    status, body = post(
        base_url,
        "/voice/after-live",
        {"From": TEST_PHONE, "CallSid": "CA_TEST2"},
        token,
    )
    require(
        status == 200 and "Voice dropped" in body and "Press 1 to reconnect" in body and "/voice/recovery" in body,
        f"default stream handoff: {status} {body}",
    )
    status, body = post(
        base_url,
        "/voice/recovery",
        {"From": TEST_PHONE, "CallSid": "CA_TEST2", "Digits": "3"},
        token,
    )
    require(
        status == 200
        and "destroys all workspace files" in body
        and "/voice/recovery/confirm" in body,
        f"recovery replacement warning: {status} {body}",
    )

    status, body = post(
        base_url,
        "/voice/menu?attempts=1",
        {
            "From": TEST_PHONE,
            "CallSid": "CA_TEST2",
            "SpeechResult": "status",
            "Confidence": "0.97",
        },
        token,
    )
    require(
        status == 200
        and "Memory is 25 percent used" in body
        and "Disk is 12 percent used" in body,
        f"warm menu status: {status} {body}",
    )

    replacement_call = None
    if mock_daytona:
        DaytonaMock.exists = False
        replacement_call = "CA_REPLACED"
        status, body = post(
            base_url, "/voice", {"From": TEST_PHONE, "CallSid": replacement_call}, token
        )
        require(
            status == 200 and "<Dial" in body and "sip:proj_test@sip.api.openai.com" in body,
            f"deleted sandbox recovery: {status} {body}",
        )
        assert DaytonaMock.create_count == 1
        request_workspace(base_url, token, TEST_PHONE, replacement_call)
        require(
            DaytonaMock.create_count == 2 and DaytonaMock.generation == 2,
            "deleted sandbox was not replaced exactly once",
        )

    status, _ = get(base_url, "/admin")
    require(status == 401, f"admin did not require authentication: {status}")

    # Operator diagnostics are independent of pairing and require operator auth
    # for the page, call discovery, and every incremental read.
    operator_headers = {"authorization": "Basic " + base64.b64encode(f"adam:{LOCAL_ADMIN_PASSWORD}".encode()).decode()}
    for path in ("/admin/api/active-assignments", "/admin/api/state", "/admin/api/state?verbose=1", "/admin/api/events?verbose=1", "/admin/timing", "/admin/api/timing/calls", "/admin/api/timing?call_sid=CA_TEST2", "/admin/api/timing/content?call_sid=CA_TEST2"):
        require(get(base_url, path)[0] == 401, f"operator route is public: {path}")
        require(get(base_url, path, {"authorization": "Bearer paired-browser-credential"})[0] == 401,
                f"operator route accepts pairing bearer: {path}")
    if mock_daytona:
        status, body = get(base_url, "/admin/api/active-assignments", operator_headers)
        require(status == 200 and json.loads(body) == [], "maintenance included a live call")
    status, body = get(base_url, "/admin/timing", operator_headers)
    require(status == 200 and "sequence" in body.lower(), "operator timing page unavailable")

    assert get(base_url, "/admin/api/voice-verify/health", operator_headers)[0] == 404
    status, body = get(base_url, "/admin/api/timing/calls", operator_headers)
    listed = json.loads(body)
    require(status == 200 and listed["calls"] and all("*" in call["caller"] for call in listed["calls"]),
            "operator call discovery missing or caller labels unmasked")
    require(all("phone_number" not in call for call in listed["calls"]), "operator discovery exposed unmasked phone field")
    status, body = get(base_url, "/admin/api/timing/content?call_sid=CA_TEST2", operator_headers)
    require(status == 200 and isinstance(json.loads(body).get("entries"), list), "operator content unavailable for known call")
    require(get(base_url, "/admin/api/timing/content?call_sid=CA_UNKNOWN", operator_headers)[0] == 404,
            "operator content accepted unknown call")
    status, body = get(base_url, "/admin/api/timing?call_sid=CA_TEST2&after=0", operator_headers)
    page = json.loads(body)
    require(status == 200 and page["events"] and all(isinstance(row["detail"], dict) for row in page["events"]),
            "incremental timing API did not return parsed event details")
    require(page["cursor"] == page["events"][-1]["id"] and not page["has_more"], "bad timing cursor")
    status, body = get(base_url, f"/admin/api/timing?call_sid=CA_TEST2&after={page['cursor']}", operator_headers)
    require(status == 200 and json.loads(body)["events"] == [], "timing cursor repeated already-seen rows")
    for suffix, expected in (("call_sid=CA_TEST2&after=-1", 400), ("call_sid=CA_TEST2&after=1.5", 400),
                             ("call_sid=CA_TEST2&after=9007199254740992", 400),
                             ("call_sid=CA_UNKNOWN", 404), ("after=0", 400)):
        require(get(base_url, "/admin/api/timing?" + suffix, operator_headers)[0] == expected,
                f"invalid operator query accepted: {suffix}")

    # OTLP export: same operator gate, pure OTLP bodies, row-local log pages.
    for path in ("/admin/api/otlp/v1/logs?call_sid=CA_TEST2", "/admin/api/otlp/v1/traces?call_sid=CA_TEST2"):
        require(get(base_url, path)[0] == 401, f"OTLP export is public: {path}")
        require(get(base_url, path, {"authorization": "Bearer paired-browser-credential"})[0] == 401,
                f"OTLP export accepts pairing bearer: {path}")
    status, body = get(base_url, "/admin/api/otlp/v1/logs?call_sid=CA_TEST2&after=0", operator_headers)
    records = [r for rl in json.loads(body)["resourceLogs"] for s in rl["scopeLogs"] for r in s["logRecords"]]
    require(status == 200 and records and all(r["observedTimeUnixNano"].isdigit() and r["eventName"] for r in records),
            "OTLP logs export did not return LogRecords")
    require(all("rowId" not in r and "body" not in r for r in records), "OTLP logs carry non-OTLP fields or content")
    # Every writer (front door, Durable Object, timing) records its producer, exported as Resource.
    resources = [{a["key"]: a["value"]["stringValue"] for a in rl["resource"]["attributes"]} for rl in json.loads(body)["resourceLogs"]]
    require(resources and all(r.get("deployment.environment.name") == "local-test" and r.get("service.version") for r in resources),
            f"OTLP log rows without recorded producer: {resources}")
    last = max(int(a["value"]["intValue"]) for r in records for a in r["attributes"] if a["key"] == "dogwalk.journal.row_id")
    status, body = get(base_url, f"/admin/api/otlp/v1/logs?call_sid=CA_TEST2&after={last}", operator_headers)
    require(status == 200 and json.loads(body)["resourceLogs"] == [],
            "OTLP log cursor repeated already-seen rows")
    status, body = get(base_url, "/admin/api/otlp/v1/traces?call_sid=CA_TEST2", operator_headers)
    require(status == 200 and isinstance(json.loads(body)["resourceSpans"], list),
            "OTLP traces export unavailable")
    # The front door mints each Voice Call's W3C trace context once, when the call begins.
    traced = json.loads(subprocess.run(
        [project_wrangler(), "d1", "execute", "dogwalk", "--local", *PERSIST, "--json", "--command",
         "SELECT trace_id, span_id FROM voice_calls WHERE call_sid = 'CA_TEST2'"],
        cwd=WORKER_DIR, check=True, capture_output=True, text=True).stdout)[0]["results"]
    require(traced and re.fullmatch(r"(?!0{32})[0-9a-f]{32}", traced[0]["trace_id"] or "")
            and re.fullmatch(r"(?!0{16})[0-9a-f]{16}", traced[0]["span_id"] or ""), f"call trace context not minted: {traced}")
    # A Prompt Turn started in one call and ended in another: the start's export completes the
    # span by looking the end up across calls (indexed by span_id in real D1).
    # 96 turns, so the lookup needs more than one 90-ID batch.
    turn_trace, turn_span = "4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7"
    turn_spans = [turn_span] + [f"{n + 1:016x}" for n in range(95)]
    def turn_row(call_sid: str, event: str, span: str, extra: str) -> str:
        return (f"INSERT INTO call_activity (call_sid, ts, source, direction, event, detail) VALUES ('{call_sid}', 1, 'agent', "
                f"'internal', '{event}', json_object('agent_session_id', 'ses_{span}', 'started_ms', 1000, 'ts_ms', 1000, "
                f"'trace_id', '{turn_trace}', 'span_id', '{span}'{extra}));")
    subprocess.run([project_wrangler(), "d1", "execute", "dogwalk", "--local", *PERSIST, "--command",
        f"INSERT OR REPLACE INTO voice_calls (call_sid, phone_number, status, started_at, last_activity_at, ended_at) VALUES "
        f"('CA_XCALL_A', '{TEST_PHONE}', 'completed', 1, 2, 2), ('CA_XCALL_B', '{TEST_PHONE}', 'completed', 3, 4, 4);"
        + "".join(turn_row("CA_XCALL_A", "agent.turn.started", span, "") for span in turn_spans)
        + "".join(turn_row("CA_XCALL_B", "agent.turn.stopped", span, ", 'ended_ms', 3500, 'outcome', 'completed'")
                  for span in turn_spans)],
        cwd=WORKER_DIR, check=True, stdout=subprocess.DEVNULL)
    status, body = get(base_url, "/admin/api/otlp/v1/traces?call_sid=CA_XCALL_A", operator_headers)
    spans = [s for rs in json.loads(body)["resourceSpans"] for ss in rs["scopeSpans"] for s in ss["spans"]]
    completed = {s["spanId"] for s in spans if s["name"] == "agent.prompt_turn" and s["traceId"] == turn_trace}
    require(status == 200 and completed == set(turn_spans), f"cross-call Prompt Turns not all completed: {len(completed)}/96")
    for path, expected in (("logs?call_sid=CA_UNKNOWN", 404), ("logs?call_sid=CA_TEST2&after=-1", 400), ("traces?after=0", 400)):
        require(get(base_url, "/admin/api/otlp/v1/" + path, operator_headers)[0] == expected,
                f"invalid OTLP query accepted: {path}")

    status, event, safe_state = first_sse_event(base_url, "adam", LOCAL_ADMIN_PASSWORD)
    require(
        status == 200 and event == "state", f"SSE did not emit state: {status} {event}"
    )
    require(
        safe_state.get("verbose") is False, f"safe SSE marked verbose: {safe_state}"
    )
    require(
        all("*" in row["phone_number"] for row in safe_state["registrations"]),
        "safe SSE exposed phone number",
    )
    assert safe_state["registrations"][0]["root"] == 1 and safe_state["vouches"] == []
    require(
        all("identity_hash" not in row for row in safe_state["registrations"]),
        "safe SSE exposed identity hash",
    )
    require(
        all(
            "detail" not in item
            for call in safe_state["live_calls"]
            for item in call["activity"]
        ),
        "safe SSE exposed activity details",
    )

    status, event, state = first_sse_event(
        base_url, "adam", LOCAL_ADMIN_PASSWORD, verbose=True
    )
    require(state.get("verbose") is True, f"verbose SSE not enabled: {state}")
    require(
        len(state.get("registrations", [])) == 1,
        f"SSE state missing registration: {state}",
    )
    live_calls = state.get("live_calls", [])
    expected_live_calls = 7 if replacement_call else 2
    require(
        len(live_calls) == expected_live_calls,
        f"SSE state missing live calls: {live_calls}",
    )
    test2 = next(call for call in live_calls if call["call_sid"] == "CA_TEST2")
    sources = {activity["source"] for activity in test2["activity"]}
    require(
        {"voice", "hosting", "menu"}.issubset(sources),
        f"call activity sources incomplete: {sources}",
    )
    attestations = [a for a in test2["activity"] if a["event"] == "call.attestation"]
    require(
        len(attestations) == 1,
        f"caller-ID attestation not recorded exactly once per call: {len(attestations)}",
    )

    call_sids = ["CA_TEST1", "CA_TEST2"]
    if replacement_call:
        call_sids += ["CA_STOPPED", "CA_PAUSING", "CA_RUNNING", "CA_BROKEN", replacement_call]
    for call_sid in call_sids:
        status, body = post(
            base_url,
            "/voice/status",
            {
                "From": OTHER_PHONE if call_sid == "CA_TEST1" else TEST_PHONE,
                "CallSid": call_sid,
                "CallStatus": "completed",
                "CallDuration": "42",
            },
            token,
        )
        require(
            status == 204 and body == "",
            f"call status callback failed: {status} {body}",
        )

    _, _, closed_state = first_sse_event(
        base_url, "adam", LOCAL_ADMIN_PASSWORD, verbose=True
    )
    require(
        closed_state.get("live_calls") == [],
        f"completed calls remain live: {closed_state.get('live_calls')}",
    )

    if mock_daytona:
        status, body = post(base_url, "/voice", {"From": TEST_PHONE, "CallSid": "CA_TEST2"}, token)
        assert status == 200 and "<Hangup" in body and "<Dial" not in body
        provider_route_checks(base_url, token, operator_headers)
    print("Caller ID, Sandbox, operator and provider timing checks passed")
    return 0



def provider_route_checks(base_url: str, token: str, headers: dict) -> None:
    """Signed child callbacks enrich an ended root without touching call control."""
    root, child, account = "CA" + "a" * 32, "CA" + "b" * 32, "AC" + "c" * 32
    wrangler = project_wrangler()
    subprocess.run([wrangler, "d1", "execute", "dogwalk", "--local", *PERSIST, "--command",
        f"INSERT OR REPLACE INTO voice_calls (call_sid,phone_number,status,started_at,last_activity_at,ended_at,duration_seconds) "
        f"VALUES ('{root}','{TEST_PHONE}','completed',100,200,200,100)"],
        cwd=WORKER_DIR, check=True, stdout=subprocess.DEVNULL)
    date = "Tue, 10 Nov 2026 17:00:00 +0000"
    requested = []

    def resource(path):
        requested.append(path)
        if path == f"/twilio/Accounts/{account}/Calls/{child}.json":
            body = {"sid": child, "account_sid": account, "parent_call_sid": root, "status": "ringing", "date_created": date,
                    "from": "do-not-retain-phone", "to": "sip:private?cap=do-not-retain-capability"}
            return 200, json.dumps(body).encode(), "application/json"
        return None

    DaytonaMock.get_hooks.append(resource)
    form = {"AccountSid": account, "CallSid": child, "ParentCallSid": root, "CallStatus": "ringing",
            "Timestamp": date, "SequenceNumber": "1", "To": "do-not-retain-phone"}
    require(post(base_url, "/voice/provider-status", form, "bogus")[0] == 403, "provider callback accepted a bad signature")
    require(post(base_url, "/voice/provider-status", form, token)[0] == 204, "signed SIP callback rejected without From")
    deadline = time.time() + 10
    while True:
        _, body = get(base_url, f"/admin/api/timing?call_sid={root}&after=0", headers)
        page = json.loads(body)
        if any(row["event"] == "provider.twilio.call.created" for row in page["events"]):
            break
        require(time.time() < deadline, f"provider metadata did not arrive off-path; local requests: {requested}")
        time.sleep(0.05)
    require(page["call"]["status"] == "completed" and page["call"]["ended_at"] == 200, "child callback revived ended root")
    callback = next(row["detail"] for row in page["events"] if row["event"] == "provider.twilio.callback.ringing")
    require(callback["parent_call_sid"] == root and callback["leg"] == "sip" and callback["sequence_number"] == 1,
            "provider callback lost explicit relationship")
    require(callback["timestamp_precision_ms"] == 1000 and callback["occurred_at_ms"] < callback["received_at_ms"],
            "provider event and receipt clocks conflated")
    require("do-not-retain" not in json.dumps(page), "provider metadata persisted sensitive fields")
    require(post(base_url, "/voice/provider-status", form, token)[0] == 204, "provider retry failed")
    time.sleep(0.2)
    _, body = get(base_url, f"/admin/api/timing?call_sid={root}&after=0", headers)
    require(sum(row["event"] == "provider.twilio.callback.ringing" for row in json.loads(body)["events"]) == 1,
            "provider callback retry was not deduplicated")


REAP_CRON = "17 10 * * *"
DAY = 86400
# Sandbox reaping fixtures, each a User whose assignment was made 60 days ago:
# name -> (Home, provider ID or None for a fresh mock Sandbox, calls). A call is (started days
# ago, ended days ago or None while in progress, linked to the User). "linking" has a call from
# its Home that /voice has not yet linked to the User; "diag" is the assignment the diagnostics
# race rewrites.
REAP_USERS = {
    "working": ("+15555550119", "mock-reap-working", [(45, 45, True)]),
    "unknown": ("+15555550118", "mock-reap-unknown", [(45, 45, True)]),
    "idle": ("+15555550105", None, [(40, 40, True)]),
    "gone": ("+15555550106", "mock-reap-gone", []),
    "recent": ("+15555550107", "mock-reap-recent", [(45, 45, True), (2, 2, True)]),
    "live": ("+15555550108", "mock-reap-live", [(45, 45, True), (0.05, None, True)]),
    "linking": ("+15555550104", "mock-reap-linking", [(45, 45, True), (0.001, None, False)]),
    "diag": ("+15555550103", "mock-diag-old", [(1, 1, True)]),
}
# Users already reaped, whose old Sandboxes are only rows in sandbox_deletions: "pending" was left
# by an interrupted pass (its Sandbox is already gone), "flaky" is refused by Daytona until told.
REAPED_USERS = {"pending": ("+15555550102", "mock-reap-pending"), "flaky": ("+15555550110", "mock-reap-flaky")}


def user_sql(name: str) -> str:
    return f"(SELECT id FROM users WHERE identity_hash = 'reap-{name}')"


def reap_user(name: str, phone: str) -> str:
    return (f"INSERT INTO users (identity_hash, registered_at, home_phone, home_used_at) "
            f"VALUES ('reap-{name}', unixepoch() - {60 * DAY}, '{phone}', unixepoch() - {40 * DAY}); "
            f"INSERT INTO vouches(sponsor_id,recipient_id) VALUES (1,{user_sql(name)})")


def reaped_assignment(name: str, provider: str, due: str = "unixepoch() - 60") -> list[str]:
    """An assignment a pass already cleared, and the sandbox_deletions row it left."""
    return [
        f"INSERT INTO sandbox_assignments (user_id, provider_id, state, provisioning_started_at, created_at) "
        f"VALUES ({user_sql(name)}, NULL, 'reaped', 0, unixepoch() - {60 * DAY})",
        f"INSERT INTO sandbox_deletions (provider_id, user_id, reaped_at, next_attempt_at) "
        f"VALUES ('{provider}', {user_sql(name)}, unixepoch() - {DAY}, {due})",
    ]


def seed_reap_fixture() -> dict[str, int]:
    DaytonaMock.generation += 1
    DaytonaMock.exists = True
    DaytonaMock.detail_reads = 0
    statements = []
    for name, (phone, provider, calls) in REAP_USERS.items():
        provider = provider or f"mock-sandbox-{DaytonaMock.generation}"
        statements.append(reap_user(name, phone))
        statements.append(
            f"INSERT INTO sandbox_assignments (user_id, provider_id, state, provisioning_started_at, created_at) "
            f"VALUES ({user_sql(name)}, '{provider}', 'stopped', unixepoch() - {60 * DAY}, unixepoch() - {60 * DAY})")
        for index, (started, ended, linked) in enumerate(calls):
            end = "NULL" if ended is None else f"unixepoch() - {int(ended * DAY)}"
            statements.append(
                f"INSERT INTO voice_calls (call_sid, phone_number, status, started_at, last_activity_at, ended_at, user_id) "
                f"VALUES ('CA_REAP_{name.upper()}_{index}', '{phone}', '{'in-progress' if ended is None else 'completed'}', "
                f"unixepoch() - {int(started * DAY)}, unixepoch() - {int(started * DAY)}, {end}, "
                f"{user_sql(name) if linked else 'NULL'})")
    statements.append("UPDATE sandbox_assignments SET work_until=unixepoch()+1200 WHERE provider_id='mock-reap-working'")
    statements.append("UPDATE sandbox_assignments SET work_until=unixepoch()-3600 WHERE provider_id='mock-reap-unknown'")
    for name, (phone, provider) in REAPED_USERS.items():
        statements += [reap_user(name, phone), *reaped_assignment(name, provider)]
    d1_local(";\n".join(statements))
    rows = d1_local("SELECT id, identity_hash FROM users WHERE identity_hash LIKE 'reap-%'")
    return {row["identity_hash"].removeprefix("reap-"): row["id"] for row in rows}


def reap_assignments() -> dict[int, dict]:
    rows = d1_local("""SELECT s.user_id, s.provider_id, s.state FROM sandbox_assignments s
        JOIN users u ON u.id = s.user_id WHERE u.identity_hash LIKE 'reap-%'""")
    return {row["user_id"]: row for row in rows}


def reap_deletions() -> dict[str, dict]:
    rows = d1_local("SELECT provider_id, user_id, attempts, next_attempt_at, deleted_at, noticed_at FROM sandbox_deletions")
    return {row["provider_id"]: row for row in rows}


def run_reap_pass(base_url: str, users: dict[str, int], done, where: str = "event LIKE 'sandbox.reap%'") -> list[tuple[str, dict]]:
    """Trigger the daily pass; return the fixture Users' new sandbox.reap* events (or those
    `where` selects) once `done`."""
    mark = d1_local("SELECT COALESCE(MAX(id), 0) AS id FROM audit_log")[0]["id"]
    status, _ = get(base_url, "/__scheduled?cron=" + urllib.parse.quote_plus(REAP_CRON))
    require(status == 200, f"scheduled trigger failed: {status}")
    ids = set(users.values())

    def events() -> list[tuple[str, dict]]:
        rows = d1_local(f"SELECT event, detail FROM audit_log WHERE id > {mark} AND ({where}) ORDER BY id")
        pairs = [(row["event"], json.loads(row["detail"])) for row in rows]
        return [(event, detail) for event, detail in pairs if detail.get("user_id") in ids]

    deadline = time.time() + 15
    while not done(events()) and time.time() < deadline:
        time.sleep(0.2)
    time.sleep(0.5)
    return events()


def by_event(events: list[tuple[str, dict]], name: str) -> dict[int, dict]:
    return {detail["user_id"]: detail for event, detail in events if event == name}


def reap_dry_run_checks(base_url: str) -> dict[str, int]:
    """A dry run only audits candidates: no provider call, no assignment or deletion change."""
    users = seed_reap_fixture()
    before, deletions = reap_assignments(), reap_deletions()
    DaytonaMock.deleted.clear()
    events = run_reap_pass(base_url, users, lambda found: len(found) >= 2)
    require({event for event, _ in events} == {"sandbox.reap.candidate"}, f"dry run events: {events}")
    candidates = by_event(events, "sandbox.reap.candidate")
    require(set(candidates) == {users["idle"], users["gone"]}, f"dry-run candidates: {events}")
    require(all(detail["mode"] == "dry-run" and detail["idle_days"] >= 39 for detail in candidates.values()),
            f"dry-run candidate detail: {events}")
    require(DaytonaMock.deleted == [], f"dry run deleted a Sandbox: {DaytonaMock.deleted}")
    require(reap_assignments() == before, "dry run changed a Sandbox Assignment")
    require(reap_deletions() == deletions, "dry run changed a pending deletion")
    return users


def reap_delete_checks(base_url: str, token: str, users: dict[str, int]) -> None:
    """Delete mode: idle Sandboxes leave service at once and the same pass deletes them (a 404
    counts as gone); it also finishes a deletion an earlier pass left; refused deletions back off;
    recent, in-progress, and not-yet-linked callers are spared; the next call provisions fresh."""
    before = reap_assignments()
    idle_provider = before[users["idle"]]["provider_id"]
    refuse = {"mock-reap-flaky"}
    DaytonaMock.delete_hooks.append(lambda path: 503 if path.rsplit("/", 1)[-1] in refuse else None)
    DaytonaMock.deleted.clear()
    events = run_reap_pass(base_url, users, lambda found: len(by_event(found, "sandbox.reaped")) >= 3
                           and by_event(found, "sandbox.reap.failed"))
    started, reaped, failed = (by_event(events, name) for name in ("sandbox.reap.started", "sandbox.reaped", "sandbox.reap.failed"))
    require(set(started) == {users["idle"], users["gone"]}, f"reaps started: {events}")
    require(set(reaped) == {users["idle"], users["gone"], users["pending"]}, f"reaped: {events}")
    require(reaped[users["idle"]]["already_gone"] is False and reaped[users["gone"]]["already_gone"] is True
            and reaped[users["pending"]]["already_gone"] is True, f"404 not tolerated as already gone: {events}")
    require(set(failed) == {users["flaky"]} and failed[users["flaky"]]["attempts"] == 1, f"refused deletion: {events}")
    require(sorted(DaytonaMock.deleted) == sorted(f"/api/sandboxes/{p}" for p in (idle_provider, "mock-reap-gone", "mock-reap-pending", "mock-reap-flaky")),
            f"provider deletions: {DaytonaMock.deleted}")
    after, deletions = reap_assignments(), reap_deletions()
    for name in ("idle", "gone"):
        require(after[users[name]]["provider_id"] is None and after[users[name]]["state"] == "reaped",
                f"{name} assignment not cleared: {after[users[name]]}")
    for name in ("recent", "live", "linking", "diag", "working", "unknown"):
        require(after[users[name]] == before[users[name]], f"{name} Sandbox was touched: {after[users[name]]}")
    headers = {"authorization": "Basic " + base64.b64encode(f"adam:{LOCAL_ADMIN_PASSWORD}".encode()).decode()}
    status, body = get(base_url, "/admin/api/active-assignments", headers)
    require(status == 200 and "mock-reap-working" not in json.loads(body)
            and "mock-reap-unknown" not in json.loads(body)
            and "mock-reap-recent" in json.loads(body), "maintenance included unattended work")
    for provider in (idle_provider, "mock-reap-gone", "mock-reap-pending"):
        require(deletions[provider]["deleted_at"] is not None, f"deletion not recorded as done: {deletions[provider]}")
    flaky = deletions["mock-reap-flaky"]
    now = d1_local("SELECT unixepoch() AS now")[0]["now"]
    require(flaky["deleted_at"] is None and flaky["attempts"] == 1 and flaky["next_attempt_at"] > now + DAY / 2,
            f"refused deletion not backed off: {flaky}")

    created = DaytonaMock.create_count
    phone = REAP_USERS["idle"][0]
    status, body = post(base_url, "/voice", {"From": phone, "CallSid": "CA_REAP_NEXT"}, token)
    require(status == 200 and "<Dial" in body, f"reaped User's next call: {status} {body}")
    assert DaytonaMock.create_count == created
    request_workspace(base_url, token, phone, "CA_REAP_NEXT")
    fresh = reap_assignments()[users["idle"]]
    require(DaytonaMock.create_count == created + 1 and fresh["provider_id"] == f"mock-sandbox-{DaytonaMock.generation}"
            and fresh["provider_id"] != idle_provider, f"reaped User did not get a fresh Sandbox: {fresh}")
    post(base_url, "/voice/status", {"From": phone, "CallSid": "CA_REAP_NEXT", "CallStatus": "completed"}, token)
    reap_pending_call_checks(base_url, token, users, refuse)


def reap_pending_call_checks(base_url: str, token: str, users: dict[str, int], refuse: set[str]) -> None:
    """A call while the old Sandbox awaits deletion (and Daytona still lists it as running) gets a
    fresh Sandbox, and the pass later deletes the old one without touching the new. A deletion
    refused REAP_STUCK_ATTEMPTS times is flagged stuck, keeps retrying, and never returns to service."""
    DaytonaMock.generation += 1
    DaytonaMock.exists = True
    DaytonaMock.detail_reads = 0
    doomed, phone = f"mock-sandbox-{DaytonaMock.generation}", "+15555550111"
    d1_local(";\n".join([reap_user("waiting", phone), *reaped_assignment("waiting", doomed, due="unixepoch() + 86400")]))
    users["waiting"] = d1_local(f"SELECT id FROM users WHERE identity_hash = 'reap-waiting'")[0]["id"]
    created = DaytonaMock.create_count
    status, body = post(base_url, "/voice", {"From": phone, "CallSid": "CA_REAP_WAITING"}, token)
    require(status == 200 and "<Dial" in body, f"call while deletion pending: {status} {body}")
    assert DaytonaMock.create_count == created
    request_workspace(base_url, token, phone, "CA_REAP_WAITING")
    assert DaytonaMock.last_create_payload["secrets"] == ["DOGWALK_TEST_GUEST_SECRET"]
    fresh = reap_assignments()[users["waiting"]]
    require(DaytonaMock.create_count == created + 1 and fresh["provider_id"] == f"mock-sandbox-{DaytonaMock.generation}",
            f"call adopted the Sandbox awaiting deletion: {fresh}")
    post(base_url, "/voice/status", {"From": phone, "CallSid": "CA_REAP_WAITING", "CallStatus": "completed"}, token)

    # Both come due: the waiting Sandbox is deleted; flaky fails a third time and is flagged.
    DaytonaMock.delete_hooks.insert(0, lambda path: 200 if path == f"/api/sandboxes/{doomed}" else None)
    d1_local(f"""UPDATE sandbox_deletions SET next_attempt_at = unixepoch() - 60 WHERE provider_id = '{doomed}';
        UPDATE sandbox_deletions SET attempts = 2, next_attempt_at = unixepoch() - 60 WHERE provider_id = 'mock-reap-flaky'""")
    DaytonaMock.deleted.clear()
    events = run_reap_pass(base_url, users, lambda found: by_event(found, "sandbox.reaped") and by_event(found, "sandbox.reap.stuck"))
    require(set(by_event(events, "sandbox.reaped")) == {users["waiting"]}, f"pending deletion after a call: {events}")
    require(set(by_event(events, "sandbox.reap.stuck")) == {users["flaky"]}
            and by_event(events, "sandbox.reap.failed")[users["flaky"]]["attempts"] == 3, f"stuck deletion: {events}")
    require(f"/api/sandboxes/{doomed}" in DaytonaMock.deleted, f"old Sandbox not deleted: {DaytonaMock.deleted}")
    require(reap_assignments()[users["waiting"]]["provider_id"] == fresh["provider_id"], "deleting the old Sandbox touched the new one")
    require(reap_assignments()[users["flaky"]] == {"user_id": users["flaky"], "provider_id": None, "state": "reaped"},
            "a stuck Sandbox returned to service")

    # Daytona relents: the next due attempt deletes it, with no second stuck flag.
    refuse.clear()
    d1_local("UPDATE sandbox_deletions SET next_attempt_at = unixepoch() - 60 WHERE provider_id = 'mock-reap-flaky'")
    events = run_reap_pass(base_url, users, lambda found: by_event(found, "sandbox.reaped"))
    require(set(by_event(events, "sandbox.reaped")) == {users["flaky"]} and not by_event(events, "sandbox.reap.stuck"),
            f"retried deletion: {events}")
    require(reap_deletions()["mock-reap-flaky"]["deleted_at"] is not None, "retried deletion not recorded")
    diagnostics_race_checks(base_url, users)


def diagnostics_race_checks(base_url: str, users: dict[str, int]) -> None:
    """A diagnostics refresh that read Sandbox A cannot write A back over an assignment that a
    reap or replacement moved to B while the provider read was in flight."""
    reached, release = threading.Event(), threading.Event()
    requested = []

    def slow_detail(path):
        requested.append(path)
        if path != "/api/sandboxes/mock-diag-old":
            return None
        reached.set()
        release.wait(8)
        return 200, json.dumps({"id": "mock-diag-old", "status": "running"}).encode(), "application/json"

    DaytonaMock.get_hooks.append(slow_detail)
    credentials = base64.b64encode(f"adam:{LOCAL_ADMIN_PASSWORD}".encode()).decode()
    result: dict = {}

    def snapshot():
        request = urllib.request.Request(base_url + "/admin/api/state?verbose=1",
                                         headers={"authorization": f"Basic {credentials}", "user-agent": "dogwalk-smoke-test/1.0"})
        with urllib.request.urlopen(request, timeout=30) as response:
            result["state"] = json.loads(response.read())

    reader = threading.Thread(target=snapshot)
    reader.start()
    try:
        if not reached.wait(15):
            rows = result.get("state", {}).get("registrations", [])
            raise AssertionError(f"diagnostics never read the fixture Sandbox: {requested=}, "
                                 f"registrations={[(r.get('provider_id'), r.get('error')) for r in rows]}")
        d1_local(f"UPDATE sandbox_assignments SET provider_id = 'mock-diag-new', state = 'creating' WHERE user_id = {users['diag']}")
    finally:
        release.set()
        reader.join(30)
        DaytonaMock.get_hooks.remove(slow_detail)
    require("state" in result, "diagnostics snapshot failed")
    old = next(r for r in result["state"]["registrations"] if r["user_id"] == users["diag"])
    require(old["provider_id"] == "mock-diag-old" and old["state"] == "stopped" and not old["error"],
            f"diagnostics did not finish the stale read cleanly: {old}")
    row = reap_assignments()[users["diag"]]
    require(row["provider_id"] == "mock-diag-new" and row["state"] == "creating",
            f"diagnostics refresh clobbered a replaced assignment: {row}")



def project_wrangler() -> str | None:
    local = WORKER_DIR / "node_modules" / ".bin" / "wrangler"
    return str(local) if local.exists() else shutil.which("wrangler")


def prepare_local_fixture(wrangler: str) -> None:
    subprocess.run([wrangler, "d1", "execute", "dogwalk", "--local", *PERSIST, "--file", "schema.sql"],
                   cwd=WORKER_DIR, check=True, stdout=subprocess.DEVNULL)


def main() -> int:
    wrangler = project_wrangler()
    if not wrangler:
        print("wrangler is not installed", file=sys.stderr)
        return 2
    prepare_local_fixture(wrangler)
    d1_local(f"""INSERT INTO users(id, identity_hash, registered_at, home_phone) VALUES(1, lower(hex(randomblob(32))), unixepoch(), '{TEST_PHONE}');
        INSERT INTO access_root VALUES(1,1)""")
    DaytonaMock.detail_reads = 0
    DaytonaMock.generation = 0
    DaytonaMock.create_count = 0
    DaytonaMock.last_create_payload = {}
    DaytonaMock.force_state = None
    DaytonaMock.start_count = 0
    DaytonaMock.preview_reads = 0
    daytona = DaytonaServer(("127.0.0.1", DAYTONA_MOCK_PORT), DaytonaMock)
    thread = threading.Thread(target=daytona.serve_forever, daemon=True)
    thread.start()


    registry = tempfile.mkdtemp(prefix="dogwalk-wrangler-registry-")
    process = start_worker(wrangler, registry, "SANDBOX_REAP_MODE:dry-run")
    try:
        if not wait_port("127.0.0.1", WORKER_PORT, timeout=20):
            print("wrangler dev did not start", file=sys.stderr)
            return 1
        result = run_tests(
            DEFAULT_LOCAL, "local Worker", LOCAL_TOKEN, mock_daytona=True
        )
        if result:
            return result
        # Sandbox reaping: the dry run first, then delete mode, which needs a restart.
        reap_users = reap_dry_run_checks(DEFAULT_LOCAL)

        stop_worker(process)
        process = start_worker(wrangler, registry, "SANDBOX_REAP_MODE:delete")
        if not wait_port("127.0.0.1", WORKER_PORT, timeout=20):
            print("wrangler dev did not restart", file=sys.stderr)
            return 1
        reap_delete_checks(DEFAULT_LOCAL, LOCAL_TOKEN, reap_users)
        print("Sandbox reaping, retries and diagnostics race checks passed")
        return 0
    finally:
        stop_worker(process)
        daytona.shutdown()
        daytona.server_close()
        shutil.rmtree(registry, ignore_errors=True)


def start_worker(wrangler: str, registry: str, *overrides: str) -> subprocess.Popen:
    print("starting wrangler dev")
    extra = [arg for override in overrides for arg in ("--var", override)]
    return subprocess.Popen(
        [
            wrangler,
            "dev", "-c", "wrangler.toml", "-c", "wrangler.walker.toml", *PERSIST,
            "--var", "GUEST_AGENT_SECRET:DOGWALK_TEST_GUEST_SECRET",
            "--port",
            str(WORKER_PORT),
            "--inspector-port",
            str(INSPECTOR_PORT),
            "--ip",
            "127.0.0.1",
            "--var",
            "DEPLOYMENT_ENVIRONMENT:local-test",
            "--var",
            f"TWILIO_AUTH_TOKEN:{LOCAL_TOKEN}",
            "--var",
            f"TWILIO_API_BASE:http://127.0.0.1:{DAYTONA_MOCK_PORT}/twilio",
            "--var",
            "DAYTONA_API_KEY:local-daytona-token",
            "--var",
            f"DOGWALK_IDENTITY_SECRET:{LOCAL_IDENTITY_SECRET}",
            "--var",
            "OPENAI_PROJECT_ID:proj_test",
            "--var",
            f"DAYTONA_API_BASE:http://127.0.0.1:{DAYTONA_MOCK_PORT}/api",
            "--var",
            "DAYTONA_IMAGE:dogwalk-test-image",
            "--var",
            "DAYTONA_REGION:test-region",
            "--var",
            "DAYTONA_AGENT_SECRET:DOGWALK_TEST_AGENT_SECRET",
            "--var",
            f"ADMIN_PASSWORD:{LOCAL_ADMIN_PASSWORD}",
            "--test-scheduled",
            *extra,
        ],
        cwd=WORKER_DIR,
        env={**os.environ, "WRANGLER_REGISTRY_PATH": registry},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def stop_worker(process: subprocess.Popen) -> None:
    if process.poll() is None:
        process.send_signal(signal.SIGTERM)
        process.wait(timeout=10)
    # Wait for the port to be released before a restart binds it again.
    end = time.time() + 10
    while time.time() < end and wait_port("127.0.0.1", WORKER_PORT, timeout=0.3):
        time.sleep(0.2)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except AssertionError as error:
        print(f"FAIL: {error}", file=sys.stderr)
        sys.exit(1)
