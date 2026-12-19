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
    async def test_replayed_request_keeps_its_original_permission_id(self):
        manager = SessionManager(".", asyncio.Queue())
        s = ManagedSession("Maple", "remote")
        manager.sessions[s.alias] = manager.by_id[s.session_id] = s
        request = {"id": "a", "sessionID": "remote", "action": "test"}
        manager._on_permission(request)
        original = manager.events.get_nowait()["permission_id"]
        withdrawn = manager._withdraw_permissions(s)
        manager._on_permission(request)
        manager._queue_verification(s, withdrawn)
        manager._on_permission(request)
        self.assertTrue(manager.events.empty())
        manager.agent.request = AsyncMock(return_value={"data": [request]})
        inspected = await manager.inspect_managed_session(s.alias)
        self.assertEqual([p["permission_id"] for p in inspected["pending_permissions"]], [original])

    async def test_retry_only_inbox_and_defer_permission_read_after_lost_interrupt(self):
        manager = SessionManager(".", asyncio.Queue())
        s = ManagedSession("Maple", "remote")
        manager.sessions[s.alias] = s
        manager._start_turn(s)
        s.permissions["p1"] = {"request_id": "a", "title": "test", "options": []}
        manager.agent.request = AsyncMock(side_effect=[
            {"data": {"id": "i"}}, TimeoutError(), {"data": [{"id": "i"}]}, TimeoutError(),
            {"data": [{"id": "a"}]},
        ])
        result = await manager.steer_prompt_turn(s.alias, "correction")
        self.assertIn("interrupt unconfirmed", result["delivery"])
        self.assertEqual([c.args[0] for c in manager.agent.request.await_args_list], ["POST", "GET", "GET", "POST"])
        self.assertIn("p1", s.checking)
        inspected = await manager.inspect_managed_session(s.alias)
        self.assertEqual(inspected["pending_permissions"][0]["permission_id"], "p1")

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
