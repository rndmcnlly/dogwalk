# /// script
# requires-python = ">=3.11"
# dependencies = ["openai>=2,<3", "httpx>=0.28,<0.29"]
# ///
"""Exercise the exact Sandbox SDK example offline: uv run --script test_sandbox_inference.py."""

import os
from pathlib import Path
import ssl
from unittest.mock import patch

import httpx
import openai


def test_inference_client():
    example = Path(__file__).with_name("sandbox_opencode_agents.md").read_text().split("```python\n")[1].split("```")[0]
    namespace = {}
    exec(example, namespace)
    make_client = namespace["inference_client"]
    initialize = httpx.Client.__init__
    context = ssl.create_default_context()
    requests = []

    def respond(request):
        requests.append(request)
        assert str(request.url) == "https://api.openai.com/v1/models"
        assert request.headers["authorization"] == "Bearer synthetic-placeholder"
        return httpx.Response(429, json={"error": {"message": "test"}})

    def offline(self, **kwargs):
        assert kwargs["verify"] is context
        assert context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED
        assert kwargs["follow_redirects"] is False
        initialize(self, transport=httpx.MockTransport(respond), trust_env=False, **kwargs)

    with patch.dict(os.environ, {"OPENAI_API_KEY": "synthetic-placeholder"}, clear=True), \
            patch.object(ssl, "create_default_context", return_value=context) as trust, \
            patch.object(httpx.Client, "__init__", offline):
        with make_client() as client:
            trust.assert_called_once_with(cafile="/etc/ssl/certs/ca-certificates.crt")
            try:
                client.models.list()
            except openai.RateLimitError:
                pass
            else:
                raise AssertionError("lost the service error")
        assert len(requests) == 1
        os.environ["SSL_CERT_FILE"] = __file__
        # Mock trust loading: a readable file supplied by the runtime takes precedence.
        with make_client():
            trust.assert_called_with(cafile=__file__)
        with patch.object(os, "access", return_value=False), make_client():
            trust.assert_called_with(cafile="/etc/ssl/certs/ca-certificates.crt")
        os.environ["SSL_CERT_FILE"] = __file__ + ".missing"
        with make_client():
            trust.assert_called_with(cafile="/etc/ssl/certs/ca-certificates.crt")
        os.environ["SSL_CERT_FILE"] = __file__
        trust.reset_mock()
        trust.side_effect = ssl.SSLError("no trust bundle")
        try:
            make_client()
        except ssl.SSLError:
            pass
        else:
            raise AssertionError("failed open without system trust")
        trust.assert_called_once_with(cafile=__file__)


if __name__ == "__main__":
    test_inference_client()
