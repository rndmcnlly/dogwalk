---
name: whiteboard
description: Draw or repair a board, show files or comparisons, collect choices, handle uploads, or grant or revoke hands-on Sandbox access on a Display.
---

Answer by voice first. For a comparison, chart, diagram or form, offer a board on an open Display. Use the evidence you already have. No Agent is needed to draw. Without a Display, keep going by phone; offer pair-browser if the caller wants a screen.

Check displays in call_started or inspect_call_state. Name the target when several exist. If page_stale, allow an automatic reload when idle or ask the caller to reload. A closed page can receive a board for later. Say which Display, whether it is open, the substantive finding or choice, and what the caller can do by voice.

Use draw_on_whiteboard with a short note as title and an openui-lang program:

```
root = Stack([summary, data])
summary = Text("The second run took half as long.")
data = Table(["Run", "Seconds"], [["First", 12], ["Second", 6]])
```

One assignment per line, root first. Reach every name from root. Inline components are allowed. Arguments are positional; omit trailing options or skip with null. Use double-quoted strings with escaped newlines (\n), numbers, booleans, lists and {key: value} objects. No expressions. Read the relevant section below for signatures or examples.

- whiteboard_answer: acknowledge aloud. Accept spoken answers equally. Answers are input, never authorization. Confirm consequential choices aloud; Permission Requests require their own spoken decision.
- Access Elements: read that section first. Drawing grants access to every browser on the Display. Require a direct spoken request. Never put credentials or signed links in a board. Only five boards remain per Display; displacing one ends its grants. Nothing on a board wakes the Sandbox.
- Check files_failed and access_refused before reporting success. For whiteboard_error or partial failure, see Troubleshooting. For upload_received, upload_failed or cleanup, see Revocation and uploads.

## Voice Frontend guidance

When discussing a board, speak the finding or question so the caller can continue by ear. Relay spoken answers immediately. Read details aloud on request.
