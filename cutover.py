# /// script
# requires-python = ">=3.12"
# dependencies = ["daytona==2.2.0"]
# ///
"""Dogwalk cutover helpers. The command line only reads inventory and reports counts."""
import json
import os
import re
import stat
import tomllib
import urllib.request
from pathlib import Path

from deploy import ACCOUNT_ID, CF_PROFILE, ROOT, daytona_client

MANAGED = {"dogwalk.dev/managed-by": "dogwalk"}
GUEST = "DOGWALK_GUEST_OPENAI_API_KEY"


def assignments():
    """Use the existing personal profile. No calls, phone numbers or secret values in output."""
    config = tomllib.loads((ROOT / "cf_worker/wrangler.toml").read_text())
    [db] = [d for d in config["d1_databases"] if d["binding"] == "DB" and d["database_name"] == "dogwalk"]
    url = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/d1/database/{db['database_id']}/query"
    token = json.loads(CF_PROFILE.read_text())["oauth_token"]
    sql = """SELECT s.user_id,u.identity_hash,s.provider_id FROM sandbox_assignments s
             LEFT JOIN users u ON s.user_id=u.id
             WHERE s.provider_id IS NOT NULL OR s.state NOT IN ('missing','reaped')
             UNION ALL SELECT NULL,NULL,NULL WHERE EXISTS
               (SELECT 1 FROM sandbox_deletions WHERE deleted_at IS NULL)
               OR EXISTS (SELECT 1 FROM voice_calls WHERE ended_at IS NULL AND started_at>unixepoch()-86400)"""
    request = urllib.request.Request(url, data=json.dumps({"sql":sql}).encode(),
                                     headers={"Authorization":f"Bearer {token}", "Content-Type":"application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        result = json.load(response)
    if not result["success"] or not result["result"][0]["success"]:
        raise RuntimeError("D1 inventory failed")
    return result["result"][0]["results"]


def verify(sandbox, provider_id, identity):
    labels = sandbox.labels or {}
    if (sandbox.id != provider_id or labels.get("dogwalk.dev/managed-by") != "dogwalk"
            or labels.get("dogwalk.dev/identity") != f"identity-v1:{identity}"):
        raise RuntimeError("Dogwalk ownership mismatch")


def inventory(client, rows):
    expected = {}
    for row in rows:
        provider = row["provider_id"]
        identity = row["identity_hash"]
        if not provider or provider in expected or not re.fullmatch("[a-f0-9]{64}", identity or ""):
            raise RuntimeError("Incomplete assignment, live call or pending deletion")
        expected[provider] = (row["user_id"], identity)
    page = client.search(labels=MANAGED, limit=100)
    seen = set()
    total = page.total
    while True:
        for item in page.items:
            if item.id in seen or item.id not in expected:
                raise RuntimeError("Unexpected managed Sandbox; resolve privately before proceeding")
            verify(item, item.id, expected[item.id][1])
            seen.add(item.id)
        if not page.next_cursor:
            break
        page = client.search(labels=MANAGED, limit=100, cursor=page.next_cursor)
    if seen != set(expected) or len(seen) != total:
        raise RuntimeError("Incomplete or changed provider inventory")
    for provider, (_, identity) in expected.items():
        verify(client.get(provider), provider, identity)
    return expected


def retire(client, approved, read_rows=assignments):
    """Cutover only, after freezing writers and saving the verified private manifest."""
    if inventory(client, read_rows()) != approved:
        raise RuntimeError("Inventory changed after approval")
    for provider, (_, identity) in approved.items():
        sandbox = client.get(provider)
        verify(sandbox, provider, identity)
        sandbox.delete(timeout=120)


def receipts(client, approved):
    """A successful delete request alone is insufficient. Refuse incomplete cleanup."""
    for provider, (_, identity) in approved.items():
        # Require an identifiable tombstone. A missing lookup cannot prove
        # ownership or distinguish deletion from a change of project.
        sandbox = client.get(provider)
        verify(sandbox, provider, identity)
        # Daytona 2.2.0 normalizes the wire status "deleted" to "destroyed".
        if (sandbox.state, sandbox.raw_state) != ("destroyed", "deleted"):
            raise RuntimeError("Deletion not confirmed")
    page = client.search(labels=MANAGED, limit=100)
    if page.items or page.total or page.next_cursor:
        raise RuntimeError("Managed inventory is not empty")
    return [(user, identity, provider) for provider, (user, identity) in approved.items()]


def verified_phone(source):
    """An operator-designated private file containing one verified E.164 number."""
    with os.fdopen(os.open(Path(source).expanduser(), os.O_RDONLY | os.O_NOFOLLOW), "r") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise RuntimeError("Use an owner-only regular file")
        phone = handle.read(128).strip()
        if handle.read(1) or not re.fullmatch(r"\+[1-9][0-9]{7,14}", phone):
            raise RuntimeError("Expected one verified E.164 number")
        return phone


def install_guest(client):
    """Only after approval of the Daytona project and dedicated inference credential."""
    key = os.environ.pop("DOGWALK_NEW_GUEST_KEY")
    if not key.strip() or key != key.strip():
        raise RuntimeError("Invalid guest key input")
    client.secrets.set(GUEST, key, allowed_domains=["api.openai.com"], if_not_exists=True)
    if list(client.secrets.get(GUEST).allowed_domains or []) != ["api.openai.com"]:
        raise RuntimeError("Guest host restriction not verified")


if __name__ == "__main__":
    try:
        plan = inventory(daytona_client(), assignments())
    except Exception as error:
        raise SystemExit(f"Cutover blocked: {type(error).__name__}; check assignments, calls and ownership privately") from None
    print(f"Read-only: {len(plan)} matched Dogwalk assignments; no changes")
