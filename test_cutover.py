# /// script
# requires-python = ">=3.12"
# dependencies = ["daytona==2.2.0"]
# ///
"""Synthetic provider and private input tests. No production clients."""
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import cutover as c


class Cutover(unittest.TestCase):
    def setUp(self):
        self.rows = [dict(user_id=i, identity_hash=str(i)*64, provider_id=f"id{i}") for i in (1, 2)]
        self.sandboxes = [Mock(id=r["provider_id"], labels={**c.MANAGED, "dogwalk.dev/identity":
                          "identity-v1:" + r["identity_hash"]}, state="paused") for r in self.rows]
        self.client = Mock()
        self.page = SimpleNamespace(items=self.sandboxes, total=2, next_cursor=None)
        self.client.search.return_value = self.page
        self.client.get.side_effect = {s.id:s for s in self.sandboxes}.__getitem__
        self.plan = c.inventory(self.client, self.rows)

    def test_clean_start(self):
        c.retire(self.client, self.plan, lambda: self.rows)
        self.client.search.assert_called_with(labels={"dogwalk.dev/managed-by":"dogwalk"}, limit=100)
        with self.assertRaises(RuntimeError):
            c.receipts(self.client, self.plan)
        for sandbox in self.sandboxes:
            sandbox.delete.assert_called_once_with(timeout=120)
            sandbox.state, sandbox.raw_state = "destroyed", "deleted"
        with self.assertRaises(RuntimeError):
            c.receipts(self.client, self.plan)
        self.page.items, self.page.total = [], 0
        self.assertEqual(len(c.receipts(self.client, self.plan)), 2)

    def test_receipts_require_matching_tombstones_without_deleting_again(self):
        self.page.items, self.page.total = [], 0
        for sandbox in self.sandboxes:
            sandbox.state, sandbox.raw_state = "destroyed", "deleted"
        first = self.sandboxes[0]
        for state, raw in [("deleted", "deleted"), ("destroyed", "deleting"), ("destroying", "deleted")]:
            with self.subTest(state=state, raw=raw), patch.multiple(first, state=state, raw_state=raw):
                with self.assertRaisesRegex(RuntimeError, "Deletion not confirmed"):
                    c.receipts(self.client, self.plan)
        with patch.dict(first.labels, {"dogwalk.dev/identity": "unrelated"}), self.assertRaises(RuntimeError):
            c.receipts(self.client, self.plan)
        for sandbox in self.sandboxes:
            sandbox.delete.assert_not_called()

    def test_refuse_partial_or_changed_ownership(self):
        for rows in (self.rows[1:], self.rows + [dict(user_id=3, identity_hash=None, provider_id=None)]):
            with self.assertRaises(RuntimeError):
                c.retire(self.client, self.plan, lambda: rows)
        for key in ("dogwalk.dev/identity", "dogwalk.dev/managed-by"):
            with patch.dict(self.sandboxes[1].labels, {key:"unrelated"}), self.assertRaises(RuntimeError):
                c.retire(self.client, self.plan, lambda: self.rows)
        for sandbox in self.sandboxes:
            sandbox.delete.assert_not_called()

    def test_private_inputs(self):
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / "phone"
            source.write_text("+12025550123\n")
            source.chmod(0o600)
            self.assertEqual(c.verified_phone(source), "+12025550123")
            source.chmod(0o644)
            with self.assertRaises(RuntimeError):
                c.verified_phone(source)
        with patch.dict(os.environ, DOGWALK_NEW_GUEST_KEY="synthetic"):
            self.client.secrets.get.return_value.allowed_domains = ["api.openai.com"]
            c.install_guest(self.client)
            self.assertNotIn("DOGWALK_NEW_GUEST_KEY", os.environ)
            self.client.secrets.set.assert_called_once_with(c.GUEST, "synthetic",
                allowed_domains=["api.openai.com"], if_not_exists=True)


if __name__ == "__main__":
    unittest.main()
