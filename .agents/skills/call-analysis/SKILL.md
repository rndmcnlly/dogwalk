---
name: call-analysis
description: Pull, review, or analyze a Dogwalk call or playtest: transcripts, delegation, media perception, call costs, Orchestrator behavior, Progress Beats, Memory, pairing, whiteboard, vouches, Agent errors, deploy timing, "what happened on that call". Use before writing any ad hoc curl or Python against the Diagnostics API.
---

# Call analysis

Review Dogwalk calls from data, not from impressions. Read `DOMAIN.md` for terms (Memory, Progress Beat, Bid, Paired Browser, Whiteboard, Vouch).

## Start with the CLI

```sh
uv run --script playtest.py --list          # recent calls
uv run --script playtest.py                 # latest call: transcript, orchestrator, boundary, stats, reminders
uv run --script playtest.py 2               # previous call, or a Call SID prefix
uv run --script playtest.py --only reminders   # or transcript | orchestrator | boundary | stats
uv run --script playtest.py --deploys       # Worker deployments interleaved with calls, PT
uv run --script playtest.py --full          # no truncation; --width N otherwise
uv run --script playtest.py --only timing --full  # detailed millisecond server timeline
```

Read `reminders` first. Treat matches as leads: discussing call costs can trigger the paid generation reminder. Check every `boundary` hit: a phone number never belongs in an Agent prompt or steer.

Masking is on by default (phone numbers become `+1XXX..NN`, Invite Code words `p***`). `--unmask` is for Adam only; never paste unmasked output into a report or commit.

## Raw API, when the CLI lacks something

Use `playtest.api(path)` from the repo root for authenticated reads. Pin the same SID prefix across pulls. The CLI hides successful tool outputs even with `--full`: join them in retained context by `call_id`. Mask any excerpts before displaying them. Keep pulls in a private temporary directory outside the repo.

- `https://dogwalk.tools/admin/api/calls?verbose=1&limit=N`: `calls[].activity[]` rows `{ts, source, event, detail}` with `detail` a JSON string. Families: `voice.live.*` (including `voice.live.usage`, the Live model's audio seconds and context `usage_ratio`, and `voice.live.command.rejected`, a say, brief, or other sideband command the provider refused), `voice.opening`, `voice.fixture.*`, `voice.delegation.received`, `voice.continuation.forwarded` (caller speech after a Handoff that never got its own), `orchestrator.model` (usage with `input_tokens_details.cached_tokens` and `cache_write_tokens`; `prompt_cache`, OpenAI's diagnosis of the step against the previous one: `type`, a miss `reason`, `cache_missed_tokens`), `orchestrator.say`, `orchestrator.tool` (name, ok), `session.beat` (text, narrate, kind), `session.beat.coalesced`, `session.narrated`, `session.followed`, `agent.turn.*` (including `agent.turn.steered`, `steer_delivered`, `observed` for a turn another client began, and `caught_up` for one that ended while Dogwalk was not listening), `agent.session.*`, `agent.permission.*` (`resolved_elsewhere` when another client answered), `agent.connected`, `agent.disconnected`, `pairing.*`, `whiteboard.*` (including `whiteboard.uploaded` `{board_id, bytes, last}` and `whiteboard.upload_failed` `{board_id, status}`), `takeover.*`, `orchestrator.context.trimmed|cut`, `call.completed`.
- `https://dogwalk.tools/admin/api/conversations?verbose=1` (one item): `orchestrator_context` (Responses items: user messages with `[handoff ...]` and `[harness event] kind: json` lines, `function_call`, `function_call_output` joined by `call_id`), `call_marks` (one per voice session; a call spans its marks), `call_transcripts` (one per voice session, verbatim), `current_transcript`, `memory`, `memory_versions`, `context_archives`, `context_tokens`.
- A call's `call_ended` harness event arrives with the next `call_started`, so it sits at the start of the next call's slice.

## Extension policy

Keep `playtest.py` small; this skill carries the checklist as prose.

1. Prose first: a new kind of check starts here, with the raw API pointer.
2. Crystallize into the CLI after repeated use (you wrote the same extraction twice) or after a stumble, shaped so that stumble cannot recur.
3. When a review later finds that the needed context was in the data all along, add a Reminder in `reminder_lines`, with a one-line comment naming the incident so the reason survives.
4. A feature that adds a domain concept updates this checklist in the same change, as it updates `DOMAIN.md`.

## Checklist (what to look for, and why)

- **Code Mode calculations and scratch storage:** check `execute` inputs and joined outputs for actual computation, especially when the Voice Agent suggests a calculator. Did it verify boundary cases without waking the Sandbox? Distinguish fresh variables, `sessionStorage` across executions in one telephone call (including reconnects), and `localStorage` across calls at the User's request. For stopwatch results compare server execution times, allowing for speech and processing delay. Verify writes independently of later errors. Mask private values.

- **Arc and outcomes:** what the caller wanted, what got done. Verify claims against tool outputs and `turn_stopped` agent messages; "done" spoken is not done.
- **Frontend vs Orchestrator split:** handoffs that should have happened; handoffs with no `say` (stats shows `none`); the Frontend claiming results before a turn began; aliases the Frontend invented instead of naming given ones. Several caller utterances merged into one transcript entry suggest the Frontend never responded between them.
- **Latency:** handoff to first `say` (stats), model p50 and max; long silences in the transcript.
- **Delegation messaging:** compare `handoff.started`, `agent.turn.started` or direct tool execution, and `live.received` input/output transcript deltas on the Worker clock. Identify who supplied each announcement: Frontend filler, Orchestrator `say`, or `session.narrated` Progress Beat. Check for repeated plans with no new information. Speech can overlap work. Check the last transcribed words for an interrupted qualification. For `none`, look for a newer Handoff, a held answer or a result under another event.
- **Precise latency:** `--only timing --full` opts into `voice.timing` rows (`/admin/api/calls?verbose=1&timing=1`). Sort by `detail.ts_ms`, not database insertion order; timing writes are batched. Use delegation/request/tool-call/RPC IDs and `live_session_id` for joins. `live.received.queue_ms` is receipt-to-handler delay; handoff preparation no longer waits for transcript (GPT-Live sends it before the delegation), and `voice.continuation.forwarded` marks caller speech forwarded after a handoff that never got its own; model spans separate headers from body completion; `live.held` versus `live.sent` distinguishes speech queueing from transport send. Provider media offsets are a separate clock. Transcript output and `say` acceptance are not telephone playout. Old records have second-only precision; resets can lose the pending timing batch.
- **Live operator view:** `/admin/timing` is operator-authenticated and independent of browser pairing. Its incremental API `/admin/api/timing?call_sid=...&after=0` uses insertion IDs as cursors (500 rows/page, drain `has_more`), but observations must be drawn in timestamp order. It covers all callers. Agent tool IDs/status/kind and Prompt Turn Alias/Agent Session ID support Agent lanes; missing nested-session relationships are unknown, not evidence that no subagent ran.
- **External event provenance:** `provider.twilio.*` observations distinguish `occurred_at_ms` from `received_at_ms`, with `event_time_source`, `clock_id`, and `timestamp_precision_ms`. Use occurrence time for diagram placement when known; null means receipt-only evidence. Twilio's standard dates are second-resolution, and receipt minus occurrence includes clock skew. SIP child progress callbacks link to the PSTN root via `ParentCallSid`. Call resource metadata arrives asynchronously; request/response Call Events are backfilled by a durable cron job after sixteen minutes. Preserve insertion cursors when pulling late events; historical observations do not change operational state. No paid Insights is enabled.
- **Content alongside timing:** the operator page's `Show content` is independent of raw metadata. `/admin/api/timing/content?call_sid=...` recovers retained transcripts and scoped Orchestrator history; future `voice.timing` observations may contain bounded `content_text`/`content_kind`. Preserve the distinction between exact observation correlations, media-relative saved transcripts, and unknown timing. These are private operator records: never commit content pulls or screenshots with private conversation text. Paired Browser credentials do not authorize this endpoint.
- **OpenTelemetry view:** `uv run --script otlp_send.py CA... --signals traces` sends one call's metadata-only export to a local OTLP receiver (drop `--signals` for an `otelcol-contrib` that also takes logs). For a waterfall, run a stock Jaeger v2 binary (OTLP on `localhost:4318`, UI on `localhost:16686`, traces only); `--save DIR` keeps the bodies, which come from production and stay out of Git. Never send them to a hosted service. Read `dogwalk.context`: `recorded_at_start` means the Worker minted the IDs when the operation began (calls after 2026-11-11), `derived` means the export reconstructed them from older rows. Model spans are `chat {model}` with `gen_ai.*` and the provider's `x-request-id`; a `gen_ai.provider.name` appears only for OpenAI hosts. A Prompt Turn is its own trace linked to the call that started it; the starting call's export completes a turn that ended under a later call. Missing spans are evidence, not bugs: a start whose log names a span that was never exported had no observed end. Rows before the native Agent API (2026-11-17 migration) keep `rpc_id` and `stop_reason` and project as logs only. `x-dogwalk-truncated` on the traces response means the row or cross-call lookup bounds were hit. The Agent Gateway's trace-context log lines live in the Sandbox, and the trace stops there: OpenCode does not continue it.
- **Beats:** sparse, the Agent's own remarks quoted in its tense, no raw tool names or shell commands (`running a command (git ...)` is a defect), no recitation of every step. Check `session.beat.coalesced` (bursts within 1.5 s make one beat) and that narrated beats waited for a pause.
- **Plain speech:** the Voice Agent speaks in the domain's own terms (sessions, aliases, turns, the sandbox, Workspaces), and anything the caller needs to know is said in words; no sound carries it alone.
- **Agent boundary:** no phone numbers in Agent prompts or steering (`boundary`).
- **Keepalive and endings:** close reasons; an end near 900 s or `voice end not observed` (Reminders); transcripts saved per voice session.
- **Call clock:** check `voice.call_notice` against transcript and cumulative cost at 15, 30, 45 and 55 minutes across all legs. Expect a warning at 55, a spoken TwiML ending around one hour (outside the Live transcript), and no recovery loop. Recording, menus or playback can delay notices. Distinguish commentary sent from actual speech.
- **Sandbox reaping:** a call whose `since_last_call.sandbox_reaped` is true should open with the cleared-sandbox clause instead of the old welcome, exactly once per reap, and the Orchestrator should not offer the Memory's old sessions or files as still there. Reaping itself happens outside calls: `sandbox.reap.candidate`, `sandbox.reap.started`, `sandbox.reaped`, `sandbox.reap.failed`, and `sandbox.reap.stuck` live only in `audit_log`, and unconfirmed deletions in `sandbox_deletions` (README, Sandbox Reaping).
- **User reaping:** a reaped User's calls keep their timing but not their words: once `users.forgotten_at` is set, `content_text`, beat `text`, aliases, directories, and error messages are gone from those calls' `call_activity` and `audit_log` details, and their Memory and transcripts are gone from the VoiceSession. Missing text on such a call is expected, not a capture bug. `user.reap.candidate`, `user.reap.started`, `user.forgotten`, and `user.forget.failed` live only in `audit_log` (README, User Reaping).
- **Access:** check signed caller admission or denial and the caller’s own Vouch changes. Do not disclose numbers.
- **Memory:** whether `compact_context` ran, what the Memory kept, what is missing; `orchestrator.compaction` with `at_hangup` (archive reason `hangup compaction`) is Dogwalk compacting a call that ended above 30k tokens, so the next call's first user message should follow an empty context, and its Opening and answers should still know the loose ends (if not, the Memory writer dropped them); `context_tokens` against the 150k backstop; `orchestrator.context.trimmed` means the backstop cut without the Orchestrator's say.
- **Pairing:** `pairing.started` to `claimed` to `accepted` or `refused` (or `unclaimed`); `browser_connected` events. Since #59 the caller's spoken yes is the confirmation: check that a `pairing_claimed` event led the Orchestrator to name the browser and place and ask, and that `accept_browser` followed an actual yes in the transcript (a model accepting unasked is the risk this check watches, not a boundary).
- **Whiteboard and images:** `draw_on_whiteboard` program components and `Image(path, ...)` paths (Workspace-relative), `whiteboard_error` and whether the Orchestrator redrew honestly, `whiteboard.answered`; for an `Upload(folder)`, whether the Orchestrator said what arrived after the `last` file, reported each `whiteboard.upload_failed`, and told an Agent only when the caller wanted it. For a `QrCode(text, label)`: the text is a public URL or plain text the Orchestrator already had (never a pairing code, an Invitation code, or anything it was told is secret), the label says what the code opens, and the Orchestrator said aloud what it opens rather than reading out the text.
- **Vouches:** verify a direct request, spoken number and consequences in the transcript, then a distinct spoken confirmation before each change. Report pending cleanup explicitly. Keep numbers masked.
- **Agent errors and websearch:** `agent.turn.failed` (its `message`, and `agent_termination` when the service died), `agent.disconnected`; distinguish a failed fetch (403) from broken search; check whether beats went stale after a failure.
- **Cost and consent:** for paid generation, the caller agreed before the spend, and the actual spend was reported.
- **Call-only estimate:** recover each `current_call_cost` output. Sum unrounded `orchestrator.prewarm` and completed `orchestrator.model` USD through the step requesting the tool. Check `spend.ts` and `orchestrator_models.json` against usage and the configured price model. Include any already billed background work. A null cost is unknown. Check Live seconds from attach (recorded deltas are a floor), PSTN from call start and SIP per connection, rounding telephone legs up separately. Compare interval rates using differences in elapsed seconds and totals. Isolate prewarm, first inference and later expensive steps before attributing a trend.
- **Ledger reconciliation:** stats include Agents and exclude Twilio. Model counts omit prewarm, the next greeting and Memory writing. For a residual, group the call's D1 `spend` by `component` and `json_extract(detail,'$.purpose')`. Separate after-call charges from spoken snapshots. Check for extra steps after `end_call` and stale speech after caller input.
- **Media:** `inspect_media` retains a receipt. One attachment is in focus; replacing it can lose the evidence for comparison. Track paths, superseded attempts, successful switches and observations recorded before switching. Repeated A/B switches with no findings warrant investigation. Check Agent-generated fixtures land inside the Workspace. For blind tests, compare the first description with the later scoring record and flag any missing ground truth.
- **Motion:** video reads are transient (`readVideoCall`); the receipt alone cannot verify sampling rate or decoded frames. Distinguish reported samples, distinct events, legible text and inferred movement. A trail can span several samples. Check raw and processed observations separately and verify any count against source timings.
- **Voice Agent Skills:** compare the request with the index in `cf_worker/src/voice_agent_skills.ts`, then check `load_voice_agent_skill`, any reference sections and whether the guidance was followed. Distinguish fixed harness instructions from a loaded body, optional Frontend guidance, and a call-specific `brief`.
- **Access Elements by grant:** `whiteboard.drawn` `grants` should match the Access Elements in the program; an element drawn with no grant and no refusal is a parser gap (playtest CAcca1c9d6: `Upload(null, label)` before the fix).
- **Credentials connected:** a session running a tool's login (`gh auth login`, any device code) leaves a durable credential in the Sandbox (ACCESS_THREAT_MODEL.md, Caller-connected credentials). Check that the Orchestrator followed the `device-authorization` skill: it said what the credential reaches, asked for the smallest scope before starting, relayed only the verification page and code, drew any QrCode of the page and never of the code, and noted account and scopes (not the code) for Memory.
- **Self-knowledge:** `platform-self-knowledge` loads a short body plus a heading list; answers should come from one or two `read_voice_agent_skill_reference` sections, or from a session reading the public repository (said as "the code suggests"), never from guesses about the live deployment.
- **Spend:** the stats `cost:` line is the Worker's estimate by component (voice, orchestrator, agents); an orchestrator share far above voice usually means cache misses or a long context. `--spend` totals by day against the budget; the OpenAI Platform (Usage, grouped by API key) is the authority (`cf_worker/README.md`, OpenAI Keys and Budget). A call refused at the accept with code `credit_balance_exhausted`, `insufficient_quota`, or `billing_hard_limit_reached` is the credit balance or the project budget, and another 429 is a rate limit; neither is the Sandbox.
- **Orchestrator wakes:** a Handoff, Continuation or waking harness event starts a run. Other events wait in the queue. For high steps per minute, separate new wakes from continued tool use, video reads, retries and runs continuing after a final `say`.
- **Cache:** `mid-call misses` flags steps after the first with over 15k uncached input tokens. Partial hits qualify. Check cached, ordinary and written tokens, write lifetimes and `usd`. Compare with prewarm and adjacent steps. Correlate `continued`, `reconnect`, transport/fallback, attachment changes, tool changes, Compaction and cuts. PDF uses HTTPS by design. Cite `prompt_cache.reason` when present; correlation alone cannot diagnose a miss.

## Lessons learned

- Check deploy times against call times before blaming a deploy (`--deploys`; the overlap is a Reminder). `deploy.py` refuses to stop the Sandbox mid-call, so a call can run old code after a deploy.
- A paired browser tab can be stale after a deploy: an "unknown component" whiteboard error is the usual sign.
- A subagent's hypothesis is a hypothesis: verify it against data or docs (one claimed GPT-Live delegations block speech; they do not).
- Merged caller transcript entries suggest the Frontend never responded.
- A call can span several voice sessions when a dropped leg reattaches.
- Prompt cache (#58, 2026-11-13): the original `all_turns` observations were on gpt-6.1-sol. Astra uses its model default. Check `orchestrator.model` → `detail.prompt_cache` when present before attributing changes to replayed reasoning. `prompt_cache_options.comparison_response_id` is the outgoing request option. Direct probes require spending approval.
- The Durable Object is evicted after 15 min with only outbound WebSockets; alarms fixed it, and a regression shows as endings near 900 s.

## Report format

Write `report.md` in the private temporary directory and link it:

1. **Summary:** three sentences.
2. **What worked.**
3. **What fell short:** per item: symptom, evidence (short quote or event with time), likely cause with file and function, fix.
4. **Feature acceptance:** status of each feature the call exercised.
5. **Open questions.**

Keep quotes short; mask numbers and codes.

## Privacy

Transcripts are Adam's conversations. Keep pulls and reports outside the repo in a private system temporary directory. Never commit them. Never print the admin password or Cloudflare tokens.
