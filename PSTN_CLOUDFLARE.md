# Dogwalk PSTN Architecture

## Status

This document records the deployed architecture. `DOMAIN.md` defines the
normative domain language; `cf_worker/README.md` is the operational runbook.

Dogwalk is a PSTN interface to a multi-session ACP Client. A deliberately
engineering-weak Voice Agent lets a User supervise concurrent ACP Agents without
looking at a screen. The name is a codename and implies no fiction: the Voice
Agent speaks in the same session-management terms as the protocol, tools, and
storage, and a call is complete in words, with no sound alone carrying
information.

## Topology

```text
Phone
  -> Twilio PSTN and deterministic access TwiML
  -> OpenAI GPT-Live over secure SIP (Voice Frontend: speech, no tools)
       -> sideband WebSocket to User-keyed VoiceSession Durable Object
            -> Orchestrator (Responses API tool loop, gpt-6.2-sol by default, low reasoning effort)
            -> Code Mode: private Worker, Notebook and personal files, history, web and Watches
            -> on demand: HTTP (/api/*) and an event WebSocket (/events) through Daytona preview proxy
            -> sandbox_agent_gateway.py
            -> opencode serve --service (the Sandbox's shared OpenCode service)
                 -> many OpenCode sessions
```

One Durable Object coordinates one retained Agent Connection and many Managed
Sessions for a Sandbox. A Voice Call temporarily attaches a GPT-Live control
sideband to that object; Twilio and OpenAI carry the media directly over SIP and
SRTP. Ending a call does not cancel Prompt Turns or close ACP Sessions.

## Responsibilities

### Cloudflare Worker

- Validates signed Twilio webhooks.
- Validates signed OpenAI incoming-session webhooks and short-lived SIP call
  correlation capabilities.
- Resolves signed caller ID through rooted Vouches in D1. Unknown numbers get spoken instructions and hang up before provisioning.
- Dials the caller to the Voice Agent without provisioning or waking Daytona.
  Each SIP leg gets the remaining part of the original call's hour via
  `<Dial timeLimit>`. At expiry the caller hears how to continue by calling back.
  Resolves and wakes the Sandbox for Workspace operations and unfinished work.
- Accepts GPT-Live sessions with a bounded state snapshot and routes their
  sidebands to the Durable Object keyed by User identity.
- Provides deterministic TwiML recovery when realtime voice is unavailable.
- Serves the read-only Diagnostics surface, the public landing page, and the
  Paired Browser page (`/pair`); consumes
  claimed Pairing Codes and routes browser sockets by credential identity.


### VoiceSession Durable Object

- Owns the GPT-Live sideband and ACP WebSockets, including reflected copies of both voices for the Auditor. The
  Agent Connection is established in the background with retries; a call talks
  while it is pending and survives losing it.
- The Auditor defaults to direct Gemini Developer API requests with local
  notes and a six-second audio overlap. Astra remains selectable via a separate
  OpenAI Responses WebSocket. Caller-only mode starts fresh listening history.
  See the [voice Worker runbook](cf_worker/README.md) before rollout.
- Speaks a deterministic Opening and runs the keypad conventions and the in-call
  System Menu (restart and recovery only) without a model.
- Allocates a fresh spoken number-word-word Pairing Code on request, wakes the Orchestrator when a browser claims it so the caller can accept it by voice, and
  serves Paired Browsers (whiteboard-only, several named Displays) over hibernatable WebSockets.
- Runs the Orchestrator: answers each GPT-Live client delegation from
  the call transcript, with neutral Managed Session and Prompt Turn tools, and
  persists its context across calls. It prewarms shared instructions and tools
  during admission, then uses a Responses WebSocket with local replay and
  `store: false`. The alarm sends cumulative call cost and elapsed time to
  the Voice Frontend at 15, 30, 45 and 55 minutes, with a five-minute warning
  at the last notice. Live media attachments are separate from persisted context.
- Sends requested images and PDFs to the Orchestrator for direct discussion.
  Selecting GPT-6.3 Astra also enables direct audio and Workspace video inspection
  with client-side video reads using FFmpeg in that Sandbox. The User needs only the telephone.
- Multiplexes multiple ACP Sessions over one Agent Connection.
- Persists Alias and Managed Session projections across Voice Calls.
- Preserves Permission Request choices exactly as supplied by the ACP Agent.
- Treats harness events as non-user context and addresses resulting speech only
  to the caller.

### Daytona Sandbox

- Provides the filesystem, process, network, and credential isolation required
  by coding Agents.
- Runs the Agent Gateway and OpenCode 2 from an immutable versioned image.
- Receives Agent inference credentials only as Daytona secret placeholders.
- Is a persistent Daytona v2 virtual machine: it pauses after idle time, keeping memory, and
  is never automatically deleted by Daytona.
- Retains files and Agent-held session history across calls and restarts.
- The VoiceSession alarm refreshes idle and run deadlines independently for a
  live call or verified runnable Agent work, even after hangup. It reconnects
  to a running assignment after eviction. Only a call starts a sleeping VM.
  D1 protects running and temporarily unverified turns from maintenance and inactivity reaping.

The Agent Gateway is deliberately narrow glue: it keeps the Sandbox's shared
OpenCode service running (starting `opencode serve --service` when none answers,
restarting it after an abnormal exit), proxies `/api/*` to it with the service's
credentials, and relays its `/api/event` stream to each `/events` WebSocket. Client
disconnects never stop the service, so Agent work outlives the connection, and a
TUI in a Terminal opened from a Whiteboard attaches to the same service. It does not implement
session semantics (`SANDBOX_AGENT_GATEWAY.md`).

## Persistence

D1 stores Users, the Root Number, Vouches, Sandbox Assignments, audit and call
activity, call handoffs, and unclaimed Pairing Code hashes. A provider
ID is a cached hosting reference rather than durable identity. Confirmed provider
deletion clears the stale assignment and permits replacement while retaining the
User.

The Durable Object stores the live session projection. OpenCode retains ACP
Session history inside the durable Sandbox filesystem. These stores have
different lifecycles and must not be collapsed into one notion of a session.

## Access And Secrets

The deployment is operator-managed but the repository is public. Public
hostnames, resource IDs, local Keychain service names, and commands that retrieve
local credentials are documentation, not secrets. Secret values, private keys,
capability tokens, signed links, and sensitive production payloads never belong
in Git.

Caller identity is the normalized active phone number. The Diagnostics
surface at `https://dogwalk.tools/admin` defaults to server-side redaction and
currently uses interim HTTP Basic authentication. Cloudflare Access JWT support
exists but is disabled until a path-scoped Access application is configured.

## Known Rough Edges

- The GPT-Live direct-SIP migration was deployed on 2026-09-15, but an
  end-to-end production call never worked; the cause was not diagnosed. On
  2026-11-07 the voice layer moved to client delegation with a Session
  Orchestrator and the Sandbox to OpenCode 2. A real call has not yet been
  verified on the new design.
- The talk-first front door, Opening, keypad conventions, and System Menu
  (2026-11-07) are verified only against local mocks; whether GPT-Live keeps
  delivering DTMF while input is muted, and whether a silent fixture reliably
  cuts off speech, need a real call.
- A completely silent Prompt Turn can outlive Cloudflare's outbound WebSocket
  retention guarantee. A sandbox-initiated connection is the hardening path.
- Browser pairing uses a spoken code typed into `/pair`, with ninety-second
  expiry feedback and spoken confirmation (the Orchestrator asks whether the
  claiming browser is the caller's, then accepts or refuses it). It needs no acoustic decoder or browser microphone. End-to-end
  spoken-code usability over a real call still needs verification.
- Session deletion, Session Config Options, and ACP Elicitation are not yet exposed
  through the Voice Agent; discovery, load, and close are.
- The Diagnostics surface is read-only infrastructure, not a required user interface.

These are bounded gaps in the accepted architecture, not competing product
directions.
