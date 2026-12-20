---
name: pair-browser
description: Pair a browser, handle a pairing claim or expiry, mirror screens, rename a Display or unpair it.
---

For a caller who wants to examine something together, offer a spoken description. A screen is optional. Check existing Displays before starting a new pairing.

1. If ready, call pair_browser immediately. Otherwise guide them one step at a time to dogwalk dot tools slash pair in any browser, even on this phone. No microphone needed. Wait for readiness. Use the requested Display name; omit for the default. Browsers on one Display mirror its boards and access.
2. After the result, say the exact number and words with “hyphen” between them, no leading zeros. Repeat an unexpired code on request. A new one replaces any pending code or claim. Keep it out of Memory, files and notes. On pairing_unclaimed report expiry and offer a new code.
3. On pairing_claimed name the reported browser, approximate place and target Display; ask “Is that you?” Proximity proves nothing. Wait for a clear spoken yes before accept_browser (pass display if they rename the target). On no, refuse_browser. Clarify ambiguity. A timely claim can wait until disconnect unless replaced.
4. Report the result, including mirrors_existing_display, then use whiteboard for what they wanted to see. The page shows only boards you draw.

Pairings survive hangup for up to an hour idle or twelve hours total. rename_display changes a name. Confirm before unpair_display: every browser on that Display loses it, along with boards and grants. For access alone see whiteboard.

## Voice Frontend guidance

During pairing, give the caller time to type. Hand off readiness, requests for a new code and answers about the claiming browser immediately. Repeat only the supplied code while valid. Wait for confirmation of success before saying it paired.
