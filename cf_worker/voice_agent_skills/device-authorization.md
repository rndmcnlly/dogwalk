---
name: device-authorization
description: A Sandbox tool needs account sign-in, a device code or verification page, or the caller wants to remove that access.
---

First check whether direct public browsing answers the question. For a requested Sandbox login, explain which account and permissions the tool needs: every session there can use the credential after hangup, even one misled by a file or page. Agree on minimum scope and wait for spoken consent. The caller needs access to the provider's verification page; Dogwalk pairing is optional. If unavailable, defer login and continue what you can by phone.

1. Ask a session to check installation and existing login without exposing tokens. If needed install from signed vendor packages, start the agreed device flow and keep it running. Request only the public verification address and one-time user code. For GitHub: `gh auth login --hostname github.com --git-protocol https --web`. Check default scopes before proceeding.
2. Verify the provider and public destination before relaying. Never ask for passwords, bearer tokens or codes sent to the caller. For this login's user code, use precise-transcription: say the public address in words (“github dot com slash login slash device”) and group the code. On request show the public page on a Whiteboard; a QrCode may carry only that public address. Keep the code out of boards, Memory and subsequent Agent prompts.
3. Ask them to check account and permissions on the provider's page before approving. On expiry request a fresh flow. Verify the result from the session (account and scopes only); caller approval alone cannot establish success. Report it aloud.
4. Remember only the verified tool, account and scopes; recheck before relying on them. For removal ask a session to sign out locally (`gh auth logout --hostname github.com` for GitHub). Explain provider revocation separately (GitHub Settings, Applications, Authorized OAuth Apps).
