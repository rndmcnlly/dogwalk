# Dogwalk

Dogwalk is an eyes-free personal assistant and coding-session manager. The Voice Agent uses typed Code Mode for shared inquiry, Notes, files, Watches and recall. It delegates independent engineering work to Agents in an on-demand Sandbox. Keep ordinary calls independent of Daytona. The diagnostic UI is never a required user interface.

## Accessibility Ethos

Dogwalk's central promise is access to a highly capable team of agents, and through them much more of the web and computing, through an ordinary voice telephone call. The benchmark is what someone could do from a payphone, a borrowed handset, or a satellite phone: sophisticated infrastructure behind an extremely modest interface. This is not merely a convenient alternative to a screen. It expands who can act, from where, and with what equipment.

- Put complexity in the infrastructure, not on the caller. Preserve a useful path requiring only a low-bandwidth voice connection, without a smartphone, installed app, browser, display, or companion device.
- Treat eyes-free operation as an end-to-end requirement, including authentication, permissions, interruptions, error recovery, and returning to ongoing work. Do not quietly introduce a visual prerequisite at the difficult parts.
- Prefer natural conversation over memorized commands, passwords spoken aloud, or mentally demanding challenge–response rituals. Authentication still needs an explicit threat model and honest limits; accessibility is not a reason to silently bypass security.
- Design for imperfect connections, background noise, latency, and interrupted calls. An unfamiliar number requires a Vouch and has its own Workspace. Never transfer another number’s authority or data.
- Rich clients, including Android clients and experiments with alternative voice models or providers, are welcome as parallel paths. They must not redefine the minimum required equipment or displace the ordinary-telephone accessibility goal. The goal is not loyalty to PSTN or a particular provider: it is preserving access without requiring sophisticated equipment at the caller's end.

When weighing a feature or architecture change, ask: does this make more capability available through an ordinary call, or does it move a new burden onto the caller?

## Provider independence

OpenAI is a temporary convenience for rapid development. Replace it as soon
as a realistic alternative preserves the ordinary-telephone experience. This
applies to both the Voice Frontend and the Orchestrator, and to
inference used by Agents. Preserve the ability to replace them independently.
Speak in domain roles. Keep provider protocols, model IDs, prices and feature
checks at adapter and configuration boundaries. Model selection should be a
configuration change. Validate against a supported list, never one preferred
model. Probe actual capabilities before enabling them, and keep unsupported
tools out of model prompts. Avoid new dependencies on provider-retained state
or provider-hosted files. Keep local history sufficient to reconstruct a call.

## Deployment and Development

Code Mode: see `cf_worker/README.md`. Keep tool declarations stable within each model profile for prompt caching. Check all host requests at runtime; TypeScript only assists program generation. Run `npm run test:assistant` in `cf_worker/` before the integration suites (includes `sandbox_control_test.mjs`). Run `uv run --script test_sandbox_inference.py` at the repository root to check the standalone SDK example offline. Build and deploy the private Worker before the voice service.

Twilio PSTN calls pass Cloudflare access checks and reach OpenAI GPT-Live over secure SIP. A client-delegation sideband connects the Voice Frontend to the User-keyed Durable Object running the Orchestrator. For Agent work it connects on demand over HTTP and an event WebSocket to the Daytona-hosted Agent Gateway, which supervises the Sandbox's shared OpenCode service (`opencode serve --service`) and proxies its native API. Agent work lives in that service, so it outlives the connection, a deploy, and Durable Object eviction. `orchestrator_spike.py` is a text-only harness for judging Orchestrator behavior against a local `opencode serve`.

Run `uv run --script cf_worker/smoke_test.py`, `uv run --script cf_worker/voice_session_test.py`, `uv run --script cf_worker/qr_code_test.py`, and `uv run --script sandbox_agent_gateway.py test`; run `npm run typecheck` from `cf_worker/`. `cf_worker/README.md` is the operational runbook and `PSTN_CLOUDFLARE.md` records the deployed architecture, and `ACCESS_THREAT_MODEL.md` records the access threat model and accepted risks (reopen it before connecting a new credential to Sandboxes or changing admission). To review a call or playtest, run `uv run --script playtest.py` and follow the `call-analysis` skill (`.agents/skills/call-analysis/SKILL.md`), which holds the review checklist and the rule for when a check moves into the CLI. Before tuning a timer or window that depends on how GPT-Live behaves, measure it with the `provider-probe` skill (`.agents/skills/provider-probe/SKILL.md`) and `delegation_probe.py`.

Changes land through pull requests so review bots can comment while other work continues. Greptile reviews each PR once, when it opens (`greptile.json`); each review costs real money, so never request a Greptile re-review or mention it after the PR is open. CodeRabbit reviews follow-up commits. Address findings on the branch, reply on each thread, and merge when the remaining findings are fixed or answered. Run a branch's suites with nothing else running before merging, and give parallel worktrees separate `DOGWALK_TEST_PORT_BASE` values.

This is a public repository for one operator-managed deployment. It is acceptable to document public hostnames, provider resource IDs, local Keychain service names, and commands that retrieve secrets on Adam's laptop. Never commit secret values, local `.env` or `.dev.vars` files, private keys, capability tokens, signed preview URLs, or production request payloads containing them.

Adam operates the service and owns the immutable Root Number. Prefer destructive back-patches of D1 and Durable Object storage (a migration file, a one-time fix, or letting state be recreated) over backwards-compatibility code paths; when a schema or stored shape changes, migrate the data and delete the compatibility branch.

A Managed Session wraps one retained Agent Session. Its mutable Alias is pronounceable, while the Agent Session ID remains an opaque implementation identifier.

## Domain Language

`DOMAIN.md` is the canonical Ubiquitous Language and is normative for new design and refactoring. Read it before changing session lifecycle, Agent integration, Voice Agent tools, state names, or domain terminology. It takes precedence over historical language preserved in Git and accidental structure in the current implementation.

Core distinctions:

- Dogwalk is an eyes-free Agent Client. An Agent is a coding harness (OpenCode), distinct from the Voice Agent.
- A Managed Session wraps one Agent Session and owns its pronounceable Alias.
- A Prompt Turn completes, is cancelled, or fails; its Managed Session can remain available for later turns. Steering (a Steer or a Redirect) joins a running Prompt Turn rather than starting another.
- Cancelling a Prompt Turn, closing an active session, and deleting persisted session history are distinct operations.
- Permission Requests authorize actions. Elicitations ask for information. Do not collapse them into one protocol response type.
- OpenCode is a deliberate, pinned dependency (issue #28): its API terms (executions, inbox, delivery) stop at the Agent Integration boundary. OpenAI GPT-Live and Daytona are adapters or deployment choices, not domain concepts.
- Co-present clients (an OpenCode TUI, OpenChamber) may act on the same Agent Sessions; none may become required.
- Dogwalk is a product codename and implies no fiction. The Voice Agent speaks plainly and directly in the domain's own terms, and a call is complete in words: no sound alone carries information. Themes and earcons were retired on 2026-11-14 (Git keeps them).
- Voice Agent tool names, payloads, logs, schemas, tests, prompts sent to Agents, and sandbox internals use neutral session-management terms.

When introducing or changing a domain concept, use the canonical term from `DOMAIN.md` in core code and tests, update `DOMAIN.md` in the same change, and record unresolved ambiguity under Open Questions rather than silently choosing a new meaning.
