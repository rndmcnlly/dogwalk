# /// script
# requires-python = ">=3.12"
# dependencies = ["openai", "python-dotenv"]
# ///
"""Offline permission races in the text harness."""
import asyncio
import unittest
from unittest.mock import AsyncMock

from orchestrator_spike import ManagedSession, SessionManager


class PermissionRecovery(unittest.IsolatedAsyncioTestCase):
    async def test_unknown_request_answered_during_catch_up(self):
        manager = SessionManager(".", asyncio.Queue())
        s = ManagedSession("Maple", "remote")
        manager.sessions[s.alias] = manager.by_id[s.session_id] = s

        async def request(method, path):
            if path.endswith("/permission"):
                manager._on_permission_replied({"requestID": "missed"})
                return {"data": [{"id": "missed", "sessionID": "remote"}]}
            return {"data": {}}

        manager.agent.request = request
        await manager.catch_up()
        self.assertFalse(manager.permission_reads)
        self.assertFalse(s.permissions)
        self.assertTrue(manager.events.empty())

    async def test_reply_and_later_withdrawal_during_retry(self):
        manager = SessionManager(".", asyncio.Queue())
        s = ManagedSession("Maple", "remote")
        manager.sessions[s.alias] = s
        s.permissions["p1"] = {"request_id": "old", "title": "first", "options": []}
        manager.agent.request = AsyncMock(side_effect=RuntimeError("offline"))
        await manager._reconcile_withdrawn(s, manager._withdraw_permissions(s))
        self.assertIn("p1", s.checking)

        async def stale(*args):
            manager._on_permission_replied({"requestID": "old"})
            s.checking["p2"] = {"request_id": "new", "title": "second", "options": []}
            return {"data": [{"id": "old"}]}

        manager.agent.request = stale
        await manager.inspect_managed_session(s.alias)
        self.assertFalse(s.permissions)
        self.assertEqual(list(s.checking), ["p2"])
        self.assertEqual(manager.events.get_nowait()["kind"], "permission_no_longer_pending")
        manager.agent.request = AsyncMock(return_value={"data": [{"id": "new"}]})
        result = await manager.inspect_managed_session(s.alias)
        self.assertEqual(result["pending_permissions"][0]["permission_id"], "p2")
        self.assertTrue(manager.events.empty())


if __name__ == "__main__":
    unittest.main()
