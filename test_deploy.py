"""Offline deployment safeguards. No provider credentials or network calls."""
import json
import tomllib
import unittest
from unittest.mock import Mock, patch

import deploy


class Deployment(unittest.TestCase):
    def test_image_and_secret_gate(self):
        config = tomllib.loads((deploy.ROOT / "cf_worker/wrangler.toml").read_text())["vars"]
        def check(**changes):
            deploy.check_config(config | changes, "dogwalk-agent-20261221-v2", "us-east-ash-1")
        catalog = json.loads((deploy.ROOT / "cf_worker/src/orchestrator_models.json").read_text())
        for model in catalog["openai"]["models"]:
            check(ORCHESTRATOR_MODEL=model, ORCHESTRATOR_REASONING_EFFORT="low")
        with self.assertRaises(SystemExit):
            check(ORCHESTRATOR_MODEL="gpt-6.3-astra-unknown")
        with self.assertRaises(SystemExit):
            check(ORCHESTRATOR_REASONING_EFFORT="unsupported")
        check(ORCHESTRATOR_MODEL="local", ORCHESTRATOR_API_BASE="https://example.org/v1")
        sandbox = json.loads((deploy.ROOT / "sandbox_opencode.json").read_text())
        self.assertEqual(sandbox["model"], "openai/gpt-6.1-terra")
        self.assertEqual(sandbox["agents"], {"title": {"model": "openai/gpt-6-luna"}})
        check()
        check(GUEST_AGENT_SECRET="DOGWALK_GUEST_OPENAI_API_KEY")
        for changes in [dict(DAYTONA_IMAGE="dogwalk-agent-20261221-v1"),
                        dict(DAYTONA_IMAGE="dogwalk-agent-20261125-v1"),
                        dict(GUEST_AGENT_SECRET=None),
                        dict(DAYTONA_IMAGE="dogwalk-agent-20261218-v1"),
                        dict(GUEST_AGENT_SECRET=config["DAYTONA_AGENT_SECRET"])]:
            with self.assertRaises(SystemExit):
                check(**changes)

    def test_web_secrets_require_exact_hosts(self):
        config = tomllib.loads((deploy.ROOT / "cf_worker/wrangler.toml").read_text())["vars"]
        provider = Mock()
        hosts = {"DOGWALK_TAVILY_API_KEY": ["api.tavily.com"], "DOGWALK_APIFY_TOKEN": ["api.apify.com"]}
        provider.secrets.get.side_effect = lambda name: Mock(allowed_domains=hosts.get(name, ["api.openai.com"]))
        deploy.check_secret_hosts(provider, config)
        for name, domains in hosts.items():
            with patch.dict(hosts, {name: domains + ["other.example"]}):
                with self.assertRaisesRegex(SystemExit, name):
                    deploy.check_secret_hosts(provider, config)

    @patch("deploy.wait_for_no_call")
    @patch("deploy.daytona_client")
    @patch("deploy.active_ids")
    def test_only_current_assignments_and_no_dry_run_wake(self, active, client, wait):
        sandbox = Mock(id="active", state="paused")
        client.return_value.get.return_value = sandbox
        active.return_value = {"active"}
        deploy.refresh(1, patch=True, apply=False)
        client.return_value.get.assert_called_once_with("active")
        client.return_value.search.assert_not_called()
        self.assertEqual(sandbox.method_calls, [])
        active.side_effect = [{"active"}, set(), set()]
        deploy.refresh(1, patch=True, apply=True)
        sandbox.start.assert_not_called()
        sandbox.pause.assert_not_called()
        sandbox.stop.assert_not_called()
        # A Prompt Turn starting between discovery and the final maintenance
        # check removes this running Sandbox from the eligible set.
        sandbox.state = "started"
        active.side_effect = [{"active"}, set()]
        deploy.refresh(1)
        sandbox.pause.assert_not_called()
        sandbox.stop.assert_not_called()


if __name__ == "__main__":
    unittest.main()
