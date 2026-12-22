# Dogwalk Cloudflare Worker

This Worker is the production Dogwalk service at `https://dogwalk.tools`. It
provides Twilio PSTN voice, caller admission, Daytona sandbox lifecycle,
Managed Session multiplexing, recovery, and a read-only Diagnostics surface.

This is a public repository for Adam's operator-managed deployment. Public
hostnames, provider resource IDs, Keychain service names, and local secret-lookup
commands may be documented. Secret values, `.env`, `.dev.vars`, private keys,
capability tokens, signed preview URLs, and sensitive production payloads must
never be committed.

## Setup

Wrangler stores deployed Worker secrets remotely. Adam's laptop also keeps the
operator environment in the ignored repository-root `.env`; Daytona's token is
available through the ignored `~/.tokens/daytona-api` file. These locations are
safe to document, but their contents are not.

```bash
npm install
npm run db:init:remote
npx wrangler secret put TWILIO_AUTH_TOKEN
npx wrangler secret put DAYTONA_API_KEY
npx wrangler secret put DOGWALK_IDENTITY_SECRET
npx wrangler secret put OPENAI_API_KEY          # dogwalk-voice-frontend
npx wrangler secret put ORCHESTRATOR_API_KEY    # dogwalk-orchestrator
npx wrangler secret put AUDITOR_GEMINI_API_KEY # dedicated paid Gemini Developer API project
npx wrangler secret put OPENAI_WEBHOOK_SECRET
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put TAVILY_API_KEY         # public search and extraction
npm run deploy
```

### OpenAI Keys and Budget

Operator OpenAI keys live in the Dogwalk project (`OPENAI_PROJECT_ID`), one key per
architectural component, named for it, so the Platform's Usage page (group by API key) and API
Keys page (monthly spend per key) say what costs what (issue #57):

| Key | Holder | Carries |
|---|---|---|
| `dogwalk-voice-frontend` | Worker secret `OPENAI_API_KEY` | GPT-Live accept, sideband, hangup |
| `dogwalk-orchestrator` | Worker secret `ORCHESTRATOR_API_KEY` | Orchestrator, Memory writer, next-call greeting, optional Astra Auditor |
| `dogwalk-sandbox-agents` | Daytona project secret `DOGWALK_OPENAI_API_KEY` | Root Sandbox only |
| `dogwalk-dev-laptop` | `OPENAI_API_KEY` in the repository-root `.env` | `delegation_probe.py`, `orchestrator_spike.py` |

Both Worker secrets are required: the Orchestrator never falls back to the Voice Frontend's key.
To rotate the Sandbox key, write the secret again with its allowed host (Daytona SDK
`daytona.v2.secrets.set("DOGWALK_OPENAI_API_KEY", value, allowed_domains=["api.openai.com"])`).
Daytona secrets belong to the whole project, which other work shares, and a write to an
existing name replaces it without asking: that is why this one is not `OPENAI_API_KEY`.
Laptop copies of the new keys live in `~/.tokens/dogwalk-openai/` (mode 0600, not in the
repository).

`DOGWALK_MONTHLY_BUDGET_USD` is an $80 warning threshold. Confirm actual enforcement separately.
For guests use one restricted project key for Responses generation with `gpt-6.1-terra`
and `gpt-6-luna`. Set it directly in Daytona Secrets or supply it from a hidden local
prompt to the SDK. Restrict the host to `api.openai.com`. No guest key belongs in
Worker secrets or the image. Guests share the operator's project and spending
authority. The deployment check can verify the secret name and allowlist only.
Separately, the organization is prepaid: at a zero credit balance every project stops
(`credit_balance_exhausted`), whatever the budgets say.

The Worker keeps its own estimate in the D1 `spend` table (`src/spend.ts`): each Orchestrator,
Memory-writer, and greeting request priced from its Responses usage (cached and cache-write
tokens included), GPT-Live seconds as `session.usage.updated` reports them, and each increase
in an Agent Session's OpenCode cost, attributed to the call attached at the time (or none,
for Agent work after hangup). Update `src/orchestrator_models.json` and the voice rates in
`src/spend.ts` when prices change. Laptop probes count only against the project limit, so the
Platform stays the authority. `playtest.py` shows a call's cost by component in its stats and
`--spend` totals by day; the Diagnostics header shows today and the month; the Opening says
how much of the budget is used once the month passes 75%; and a refused accept names the budget
or the credit balance. Apply `migrations/2026-11-18-spend.sql` remotely before deploying; it
carries in the $58.45 the Platform showed for November before the ledger existed.

Ask “What has this call cost so far?” or “How much of that was orchestration?”
`current_call_cost` scopes the query to the attached Call SID. It sums recorded
Orchestrator charges across models including prewarm, separates `purpose: auditor`
as `auditor_usd` with recorded `auditor_models` (excluded from `orchestrator_usd`,
included once in the total), estimates GPT-Live from attached time with a
floor of reported usage per leg, and adds a Twilio estimate. Assumptions:
[US local inbound](https://www.twilio.com/en-us/voice/pricing/us) $0.0085 per
minute plus $0.004 per SIP minute, [rounded up per leg](https://help.twilio.com/articles/223132307).
This is `total_usd`. Ask “How much have the Agents spent?” for `agent_inference_usd`,
the sum of `sandbox_agents` deltas attributed to this call. Updates can lag.
`combined_usd` adds the two. Scheduled notices mention Agent inference separately
when positive. All estimates exclude taxes, number rental, web services and
Sandbox hosting. The snapshot precedes the spoken answer.
Run `node --experimental-strip-types spend_test.ts` for the SQL and billing tests.

The VoiceSession alarm schedules the same estimate at 15, 30, 45 and 55
minutes from `voice_calls.started_at`. It sends a short spoken update through
the Frontend, queues `call_notice` without waking the Orchestrator and records
`voice.call_notice` for diagnostics. The Durable Object stores the latest notice
minute with its Call SID for recovery. It prefers a pause for up to 30 seconds
and defers during recording, playback, explicit waits and menus. A requested
wait can defer the first 55-minute warning by one keepalive; retries still
respect the wait. Only the latest due notice is sent.
`voice.call_notice.accepted` correlates the provider acknowledgment by event ID.
`voice.call_notice.observed` is a heuristic: elapsed minutes, call and cost
language in one output turn, plus callback wording for the final warning.
Output deltas lack a command ID. Paraphrases can be missed and unrelated
speech can match. A later keepalive can retry once at a pause if unobserved;
the stored attempt count and observation survive recovery. Neither event
proves handset playout.
The last notice includes the remaining time and how to continue. On each dial,
Twilio's `timeLimit` is the time left in the original hour. SIP setup and the
closing TwiML message can add a few seconds. At expiry, recovery ends with a
spoken explanation; a new telephone call gets its own hour.

`DOGWALK_IDENTITY_SECRET` signs SIP context. Rotation invalidates in-flight
context. Provider labels use the random User identity stored in D1.

Set `OPENAI_PROJECT_ID` in `wrangler.toml`. In the matching OpenAI project,
subscribe `https://dogwalk.tools/openai/live` to `live.transport.incoming` and
store its `whsec_...` signing secret as `OPENAI_WEBHOOK_SECRET`.

`DAYTONA_IMAGE` names the Daytona image Sandboxes boot from, in `DAYTONA_REGION` (the one
region that holds it). `build_sandbox_image.py` builds it: OpenCode `2.2.7`, the Agent
Gateway as entrypoint, tmux, a desktop (xfce4, noVNC, Chromium) and ttyd for Human Takeover,
passwordless sandbox-local `sudo`, and network diagnostic utilities. The OpenCode config
selects `openai/gpt-6.1-terra` for coding and `openai/gpt-6-luna` for titles.
`dogwalk-agent-20261221-v2` also includes the standalone inference consent,
spending and TLS instructions in the global `AGENTS.md`. Patching assigned
Sandboxes leaves the immutable image used for fresh assignments unchanged.
When `IMAGE_FILES` change, verify a new image in a disposable Sandbox
without secrets: compare each installed file byte for byte with its source,
check the OpenCode version and run the Gateway tests. Delete the test Sandbox.
Both Root and guest inference keys need Responses access to those two models in the same project.
Every Sandbox is a virtual machine, so Chromium keeps its own
sandbox.

From the repository root, build a new immutable version rather than replacing
this image in place, then verify it before changing `wrangler.toml` and deploying:

```bash
set -a; source ~/.tokens/daytona-api; set +a
uv run --script build_sandbox_image.py --name dogwalk-agent-YYYYMMDD-vN
```

`src/daytona.ts` is the only code that knows the provider's HTTP shapes, and its header
lists what was measured where the published docs differ. Two choices there matter most.
Sandboxes are created `persistent`, which Daytona's Linux API accepts and its docs do not
describe: treat it as provider behavior that could change. And the lifecycle policy is
always explicit, because a persistent Sandbox otherwise pauses after 300 seconds.

`DAYTONA_AGENT_SECRET` names the project secret attached at creation, allowlisted to
`api.openai.com`. Daytona names the variable after the secret; the gateway (for the Agent)
and `/etc/profile.d/dogwalk.sh` (for shells) alias it to `OPENAI_API_KEY`. The Worker sends
only the name. Daytona's egress proxy substitutes the value into HTTPS headers, so the
Sandbox holds a `dtns_` placeholder; see `../SANDBOX_AGENT_GATEWAY.md`.

For a standalone request from a script, see the verified TLS client example in
[`sandbox_opencode_agents.md`](../sandbox_opencode_agents.md), installed as the
Agent's global instructions. The guest mount uses the guest key under the same
alias. Prefer a readable runtime `SSL_CERT_FILE`, which can include a proxy
trust root. If absent or unreadable use Debian's `ca-certificates` bundle.
Fail closed on malformed roots or a failed handshake. Daytona's egress proxy
can see the content even when TLS verifies. The offline SDK test checks CA
selection and request construction with a mock transport. It cannot establish
the live trust chain, which intermediary issued a particular certificate,
credential substitution, model access or actual charges. Check presence of the
alias, bundle readability, then the certificate error or HTTP status from the
approved request. A trust failure alone does not identify an intermediary.
No credential or network probe is required to construct the client with a
synthetic placeholder. Agent Session accounting cannot price these requests.

`inspect_sandbox` reads hosting without activation. `control_sandbox` uses the
ordinary on-demand path for start/resume. Pause and stop check the projection,
outstanding access credentials and the live Agent's active sessions, including
other clients. A failed activity check blocks sleep. Shell jobs and established
SSH connections can outlive credentials, and another client can start work
after the check. Finish that work before confirming. A successful request can
still be in progress: inspect again. Neither sleep operation changes the idle
policy or prevents later Workspace use from waking the Sandbox.

Root Sandbox creation also mounts the two Daytona project secrets named in
`src/root_web_secrets.json`. Set each with exactly its listed allowed domain.
Deploy checks those domains. Agents use REST directly through Daytona. Use a
dedicated Tavily key and a scoped Apify token (restricted execution, default
run storages enabled, full-permission Actors disabled, Run only on approved
Actors). Rotate expiring credentials under the same names. Existing Sandboxes
need a separate mount update preserving inference and a fresh process environment.
Guest provisioning only mounts the guest inference secret.
Use separate Tavily keys for the Worker and Root Sandbox; account quotas may
still be shared. For a maintenance-eligible Root Sandbox `s` in the pinned
Daytona v2 SDK, verify its assignment and take a fresh `m = s.get_secrets()`.
Only for an inference-only Root mount, with no live call or active work:

```python
assert tuple(m.secrets) == ("DOGWALK_OPENAI_API_KEY",)
s.replace_secrets(secrets=[*m.secrets, "DOGWALK_TAVILY_API_KEY", "DOGWALK_APIFY_TOKEN"], if_match=m.etag)
```

Stop and start to refresh existing processes, then verify `s.get_secrets().status`
is `applied`. A pause preserves the old environment.

If a sandbox is deleted directly in Daytona, D1 temporarily retains a stale
provider ID. Daytona keeps answering for a deleted Sandbox, with status `deleted`,
which the adapter reads as 404. On the next Sandbox activation that atomically clears the
reference and starts idempotent replacement provisioning. The User is
retained; the deleted sandbox's files and Agent-held session history are not.

Sandboxes pause after 15 idle minutes, keeping memory as well as disk. Daytona also
sets a 24-hour run deadline. `wake_on_request` is off. A Workspace request resumes that same
Sandbox, usually within a few seconds, with the Agent's processes, files, and session
history, until Dogwalk reaps it (below). Replacement otherwise occurs only after explicit
provider-side deletion or the caller's confirmed recovery replacement.

### Unattended Prompt Turns

Daytona [does not count background processes as activity](https://www.daytona.io/docs/en/sandboxes/).
The [v2 SDK](https://github.com/daytona/clients/blob/main/sdk-python/src/daytona/v2/sandbox.py)
documents two independent clocks. The existing 30-second VoiceSession alarm sends
`POST /sandboxes/{id}/reset-idle-timer` every five minutes and re-anchors the
wall-clock deadline with `PATCH /sandboxes/{id}/lifecycle-policy` (`timeout_seconds: 86400`)
every twelve hours. The first alarm after reconstruction can renew both early.
Never rely on WebSocket heartbeats for either clock.

During a call, Workspace use or an explicit start keeps the Sandbox awake until
hangup or an explicit pause or stop. Otherwise check active membership,
the exact assignment, running provider state and OpenCode `/api/session/active`.
After a disconnect or object restart, reconnect and reconcile from the Agent before
renewing. Never automatically submit another prompt, answer a Permission Request,
or start a paused machine. One runnable Managed Session suffices. If all remaining
turns await permission, omit explicit idle resets and check again within five
minutes in case another client's answer was missed. Preview checks may themselves
keep the VM awake. A call resumes a paused VM and rereads pending requests.
Unmanaged background scripts have no guarantee. After ten minutes without
verification, slow down retries, eventually to twenty-minute intervals. Provider
failures, alarm delays, exhausted credit and quota limits can still interrupt work.

D1 `sandbox_assignments.work_until` marks the twenty-minute freshness window
from admission or the last renewal. Expired means unverified. Only zero permits
maintenance or inactivity reaping, even after a prolonged outage. The daily reap
checks again in the atomic detach. Completion clears the marker when the last
turn ends. A paused or unreachable Sandbox may need a call to reconcile it.
The operator still needs a maintenance freeze for a race-free cutover.
Run `node --test cf_worker/unattended_test.mjs` and
`node --experimental-strip-types cf_worker/daytona_test.ts` for accelerated
clock and provider request checks. These tests use simulated providers.

### Sandbox Reaping

A daily cron pass (`17 10 * * *`, `REAP_CRON` in `src/index.ts`) looks
for Sandbox Assignments whose User has made no Voice Call for
`SANDBOX_REAP_AGE_DAYS` (default 30, minimum 1; the assignment's creation counts
when there are no calls) and none in progress. It handles at most ten per pass,
oldest first. `SANDBOX_REAP_MODE` is `delete`. Any other value (such as
`dry-run`, the mode reaping first shipped in) makes the pass only audit
`sandbox.reap.candidate`. The pass audits nothing when it finds nothing; to see
that it ran, look for the `17 10 * * *` trigger in Workers Logs.

In `delete` mode, reaping is one D1 batch that rechecks idleness (counting an
in-progress call from the User's Home that `/voice` has not yet linked): it
inserts the Sandbox into `sandbox_deletions` and clears the assignment
(`provider_id` NULL, state `reaped`), auditing `sandbox.reap.started`. The old
Sandbox is out of service from that moment: the User's next call provisions a
fresh one through the ordinary path, and discovery by label skips every
provider ID in `sandbox_deletions`. A call never deletes anything.

Only the scheduled pass sends Daytona DELETE. In the same pass, and every later
one, it works through due `sandbox_deletions` rows (20 per pass, oldest due
first). On success or 404 it sets `deleted_at` and audits `sandbox.reaped` once
(`already_gone`, `attempts`). On failure it audits `sandbox.reap.failed`, counts
`attempts`, and backs off (`next_attempt_at` 1, 2, 4, 8, then 16 days on). At
the third failure it also audits `sandbox.reap.stuck` for operator attention,
and keeps retrying. A stuck Sandbox never returns to service. Rows stay after
deletion: as tombstones, because Daytona's label search is eventually
consistent, and as the notice the User's next Opening consumes (`noticed_at`),
which says the sandbox was cleared exactly once, independent of when the
deletion finished. The VoiceSession drops the old projection when the fresh
Sandbox arrives, as on replacement; its Memory stays. Every assignment refresh
from Daytona (`updateAssignment`) writes only while the assignment still names
the Sandbox it read, so a slow diagnostics refresh cannot restore a reaped or
replaced Sandbox.

Apply `migrations/2026-11-12-sandbox-deletions.sql` remotely before deploying
reaping:

```sh
npx wrangler d1 execute dogwalk --remote --file migrations/2026-11-12-sandbox-deletions.sql
```

Deletions not yet confirmed:

```sh
npx wrangler d1 execute dogwalk --remote --command \
  "SELECT provider_id, user_id, attempts, datetime(next_attempt_at, 'unixepoch') AS next, last_error
     FROM sandbox_deletions WHERE deleted_at IS NULL"
```

Recent reaping, candidates included when in a dry run:

```sh
npx wrangler d1 execute dogwalk --remote --command \
  "SELECT datetime(ts, 'unixepoch') AS at, event, detail FROM audit_log
    WHERE event LIKE 'sandbox.reap%' ORDER BY id DESC LIMIT 50"
```

Each row's `detail` names `user_id`, `provider_id`, `last_call_at`, and
`idle_days`. Join `user_id` to `users.handle` to recognize whose Sandbox it is.
To pause deletion, set `SANDBOX_REAP_MODE = "dry-run"` under `[vars]` in
`wrangler.toml` and deploy (or change the variable in the Cloudflare dashboard,
which the next `wrangler deploy` overwrites with the file's value). A reap
already started stays started. A pause applies to passes that start after the
deploy: one already running keeps its `delete` mode until it finishes, and
Daytona completes deletions it has accepted. Later passes start no reaps and
send no deletions, and resume pending deletions once `delete` is back. In production a pass
runs only on that schedule, so the first candidates appear after the next 10:17
UTC following a deploy. Locally, `wrangler dev --test-scheduled` exposes
`/__scheduled?cron=17+10+*+*+*`, which the smoke test uses.


## Deploying Changes

From the repository root, `uv run --script deploy.py` deploys with the `cf`
`personal` profile and then refreshes the VoiceSession Durable Object. A Durable
Object keeps running its starting code while it holds the outbound Agent event
WebSocket, so a plain `wrangler deploy` leaves calls on the old version. The
script waits until no call is in progress, then pauses eligible Sandboxes so the object
reloads; stopping it mid-call would leave the caller without sessions while the
object, still on old code, reconnects. `--no-deploy` performs
only the refresh.

Both `deploy.py` and `npm run deploy` use `deploy_voice.mjs` to stamp the
voice bundle immediately before Wrangler runs. Keep the checkout still during
the build. The stamp describes Git HEAD and tracked plus nonignored untracked
changes across the repository. It does not attest dependencies, ignored assets,
runtime configuration, the private Worker or the Sandbox image. Plain Wrangler
builds have unknown source. Check locally with
`WRANGLER_SEND_METRICS=false npm run deploy:voice -- --dry-run`.

Loading `platform-self-knowledge` reads this voice instance's stamp and Worker
version metadata, plus the last connection of the preceding distinct call
among the User's twenty retained connection marks. Missing marks or older
unstamped records cannot establish a comparison. Upload time and Git history
do not establish rollout timing. No check contacts GitHub at call start.

Refresh and patch operations skip active work. A skipped Sandbox may continue
using the previous Worker until the turn ends and a later refresh runs.

The `npx wrangler d1 execute dogwalk --remote ...` commands in this runbook use
wrangler's own login, which may be a different Cloudflare account (on Adam's
laptop, BayLeaf): the database then answers `Authentication error [code: 10000]`
and nothing changes. Select the personal account first, as `deploy.py` does:

```sh
cf workers list --profile personal >/dev/null   # refreshes the profile's OAuth bearer
export CLOUDFLARE_ACCOUNT_ID=890753ccd6f0bbbfbe2c030cc44f6a87
export CLOUDFLARE_API_TOKEN=$(python3 -c 'import json,pathlib;print(json.loads((pathlib.Path.home()/"Library/Preferences/cloudflare/config/personal.json").read_text())["oauth_token"])')
```

A deploy is refused unless `DAYTONA_IMAGE` is a ready image and `DAYTONA_AGENT_SECRET`
exists: without either, no new Sandbox could be created.

## Caller ID and Vouches

Validate Twilio before using `From`. Resolve the active User once, on insertion of the Voice Call. Denials and ended calls cannot become admitted calls on retry. Unknown, hidden or malformed numbers receive a spoken refusal before any Sandbox work. No separate voice enrollment, registration or fallback login exists. `list_vouches`, `vouch_for_number` and `retract_vouch` use the caller's live call binding. A Vouch creates no Sandbox until first call.

`calling_line` is request-only. Choose `read`, `prefix`, `full` or `save` without supplying digits. Each action and each Vouch change runs alone in the first step that consumes a queue ending in the current caller Handoff, even if a Watch started the run. The host requests the complete question and stops the model loop. `readback_sent` records submission only. After an exact observed question and a separate affirmative Handoff the model must request the same action with confirmation. A failed exchange requires a fresh request. Ordinary web requests cannot substitute for this consent path. Reflected assistant audio stays excluded after a private send through voice session reset. See `ACCESS_THREAT_MODEL.md` for privacy, retention and recognition limits. `vouches_test.mjs` exercises the live transcript handlers, command submission, caller-only Auditor reviews and simulated searches offline.

During a readback the host withholds ordinary speech. The next Handoff can reconsider the unsent reply from its receipt; no tool action or stored speech is replayed. Watches and Following retain their usual quiet-moment and expiry checks. A deferred call notice remains due. An urgent Finding can interrupt the exchange and invalidate consent. After an interrupted private response ordinary conversation can resume while transcript masking and the access and Sandbox guards remain active. If delivery cannot be verified, reconnect before requesting those actions.

Dogwalk imposes no enrollment or inference spending cap. Provider quotas, available credit and concurrent Sandbox limits still apply. New Vouches fail closed until `GUEST_AGENT_SECRET = "DOGWALK_GUEST_OPENAI_API_KEY"` is enabled and the guest-capable image is ready. The Worker, GPT-Live and Orchestrator still share operator infrastructure. `ACCESS_THREAT_MODEL.md` lists residual risks.

Create a dedicated restricted guest key in the existing OpenAI project. After authorization for the Daytona write, use private `secret.run` with one masked environment input `DOGWALK_NEW_GUEST_KEY` without retention. Run `uv` with arguments `["run","--offline","--python","3.13","--with","daytona==2.2.0","python","-c","import cutover as c; c.install_guest(c.daytona_client())"]` from the repo. The helper uses the existing local Daytona login, requests create-only semantics and verifies the allowlist. Stop if the name is taken, the provider refuses create-only semantics or the project is unclear. Never send the key in chat, command arguments, Worker configuration or image layers.

### One-time cutover from the former schema

1. Verify the Root Number independently. `cutover.verified_phone(source)` accepts an operator-designated owner-only local file containing one E.164 number. Bind its return value privately; never infer ownership from an assignment, usage or registration order. Verify the image, credentials, operator authorization and private source before deletion. Stop ingress and old writers including cron, drain calls and close old browser connections. Retain a verified encrypted offline database backup. Deleting Sandbox disks is irreversible even with that backup.
2. `uv run --script cutover.py` reads only the Dogwalk D1 assignments and Daytona resources labelled `dogwalk.dev/managed-by=dogwalk`. It reports counts. Inside the private cutover process save the result of `inventory(client, assignments())` as the reviewed manifest in protected storage. Each provider ID and `identity-v1:` label must match D1 and a fresh direct lookup. Unexpected labelled resources, incomplete provisioning, pending deletes or inventory drift block deletion. A `missing` or `reaped` row without a provider ID has no deletion target.
3. Only during the authorized freeze, call `retire(client, approved)` with the reviewed manifest. It repeats the inventory and verifies each target directly before deletion. Include the former operator. Never delete by name prefix, region or project membership. If interrupted, keep the freeze, verify the manifest against D1 and reconcile each ID privately. Do not broaden the deletion scope. Wait for `receipts(client, approved)` to confirm every deletion and an empty managed inventory. Recheck after provider indexing settles.
4. Apply `migrations/2026-12-18-vouches.sql` as a single transaction with private bound inputs in `cutover_root(phone TEXT NOT NULL)` and `cutover_retired(user_id INTEGER PRIMARY KEY, identity_hash TEXT NOT NULL, provider_id TEXT UNIQUE NOT NULL)` from the receipts. All legacy identities are quarantined, including the operator. History and spend stay intact. Verify one fresh root, zero assignments, zero Vouches, unchanged spend, clean foreign keys and no late managed resources before reopening. The first call creates a fresh Workspace. Keep ingress closed if recovery is necessary: a database restore cannot recover deleted files or Agent Sessions.

5. With ingress and scheduled writers still frozen, deploy the replacement Worker. Verify the serving version and bindings, authenticate to Diagnostics and confirm the migrated root-only graph and empty assignment list through the new Worker. Retire old event connections and confirm no old version is serving before restoring scheduled writers and reopening ingress. On failure keep traffic closed and repair forward.

`deploy.py` requires the versioned image named by `build_sandbox_image.py` to be ready. Its authenticated `active-assignments` lookup limits maintenance to assigned, reachable Sandboxes. A patch dry run skips sleeping Sandboxes. Keep admission and Vouch changes paused during maintenance: provider operations and the database lookup cannot be atomic.

For fresh databases `schema.sql` creates no root and all calls fail closed. Seed the verified User with an opaque random identity, then insert `(1, user_id)` into `access_root` once. The independent speaker service and previously collected research data are outside this migration. Removing Worker bindings does not delete them.

Revocation disconnects unreachable Users, deletes outstanding Pairing Codes, and detaches their assignments in the same D1 batch. It immediately requests call, browser and provider shutdown. The minute cron retries remote cleanup and forgetting. Check `sandbox_deletions` for pending deletion and `pending_sandbox_creates` for lost replies. After withdrawal, cleanup searches by the old identity label and exact create name, initially every minute and then hourly. Empty searches leave the obligation open. Existing SSH and preview connections can survive until provider shutdown succeeds. No retired identity or assignment is reused. The daily inactivity pass excludes the root.

Local checks: `uv run --script cf_worker/vouches_test.py`, `node vouches_test.mjs` from `cf_worker/`, and the suites in `AGENTS.md`. Both integration suites use disposable local Worker storage.

## Keypad

| Mode | Key | Effect |
|---|---|---|
| Conversation | `*` | System Menu (below) |
| Conversation | `#` | Stop talking: a 0.1 s silent fixture cuts speech off, then an instruction to listen |
| Conversation | `1` | Instant status from the persisted projection, as commentary; bypasses the Orchestrator |
| Conversation | `0` | Repeat the Voice Frontend's last utterance verbatim |
| Conversation | other | `keypad` harness event to the Orchestrator with the conversation since the last handoff |
| Recording | `#` / `*` | Save / discard |

The System Menu is a deterministic state machine in the Durable Object, kept for
what must work when the Voice Agent cannot hear or think straight: it mutes the
Voice Frontend's input (`session.input_audio.mute`), holds Orchestrator speech,
and plays prompts prerendered by `../make_menu_prompts.py` into `menu_prompts/`
(no model speaks them). `1` restart (a second `1` confirms; the
Daytona Sandbox is stopped, then started, and the Orchestrator gets
`sandbox_restart_requested`), `2` the TwiML recovery menu (as
`open_recovery_menu`), `*` or 15 s after the prompt back. Leaving unmutes and
plays "Back." Actions are recorded as `menu.*` Call Activity. Status, hanging
up, pairing, and a voice-confirmed restart are voice operations
(below).

## Code Mode and on-demand computing

The voice Worker can admit an active number with an unassigned Sandbox. It uses local
session projections for status. Unfinished work and Workspace operations activate
Daytona; `agent_connected` resumes requests held during startup. The Root Number
and Vouch graph need no migration.

`npm run dev` serves both Workers. `deploy.py` publishes the private `dogwalk-walker`
service before `dogwalk`. `TAVILY_API_KEY` is a secret on **dogwalk only**,
independent of the Root Sandbox's Daytona `DOGWALK_TAVILY_API_KEY`.
Without it search and extraction return an unavailable error. Neither service
requires a new database binding. Use `npm run test:assistant` plus the integration
suites. Use `delegation_probe.py --only reference,note,chitchat` to check the
Voice Frontend independently of the Orchestrator.

The execute tool exposes the static declarations in `src/assistant.ts` to both
the Orchestrator and the checker. A private Worker checks the whole async function body
with the JS compiler (TypeScript 5.9, distinct from the repo's TS 7 build),
then runs emitted JS in Psychoscript. Host getters suspend guest operations
over service RPC. The voice isolate keeps the credentials and validates each
operation. The scheduler fuel check in `build_walker.mjs` depends on the pinned
VM version; review it when upgrading. Script variables last one invocation.
Runtime failure can follow successful effects; inspect before repeating.

Use `execute` to check arithmetic directly. For a stopwatch, run
`return sessionStorage.set("start", Date.now())`, then in a later execution:

```ts
const start = sessionStorage.get("start");
if (typeof start !== "number") throw Error("Start the stopwatch first");
const seconds = (Date.now() - start) / 1000;
return seconds;
```

This measures server execution times, including conversation and processing delays.
For a result the caller asks to keep across calls, use `localStorage.set("lastLap", seconds)`
before returning. Both stores support `keys()`, `get(key)`, `set(key, value)` and
`remove(key)` without waking the Sandbox. Missing keys return `undefined`;
`null` is a storable value. Each scope holds 32 nonblank keys (64 characters
each), up to 16 KiB of encoded entries in total. Use plain JSON values up to
16 levels deep. Store dates as numbers or ISO strings. Each User has a separate Durable Object.
`sessionStorage` is scoped to the telephone call ID across voice reconnects; the
terminal callback deletes matching state. A durable alarm retries cleanup
after the one-hour call limit plus 30 seconds if the callback failed or never
arrived. Even a missed callback cannot expose data to another call.
User erasure clears both stores. Stored values are private:
keep reads separate from public web requests and Sandbox exports. Like other
Code Mode inputs and results, values may appear in retained conversation history.

- Notes: 256 per User, up to 16,000 characters each. `history.calls()` lists
  up to ten retained voice sessions; `history.read` pages through transcript
  entries. The Notebook survives Compaction and Sandbox replacement.
- `localTime(zone, epochMs?)` uses the host's IANA rules and defaults to now.
  It returns `date` (YYYY-MM-DD), `time` (HH:mm:ss), `offsetMinutes` east of
  UTC (possibly fractional for historical local mean time) and the zone and
  instant. Convert each instant separately across offset changes. To resolve a
  wall time, start with its fields as UTC, subtract the zone offset in
  milliseconds, then check the resulting local date and time. Try the offsets
  on both sides of a transition. Ask if two instants match or the time was
  skipped. Resolve a missing preference with a targeted Notebook search.
- Web: up to 16 requests per live connection. Search, open a result, then use
  `web.current()` to read, find, or list links. The page cache ends on disconnect.
  Use `redirect: "manual"` and reject non-2xx replies. Workers rejects `"error"`
  before sending any request. Regression coverage runs in workerd.
- Watches: `watches.after` and `watches.activity` are one-shot. Activity uses
  a literal substring. Fixed cues are gated on quiet; normal delivery wakes
  the Orchestrator. Watches end with the live connection.
- Files: personal WAV playback is local. Explicit transfers copy bytes between
  User storage and `~/uploads/personal/` without passing bytes through the model.
  Personal storage is capped at 256 MiB or 500 files. Imports are capped at 8 MiB.
  Text operations use new files and an 8 KiB limit.

## Discussing media by telephone

Ask for the image a session just rendered, then ask about a detail. The
Orchestrator calls `inspect_media` with the reported Workspace path, or a
personal path from `files.list()`. No paired browser is needed. One attachment
is current. Only the receipt is in durable history. `CallMedia.project()` adds
the actual evidence for live inference and reconnection. The Memory and
greeting writers only have the conversation. After a disconnect, replacement
or context cut past the receipt, reopen the file to examine it again.

- PNG, JPEG, WebP, static GIF, PDF, WAV, MP3, M4A and OGG: 4 MiB per file.
  PDF uses HTTPS because WebSocket rejected `input_file` in a live probe.
  Personal recordings supply up to 30 seconds from `start_seconds` locally.
- Workspace MP4, MOV, M4V and WebM: a video-capable model gets a client video reference.
  With the native `video_read` tool it requests metadata, timestamped frames
  or audio. `src/video_read.ts` runs FFmpeg in the Sandbox. Per read: 60 s,
  64 frames, 32 megapixels, 2 MiB JSON. Per attachment: 12 calls and 8 million
  serialized characters of results. Shorter or lower-resolution excerpts may
  be needed. This is sampled evidence. No Files API upload.
- `node video_read_test.mjs` needs local FFmpeg and ffprobe. The voice race
  tests cover replay and exclusion of raw bytes from stored history.

## Voice Sessions

Calls use secure SIP (`TLS` signaling and `SRTP` media) to hand the active
audio leg directly to OpenAI GPT-Live. A User-keyed SQLite Durable Object owns
the Agent Connection and persisted Managed Session projection; it attaches one
GPT-Live sideband WebSocket. Ending the call detaches that sideband but does not
cancel active Prompt Turns or close ACP Sessions.

The Voice Agent has three components (see `../DOMAIN.md`). The Voice Frontend is
`gpt-live-1.2` under client delegation: it converses, has no tools, and raises a
delegation (a Handoff) when the caller asks about work. It uses the provider's
default speech eagerness (`medium`). Both 1.2 and 1.1 use the same
[plain-language delegation policy](https://developers.openai.com/api/docs/guides/live-prompting).
The Auditor (`src/auditor.ts`) listens independently. `AUDITOR_MODEL` applies
to **all admitted calls**. Remove the variable to disable listening. No automatic
provider fallback occurs.

- `gemini-helium` (playtest default) sends inline 8 kHz WAV to Google's
  Gemini Developer API with minimal thinking and structured JSON. Before
  rollout verify paid billing, review [retention](../ACCESS_THREAT_MODEL.md)
  and provision `AUDITOR_GEMINI_API_KEY` on the voice Worker only. A missing
  secret records `auditor.failed` with `trigger: configuration` and leaves
  calls running without reviews. The endpoint is fixed, independent of
  Orchestrator configuration. Each request includes bounded private notes
  and up to six seconds of previous audio for continuity. Allow 15 seconds
  per request, with no retries. Budget for uncached input.
- `gpt-6.3-astra` uses a separate OpenAI Responses WebSocket and the
  Orchestrator credential. Custom Orchestrator hosts disable this listener.
  Its ephemeral cursor holds up to 18 minutes of history. On rollover or
  reconnect the next review gets notes and up to six seconds of prior audio.

The Auditor receives a narrowband mono mix of reflected caller and
assistant audio with provisional transcript deltas. Output uses its media
offsets anchored to receipt time; input has no media timestamps. This cannot establish
handset playout. Recording, fixture and keypad menu intervals are excluded.

Active windows run at 30 seconds, accelerated at a Handoff or recognized
correction, at least 10 seconds between starts. Silence defers routine work.
One review runs at a time. Hangup drains the tail without waking; replacement
or revocation cancels. A stalled review may lose older pending frames (45 s
buffer). Fresh legs start clean. Switching to caller-only starts a new
listening history with no earlier audio, notes or provider cursor.
The Auditor saves no audio in storage or timing logs. `auditor.review` reports dropped frames, seconds, latency,
usage, continuation and cost (`orchestrator` spend, `purpose: auditor`).
`auditor.finding` records disposition, recovery decision and Worker epoch
milliseconds for review cutoff and Finding availability. A check-in needs
the Auditor to report repeated likely missed speech, multiple active caller
frames since the last words or active output, a complete window and a quiet
line. The frame count rejects a lone peak; chunk duration varies and two
frames can be one brief sound. Only the Auditor judges repeated speech.
New words, active output or a fixture invalidate pending evidence.
Only one check-in is offered until caller text returns. Explicit wait phrases
and pound suppress it; new caller conversation releases the hold, including
local chat. A live urgent Finding still wakes the Orchestrator even when
check-ins are suppressed. Recognition and intent remain fallible.

`Auditor.suppressOutput()` discards buffered mixed evidence and invalidates
an in-flight review. All later reviews in that leg are caller-only. This
disables quiet-line checks and assistant pronunciation or delivery judgments.
Caller evidence, including a possible reversal of consent, can still reach
the Orchestrator. Rejection cannot restore missing evidence. Only a new
Auditor starts with both sides. Capture and transcript gates are separate.

`node --test auditor_test.mjs`
replays synthetic timing and scores a known tone with isolated blind and
question-bearing inputs. This tests cutoff bookkeeping, not model accuracy.
Read the actual `auditor_finding` in
retained context. `auditor.failed` indicates a missed review. Check these
on a short call after rollout. See `../auditory_probe.py` for paid codec
and duration probes; the measured limit was 23:18 across all audio items.

**Temporary Root playtests.** Separately, `ROOT_CAPTURE_UNTIL` sets a UTC
cutoff for archiving the Root Number's two complete reflected tracks (including
explicit recordings, discarded takes, menu and playback intervals as reflected).
Remove the variable to stop. `PLAYTEST_AUDIO` is a private R2 bucket on the
operator's account, with a seven-day expiration rule. No Worker read route.
List objects with `cf r2 objects list --bucket-name dogwalk-auditor-playtests
--profile personal` and retrieve through the authenticated R2 API. Keys start
with the Call SID, then attach time and a random ID, then numbered JSONL chunks.
Each row has role, receivedMs, pcm (base64 mono PCM16LE, 24 kHz) and available
media offsets. Reconnect replay may overlap. Inspect `playtest.capture.failed`
and sequence gaps for lost chunks. Keep downloads outside the repository.

The Orchestrator
runs inside the Durable Object as a Responses API tool loop on
`ORCHESTRATOR_MODEL` (default `gpt-6.2-sol`, `low` reasoning effort). It reads the
call transcript up to each delegation's offset (each transcript delta once, with
no wait: GPT-Live sends them before the delegation), plus a Continuation
(`[continued <id>]`) when the caller keeps talking past the offset and no new
delegation comes; `delegation_probe.py` at the repository root measures both
against synthetic callers on the real GPT-Live API. It operates Managed Sessions through the
neutral operations (`create_managed_session` (`session/new` rooted in an
existing directory under `/home/daytona`, checked with `test -d` through the
Daytona toolbox), `begin_prompt_turn`, `inspect_managed_session`,
`list_managed_sessions`, `cancel_prompt_turn`, `resolve_permission`,
`list_workspace_projects` (git repositories and `AGENTS.md` directories up to
three levels below home, with credential-free origin URLs),
`discover_persisted_sessions` (ACP `session/list` across all directories,
following `nextCursor`, keeping those inside `/home/daytona`),
`load_persisted_session` (`session/resume` from the session's own directory,
with a fresh Alias), `set_alias`, `close_managed_session` (`session/close`;
history is kept), `inspect_sandbox` (read hosting without activation),
`control_sandbox` (confirmed start/resume, pause or stop),
`restart_sandbox` (after the caller confirms aloud; shares
the menu's restart), `pair_browser`
(see Paired Browser), plus call control), and answers through `brief`
(`session.thinking.append`) and `say` (`session.commentary.append`). Events that
arrive mid-loop are injected before its next model call, so corrections steer
work in flight. Its context persists in Durable Object storage across calls;
between calls, events accumulate but the model does not run.

**Transcript gaps.** A gap of at least ten seconds between transcript deltas
containing speech, measured across both speakers on the provider media clock,
appears once before the next words as `Silence: 35s` (rounded). Stored transcript
entries carry `silenceBeforeSeconds`; `playtest.py` prints the same line. Unknown
timing, fixtures, menus, recording and a new voice session break continuity.
No timer or inference runs for silence. Recheck with `delegation_probe.py --only long_gap`.

**Turn History.** The User's SQLite storage retains the last 256 observed turn
endings across all sessions. This begins with deployment; there is no import of
earlier Agent logs. `src/turn_history.ts` records developments before the live
Activity list rolls over. Repeated operations share a count and sample paths.
At most 128 chronological entries and 256 distinct edit paths survive per turn.
Under pressure, routine reads go first. Individual remarks and tool descriptions
are bounded; `partial` flags observation gaps or truncation, and `omitted` counts
evicted entries. `report()` reads the retained tail of Agent text (64,000
characters). No extra inference runs when recording or finishing a turn.

Use `sessions.get("Fern").turns.latest()` across renames or `history.turns("Fern")`
for an alias at completion, including closed sessions. `history.turn(id)` reopens
one record. Page through `history()`, `changes()` and `report()` by advancing
the offset by the returned length. Only return relevant excerpts to the model.
No lookup requires the Agent Gateway. `node turn_history_test.mjs` in `cf_worker/`
reconstructs a VoiceSession and runs real Code Mode RPC without a Sandbox.

**Current Activity.** Each Orchestrator step gets one fresh snapshot of up
to eight attached sessions (Followed first, then running). `omitted` counts
the rest. Inspection can supply more detail locally. Following controls
narration. Events alone never stream this snapshot to the Voice Frontend.
Tool and phase durations start on Worker receipt. `evidence_age_seconds`
measures the latest observation separately. Unknown times are null. A fresh
connection discards transient phases; history cannot establish an open tool.
OpenCode stays pinned to 2.2.7. In the 2.6.4 replay, `step.started` arrives
late, so only matching `started` and `step.first-token.created` on the Agent
clock give first-output latency. `step.streamed` can precede tool settlement.

`begin_prompt_turn` can create a new alias with `create_in`. Only a single
eligible begin on a Handoff gets a direct acknowledgment. `feedback: notify`
requests a completion signal only; summaries and decisions still use the
Orchestrator. Voice Steering queues guidance, checks that the item is still
pending, then requests an interrupt with resume. A lost interrupt response
does not justify a second submission.

Run `node --test cf_worker/current_activity_test.mjs` from the repo root for
the event replays. `run_fast_feedback` in `voice_session_test.py` counts
Responses requests and gateway reads using local mocks.

### Selecting the Orchestrator

The catalog default is GPT-6.2 Sol. To override it, set `ORCHESTRATOR_MODEL`
in `wrangler.toml` and redeploy. The Worker and
`deploy.py` validate OpenAI IDs and reasoning effort against
`src/orchestrator_models.json`. The catalog records the subset Dogwalk supports.
The Voice Frontend and Agent configuration are independent.

On 2026-12-19 all eleven listed models at low effort reused 1,266 of 1,266
prewarmed tokens on a WebSocket continuation, identified a blue background
and accepted an inline PDF over HTTPS. All accepted Dogwalk's tool definitions.
Only GPT-6.3 Astra has [audio](https://developers.openai.com/api/docs/guides/audio-understanding)
and [client video reads](https://developers.openai.com/api/docs/guides/tools-video-understanding)
enabled. GPT-6.2 Sol rejected both. Probe new models before adding them.
Run `node --test pairing_lifecycle_test.mjs` to check request construction.

For another Responses-compatible service, set `ORCHESTRATOR_API_BASE`, its
model ID and its own `ORCHESTRATOR_API_KEY` together. Remove the reasoning
effort variable if unsupported. Review permission to share retained conversation
and Memory with that service first. The HTTP adapter omits encrypted reasoning
replay, prewarming, explicit caching and direct media. An unpriced service
returns unknown Orchestrator and total call costs. Set `ORCHESTRATOR_PRICE_MODEL`
only when a listed model's rates apply, as in the local integration mock.
Other protocols still require an adapter.

### Prompt caching and transport

With explicit caching, fixed instructions lead `input` as a developer
message. [Top-level instructions](https://developers.openai.com/api/docs/guides/prompt-caching)
would be billed fresh after the conversation. On `/prepare`, the Durable Object
sends `prompt_cache_options: {mode:"explicit", prewarm:true}` with `store:false`
to OpenAI in the background, once per call on that object. Only the fixed
developer message and tools go into this request. No Memory, speech, Activity
or other personal context is needed. The first inference never waits on it.
Check `orchestrator.prewarm` or `orchestrator.prewarm.failed` in Call Activity,
and `purpose: prewarm` in spend. A cold write costs 1.25 times normal input
at the default 30-minute lifetime, even if no Handoff follows.

One explicit breakpoint stays on the fixed developer message on every request.
Of the other three, keep one on the history boundary from the last full send,
before accumulated Activity snapshots diverge from local history. Preserve
the media receipt before transient evidence when present. Fill remaining
slots from the newest user messages and completed tool batches. A new full
send advances the recovery boundary. Check `orchestrator.model`:
cached tokens should grow with history and writes should cover recent additions.
An `unavailable` comparison alone says nothing about reuse.

**Responses WebSocket.** The OpenAI adapter uses one sequential stream, beginning
with prewarm. Each `response.create` repeats settings and tools, sends
`previous_response_id` and adds only new input items, including the latest
Activity. `store:false` throughout. Old snapshots remain visible on that stream
until reconstruction. They are absent from local history. Rebuild from local
items after 16,000 accumulated Activity characters, a changed prefix, or the
loss of all sessions. Call cleanup closes the socket.

In workerd an upgrade's fetch signal remains attached to the accepted socket.
Forward the deadline through the handshake only. Each exchange enforces its
own deadline. Regression tests: `node --test voice_races_test.mjs` uses
loopback upgrades to check both connection reuse and stalled requests.

If prewarm is still running, the first step can go directly over HTTPS.
On a broken stream, retry the model with complete local input over HTTPS,
then open a fresh socket next step. Only completed responses dispatch tools.
Check `transport`, `continued`, `sent_items` and `fallback` on `orchestrator.model`.
`rebuild` distinguishes `initial`, `activity_limit`, `activity_removed` and
`prefix_changed`. `after_prewarm` marks the first continuation of a warm prefix.
`reconnect` records a closed socket observed before sending; `socket` on
fallback describes an interrupted request. Both include available close code,
stage, state and milliseconds since the previous response.
An interrupted generation can incur unreported provider charges. The Opening,
Memory writer and other providers continue to use independent HTTPS requests.

`compact_context` (optional `focus`, at most 500 characters) returns at once: it
appends a neutral commentary telling the caller the Voice Agent is tidying its
notes, and once its step is answered it snapshots the context and starts the
Memory writer, a separate Responses request (same instructions, tools with
`tool_choice: "none"`, pinned Memory, and context, ending in a
`[write memory]` developer message). Target 8,000 characters. Above 12,000
UTF-16 code units, retry with the draft and focus only, targeting 6,000 and
then 4,000. Each prompt budgets half for open work. Record draft lengths,
never draft contents or raw error bodies, in Compaction events. Empty,
incomplete or still oversized output leaves the previous state intact.
The writer runs off the
Orchestrator's queue, so handoffs, harness events, and tools (`end_call` too)
proceed meanwhile; call CAa3722805 waited 31.5 s to hang up behind a Memory
written inline. One storage transaction saves the Memory version and the cut
removes context only before the user message chosen from the snapshot (found by
identity, so items added meanwhile stay), recording `orchestrator.compaction`
or `orchestrator.compaction.failed`; a call still attached gets
`context_compacted` or `compaction_failed`. A compaction outlives its call
(`waitUntil`, and the keepalive alarm re-arms while it runs), so the next call
starts compacted. The context backstop stays a synchronous mechanical cut at
150,000 input tokens: it writes no Memory and needs no model, and a cut past a
running compaction's anchor leaves that compaction nothing to cut.

Dogwalk keeps a 150,000-token backstop and 30,000-token hangup compaction
threshold. Replay encrypted reasoning items with `store: false`. Leave
[`reasoning.context`](https://developers.openai.com/api/docs/guides/reasoning)
at the model default: the guide explicitly lists `all_turns` for Sol and GPT-5.6,
without confirming that override for Astra.
Standard text rates per million tokens (input, cached, 30-minute write, 12-hour
write, output) are $2/$0.10/$2.50/$5/$10 for GPT-6.2 Sol and
$8/$0.40/$10/$20/$40 for GPT-6.3 Astra. Above 272,000 input tokens the
[long-context rates](https://developers.openai.com/api/docs/pricing) apply to
the entire request: double input rates and 1.5 times output. These rates cover Orchestrator,
Memory and greeting requests. Agent costs come from OpenCode separately.

The **Orchestrator Manual** lives in `voice_agent_skills/`. Keep general
judgment in fixed instructions. Register each Voice Agent Skill in
`src/voice_agent_skills.ts`: only frontmatter `name` and `description` (the
trigger) enter the index. `motion-perception` appears only with video support.
`load_voice_agent_skill` returns the procedure and any reference headings.
An optional final `## Voice Frontend guidance` section goes separately through
`session.instructions.append`; scope it to the topic because it persists for
the call. `read_voice_agent_skill_reference` reads one heading and its children.
References are bundled at build time: `DOMAIN.md` and `PSTN_CLOUDFLARE.md`
for self-knowledge, `whiteboard-reference.md` for components and examples.
Run `node --test voice_agent_skills_test.mjs` from `cf_worker/` to check the
bundled Manual against the supported profiles.

`VoiceSession.requestReadback(text, quoted?): boolean` is the Access delivery boundary.
Use `quoted=true` for untrusted excerpts, encoded as a JSON string beneath
fixed speech instructions. This separates instructions and data syntactically;
verification remains necessary.
True means a single immediate verbatim commentary request went to an open
socket. False means unavailable or failed. It never queues or retries, and
omits the text from outbound diagnostics. Access owns transcript and capture
privacy, checking actual words, invalidation and separate subsequent assent.
Never treat the return value or a provider acknowledgment as confirmation.

When caller words invalidate a model reply during inference or playback
without a new Handoff or pending Continuation, the Worker can reconsider
speech once per caller turn. Only a turn number waits in RAM. The model
gets a fixed interruption event with no quoted caller text. The Worker
admits at most one `say` from this step, with no action or follow-up steps.
Explicit waits and recording suppress it. Private readbacks never enter
this path.

Audio goes to the caller as GPT-Live output fixtures. There are no event
sounds: an event reaches the caller as speech, from the Orchestrator it wakes,
or for a discarded recording the fixed line "Recording discarded." The only
tone is the recording beep. `RECORDING_START` in `src/audio.ts` joins
prerecorded directions and beep in one fixture. Capture starts only after
the mixer reports it played. Commentary and thinking are withheld throughout
startup and recording. `play_audio` renders a window of any Workspace audio or video file with
`ffmpeg` in the Sandbox. `start_recording` asks the Voice Frontend to stay quiet, buffers the
caller audio GPT-Live reflects to the sideband, and saves a personal WAV in
SQLite when the caller presses pound (star discards), after 20 s of
silence, or at its limit. Keypad presses arrive as `transport.dtmf.received`
(see Keypad).

Recording deliberately does not use `session.input_audio.mute`. The docs say
muting preserves sideband reflection, but over SIP (verified 2026-11-07) the
reflected caller audio becomes exact zeros while muted; unmuted it carries the
caller (peaks around 15–21k, about two thirds of 200 ms chunks non-silent).
Instead the Voice Frontend is instructed to stay silent and its handoffs are
ignored until the recording ends. `RECORDING_MUTE=true` restores muting for
re-testing provider behavior.

Twilio adds a five-minute HMAC capability containing the existing Call SID to a
custom SIP header. The signed OpenAI webhook validates it and resolves the User
and current Sandbox Assignment from D1; SIP caller headers alone never authorize
a call. On attach, the Durable Object gives the Orchestrator a bounded call-start
snapshot of aliases and recent state, the Opening's exact words, the caller-ID
attestation, and a since-last-call summary as a harness event; tools remain
authoritative for current reads and all actions.

The Voice Frontend normally speaks one short sentence, then listens, in one
fixed GPT-Live voice (`marin`, `VOICE` in `src/voice_session.ts`) and in the
domain's own terms (sessions, Aliases, turns, the sandbox, Workspaces), the
same terms the machine-facing contracts use. `end_call` closes the call, while
`open_recovery_menu` hands control back to deterministic TwiML for restart or
confirmed destructive replacement.

Cloudflare currently guarantees an outbound WebSocket prevents Durable Object
eviction for 15 minutes. Agent updates generally keep active turns alive beyond
that window, but a completely silent long Prompt Turn could still lose its Agent
Connection. A sandbox-initiated inbound ACP connection is the hardening path for
strictly durable unattended turns.

## Paired Browser

Before deploying spoken pairing, apply `migrations/2026-11-12-spoken-pairing.sql`
to D1 while no call is in progress, then deploy with `deploy.py` at once: code
from before this change cannot write the new `nameplate` column, and this code
cannot use the old table, so pairing fails in whichever gap is left open. It discards pending acoustic codes and removes decode-failure telemetry,
but does not touch accepted browser credentials in Durable Object storage:

```bash
npx wrangler d1 execute dogwalk --remote --file migrations/2026-11-12-spoken-pairing.sql
```

For an existing local D1 database, apply the same migration before running the
test suites (`schema.sql` alone does not replace an existing table):

```bash
npx wrangler d1 execute dogwalk --local --file migrations/2026-11-12-spoken-pairing.sql
```

An optional, read-only second surface (`../DOMAIN.md`, Paired Browser). The
caller asks to pair; the `pair-browser` Voice Agent Skill walks them through
opening `https://dogwalk.tools/pair`, then the Orchestrator calls `pair_browser`
with no arguments. The Durable Object allocates a fresh Wormhole-style
`number-word-word` Pairing Code (`src/pairing.ts`), retrying collisions on its
1–999 Nameplate prefix. D1 `pairing_codes` stores the unique `nameplate`,
`code_hash` (SHA-256 of the full code), `identity_hash`, `expires_at`, and
`attempts` (initially zero), never the code text. It replaces the User's previous
outstanding code and expires after 90 s. The tool returns the code to the
Orchestrator, which has the Voice Frontend say it clearly, including the hyphens;
the caller types it into the page (`src/pair_page.ts`). No browser microphone,
speakerphone, second device, or generated keypad tones are involved. This is
spoken-code rendezvous, not the Magic Wormhole protocol. If the code expires
without a claim, an expiry timer emits `pairing_unclaimed` and the Orchestrator
offers a fresh code. Code text is excluded from diagnostic events, Memory, and
Workspace files, apart from unavoidable spoken/model conversation content.
`POST /pair/claim` consumes the code row and
forwards the browser's description (user agent) and place (Cloudflare `cf`
city and region) to the Durable Object, which wakes the Orchestrator with
`pairing_claimed`; it names them, asks the caller whether that is them, and
calls `accept_browser` (optionally naming another Display) or `refuse_browser`.
The claim waits for that answer until a new code replaces it or the call ends;
there is no keypad step and no confirm timer (issue #59). The page polls
`GET /pair/claim/status` with its ticket and receives its credential once.

Two complete PGP wordlists give 16 secret bits (odd list first, matching
Wormhole); the numeric Nameplate is public routing, not entropy. Entry accepts
spaces or hyphens and ignores case. A transactional D1 batch counts at most five
guesses per code across all source addresses, spends a successful code, and
retires an exhausted code. `pairing_claim_budget` enforces 120 requests per
fixed minute service-wide, including malformed requests. HTTPS and the
caller's spoken confirmation are required;
 the budgets do not prevent denial of service or
overhearing. Run `node --experimental-strip-types pairing_test.ts` for code
generation, normalization, and vocabulary checks; `voice_session_test.py`
exercises claim and approval behavior through the Worker.

`node --test pairing_lifecycle_test.mjs` exercises disconnect/claim interleaving
and a D1 cleanup failure against the actual Voice Session methods.

Credentials are `<identity>.<secret>`: the identity half routes to the
sandbox-keyed Durable Object (and must have a Sandbox Assignment), and only the
secret's hash is stored there, in `paired_browsers` with the Display the browser
joined (an hour idle, twelve hours in all; cleared on Sandbox replacement). The
browser keeps it in `sessionStorage` and opens
`wss://dogwalk.tools/pair/ws?for=<identity>`, authenticating in its first
message. The socket uses the Hibernation API, so a paired tab never keeps the
object or its Agent Connection in memory.

Several browsers may be paired, each to a named Display (`../DOMAIN.md`,
Display). `pair_browser({display?})` names it (default `main`, then `second`,
...); a browser paired to a Display that has one mirrors it, and accepting a
browser never unpairs another. A Display ends with its last browser (expiry,
unpairing on the page, or `unpair_display`), deleting its boards and revoking its
Access Grants; `rename_display` renames one. The Orchestrator gets
`browser_connected` and `browser_disconnected` per Display (`displays_open` in
storage) and `displays` in its call-start snapshot and `inspect_call_state`.

The page is whiteboard-only: no file browser, session view, timeline, or live
feed. On connect it gets `hello` (with its `display`) and its Display's `boards`.
It sends `ping`, `board_answer`, `board_error`, `unpair`, `open` (an Access
Element) and `read` (a Document's text). Files reach it only through boards:
`GET /pair/file?path=<as written>&board=<id>` (bearer credential, served
sandboxed, `nosniff`, `private, no-store`) serves a path only if a board on the
requester's Display names it (Image with `&as=image`, Document, or Download with
`&download=1` and a live grant), and only while Daytona reports the Sandbox
`running` (checked without waking it, cached 15 s); otherwise `503 {asleep:
true}`. Reads resolve symlinks in the Sandbox (`realpath`) and refuse anything
that leads outside `/home/daytona`. `as=image` reads at most 1.5 MB, typed by
sniffing the bytes (a name that disagrees is refused), and serves SVG with
`default-src 'none'; style-src 'unsafe-inline'; img-src data:`. Dogwalk keeps
no copy of a board's files (the retired Board Assets did): a page left open
keeps what it loaded. When the page reads an `.html` Document, each `<img src>`
naming a Workspace image (absolute, or relative to the report) is rewritten with
`HTMLRewriter` into a `data:` URI (1.5 MB each, 6 MB and 24 images per
document); others keep their tag, with the reason in `alt`. HTML renders in an
`<iframe sandbox="allow-scripts">` from `srcdoc` with a prepended CSP of
`default-src 'none'` (inline scripts, styles, and data: images only).

Files go the other way only through an Upload element: one `POST
/pair/upload?board=<id>&folder=<as written>` per file (bearer credential;
headers `x-dogwalk-file-name` percent-encoded, `x-dogwalk-file-size`,
`x-dogwalk-file-type`, and `x-dogwalk-upload-last: 1` on a drop's last file)
answers `{ok, path, size}` or `{error, asleep?}`. The body streams to Daytona's
toolbox `files/upload` through a fixed-length stream that refuses a body longer
or shorter than declared; nothing is buffered whole. A browser silent for 30
seconds is dropped, and the toolbox deadline allows 50 kB/s. Each file emits
`upload_received` `{board_id, display, path, size, type, last_of_drop}`; only
the last wakes the Orchestrator, which says what arrived. A failed attempt under a live grant emits `upload_failed` `{board_id,
display, name, size, error}` (not when the Sandbox is asleep; at most 20 per
grant), waking only if it was last and not refused for the file count. Activity: `whiteboard.uploaded`, `whiteboard.upload_failed`.

### Whiteboard

#### Image follow-up decisions (#3)

These decisions predate named Displays, which retired Board Assets: the 1.5 MB
cap below now bounds each board image's read rather than storage, and a board's
images are read live rather than captured.

- **Large images:** retain the 1.5 MB stored-asset limit rather than add R2 or a
  Sandbox image-processing dependency to the call path. There is now a small,
  explicit rendition helper: `uv run --script board_rendition.py INPUT.png OUTPUT.webp`
  from the repository root. It preserves the original, refuses output overwrite,
  bounds input pixels, and produces a still WebP under the asset cap. A synthetic
  1280 × 1600 RGB PNG was reduced from 6,154,022 to 1,231,116 bytes without reducing
  dimensions; transparency is covered separately. This proves the conversion,
  not the correctness or visual legibility of any generated diagram. The Voice
  Agent skill supplies the same concrete limits to a producing session.
- **Decoded pixels:** raster headers are checked before serving or capture:
  at most 8192 pixels per side and 16 megapixels. PNG, JPEG, GIF, and WebP are
  covered; missing dimensions fail locally. These are canvas-size bounds, not a
  complete decoder, an animation-frame budget, or SVG complexity protection.
- **Path capture:** comments and quoted examples no longer produce false assets;
  whitespace before `(` and string-valued statement references are supported,
  including aliases and cycle termination. The browser parser confirms those
  references are legal. No general expression evaluator was added to the server.
- **Sleeping-Sandbox HTML reports:** source tracing confirms `workspaceRead`
  downloads the report and calls `inlineReportImages` on every read; the iframe
  then owns a self-contained `srcdoc`. Already displayed reports remain visible,
  but reopening needs the Sandbox. Keep that live-file contract: persistent
  report snapshots would require a new retention/replacement policy, not just
  fixing Board Assets. No cache or wake-up promise is implied.
- **Export/canvas:** inspection found no Whiteboard export or canvas-readback
  operation. Keep export unsupported, rather than certify a nonexistent path.
  Blob image display alone proves nothing about canvas origin cleanliness.
- **Connectors/freeform layout:** `Steps(..., "row")` already renders simple flows;
  a Workspace SVG supplies arbitrary diagrams through Image. Keep the component
  layout rather than add editable geometry or a new canvas model.
- **Symlink race:** a synthetic local filesystem test reproduced redirection by
  replacing a parent of the *resolved* pathname between validation and open.
  Replacing the original symlink alone did not redirect the resolved read.
  Keep the limitation for now: this requires a concurrently mutating Sandbox
  process, which already runs with the Sandbox user's filesystem authority.
  This is not proof of race-free confinement or a test against the Daytona
  toolbox. Closing it properly would require changing the Sandbox read adapter
  (descriptor-based traversal/read), not another Worker pathname check.

Focused checks: `node --experimental-strip-types cf_worker/board_images_test.ts`
and `uv run --script test_board_rendition.py` from the repository root. The image
endpoint regression cases also live in `voice_session_test.py`.

Validation for this follow-up: focused header/path tests (including five real
Pillow-encoded raster formats), the extracted browser parser, both rendition
tests, TypeScript checking, Worker smoke tests (31 core checks plus timing), and
the gateway's checks passed. The full voice integration suite, including the new
`wide.png`/`pixels.png` endpoint regressions and the referenced-path parser case,
passed end to end when this was committed (two earlier attempts had timed out
before reaching the image checks). No production deploy or live-call test was done.

`draw_on_whiteboard(program, display?, note?, access_minutes?)` puts an
openui-lang board on a Display: diagrams, tables, charts, forms, per-item
decisions such as before/after edit review, Workspace images and Documents, and
Access Elements. The page parses and renders it (`src/pair_page.ts`; the dialect
and examples are in `voice_agent_skills/whiteboard-reference.md`) and answers with
`board_answer`, accepted once per board, which reaches the Orchestrator as a
`whiteboard_answer` harness event. A
board the page cannot render returns `whiteboard_error`. The last five boards per
Display are kept in `whiteboard_boards`, each with its `display`, the files that
failed their draw-time check (`failed`), and its grants (`access`); answers are
caller input, never authorization. `boardElements` (`src/board_images.ts`) finds
the files and Access Elements a program names, keyed `<kind>:<target>` the same
way the page keys them.

`QrCode(text, label)` encodes the program's literal text (at most 213 UTF-8
bytes) with an encoder inlined in the page: byte mode, error correction level M,
versions 1–10, drawn as SVG, dark on white whatever the page's colors. There is no QR form of an
Access Element, so no minted access credential (a signed link, an SSH token, a
pairing token) has a path into a code. The text itself is unchecked for secrecy:
keeping a Pairing Code or phone number out of it rests on the Orchestrator
following the whiteboard skill (`../DOMAIN.md`, Whiteboard; Open Questions). `uv run --script cf_worker/qr_code_test.py` extracts the encoder,
runs it in Node, and checks that an independent decoder (zxing-cpp) reads every
version back, multibyte text included.

### Access Grants and Human Takeover

Access Elements (`../DOMAIN.md`, Access Grant) are `Terminal(label?)`,
`Desktop()`, `Preview(port)`, `SshAccess()`, `Download(path)`, and
`Upload(folder?)`. Drawing one
while a call is live grants it on that board's Display for `access_minutes`
(60 by default, at most 720); the board stores only the grant. A click sends
`open {board_id, key}`; if the grant is live and the Sandbox is running (nothing
on a board wakes it), the Durable Object mints a credential for that browser and
records it under `<board id>:<key>`:

- Terminal: starts the image's ttyd on port 7681 (Daytona has no shareable web terminal)
  and returns a Daytona signed preview URL for it. Each open gets a fresh link and login
  shell; the optional argument is just a label, not a named tmux session. For persistent
  work, the User runs tmux and reattaches after reopening. The Worker relays nothing.
- Desktop: starts Daytona computer use and the image's noVNC on port 6080, and returns a
  signed URL (`vnc.html?autoconnect=1&resize=scale&path=websockify`).
- Preview: a Daytona signed preview URL for the port (never 8765, the Agent Gateway; the
  two takeover ports; or Daytona's own 2280, 2281, and 22220). The app must listen on all
  interfaces: the proxy does not reach loopback. Terminal, Desktop and Preview links are
  bounded by the grant's remaining whole seconds and recorded in `signed_links` (grant, port,
  and expiry, not the token). The browser receives only that port's signed link, never the
  API key or Sandbox-wide preview token.
- SSH Access: a Sandbox access token for SSH alone, at most five minutes, shown as a
  command. Daytona cannot revoke one, so a grant's length comes from opening it again.
- Download: no credential; `/pair/file?...&download=1` checks the grant.
- Upload: no credential; `/pair/upload` checks the grant on
  each file, for its whole lifetime (after the call too) while the Sandbox runs.
  Files land only under `/home/daytona/uploads/` (`~/uploads/`), in a folder of
  at most three plain segments (no leading dot, no `..`); the folder is
  made one real directory at a time (a symlinked step or root is refused,
  `uploadClaimScript` in `board_images.ts`), and the name is claimed exclusively
  in the same command, then filled, or removed if the file fails. Names are
  flattened to one segment (no dotfiles, at most 200 UTF-8 bytes, extension
  kept), never overwrite (`name (2).ext`), and are set to mode 0644.
  The grant carries 25 MB per file, 20 files, and 100 MB in all, reserved
  before bytes move and released only once a failed file's name is removed;
  there is no Workspace-wide upload budget. `~/uploads/` is pruned from
  `list_workspace_projects` and refused as a session directory. While sending, the card
  counts as an open Access Element, so a stale page does not reload itself.

`revoke_access`, a Display ending, a board evicted from its Display's five, or
Sandbox replacement end what the grants opened. Daytona revokes signed links only for a
whole Sandbox, and leaves sockets already open connected (measured 2026-11-25: a terminal
stayed live past 50 seconds, and unexposing the port did not close it either). So the
Worker does both: it revokes every link, which stops new opens, and ends the ttyd or noVNC
server inside the Sandbox, which closes live pages within a fraction of a second. Other
Displays' links end with them; their grants stand, and they open another. When any
link to a Terminal or Desktop expires, the alarm ends its server the same way, since which
page came by which link cannot be told. Ending a
server in a paused Sandbox waits until it wakes. Two things are not cut: an app already open
in a Preview keeps its socket, and an SSH session lasts until it disconnects or the Sandbox
restarts. `revoke_access` and `unpair_display` return `ssh_warning` while an SSH command has been
opened since the last restart (`ssh_opened_until`). Starting and ending a server take turns
(`inTakeoverTurn`), and a server whose link could not be minted is recorded all the same. An open Access Element
is not yet made to keep the Sandbox awake beyond the traffic it carries.

Mint completion rechecks the stored grant, browser membership, and Sandbox
Assignment in the same transaction that registers the credential. A grant that
ended while Daytona was minting gets no returned link; that credential is revoked
instead. Failed provider revocations remain in the durable `access_revocations`
outbox (including their Sandbox ID, so replacement cannot misdirect a retry).
The Durable Object alarm retries them every 30 seconds until success or the Sandbox is gone; `revoke_access` reports incomplete provider cleanup instead of confirming
that all access has ended. The same alarm serves call keepalive and the earliest
paired-browser expiry, so an unattended Display ends and revokes its links even
when no page sends another message. Browser activity recomputes the deadline
without postponing an already-due revocation retry.
The shared transactional outbox helper captures credentials and arms its retry
alarm in the same commit that marks grants revoked, evicts boards, removes a
Display's final browser, or clears a replaced Sandbox's projection. No retired
grant identity is left only on an interrupted invocation's stack. Replacement
captures all old credentials, including any orphaned from a missing board.

Deploying this change applies Wrangler migration `v3`, deleting the retired
`TerminalRelay` Durable Object class. A one-time VoiceSession back-patch removes
`terminal_tickets`, `terminal_tokens`, and old Terminal grants, leaving other
grants and pairings intact. Redraw any existing Terminal element on the call;
reload an old Paired Browser tab so it uses `Terminal(label?)`. Existing tmux
sessions in the Sandbox are not killed; attach manually if needed.

Focused checks from the repository root:
`node --experimental-strip-types cf_worker/daytona_test.ts` covers the provider adapter, and
`node --experimental-strip-types cf_worker/access_grants_test.ts` covers
short remaining lifetimes, refused opens, mint/revoke races, failed revocation
retries, unattended Display expiry, crash recovery after every authority-removal
commit, and the one-time state back-patch.
`voice_session_test.py` covers fresh terminal links, Display isolation, board
eviction, explicit revocation, unpairing, and keeping credentials out of the
Orchestrator context.

Daytona's runtime brings the display and VNC server (1280x720); the image brings the rest
of the desktop (xfce4, noVNC, Chromium). A Sandbox has 2 vCPU, up to 4 GiB of memory, and a
10 GB disk: at 1 GiB the desktop with Chromium leaves little room for an Agent.

## Diagnostics

The read-only Diagnostics surface is at `https://dogwalk.tools/admin`. It is a
passive mirror of runtime state for harness development and debugging, never a
required user interface and never a control surface: all authorization and
action happen over voice. The interim username is `adam`; its generated password
is stored in macOS Keychain:

```bash
security find-generic-password -a adam -s dogwalk-admin -w
```

The page renders one runtime tree whose nesting follows object containment, with
Voice Calls, Sandbox Assignments, Access Control records, and the audit tail as
sibling roots. Selecting a node drives the detail pane. It receives authenticated
server-sent events from `/admin/api/events` every ten seconds. Streams close
after five minutes so the browser reconnects and revalidates authentication
automatically.

The Session Management and ACP Integration subtrees (Managed Sessions, Prompt
Turns, Attention Requests) are marked "not wired" until the backend emits that
telemetry; the operator lens shows only calls, sandboxes, registrations, and the
audit log today.

Live calls are keyed by Twilio Call SID and display a bounded, source-aware
activity timeline. The reserved sources are `voice`, `access`, `hosting`,
`menu`, and `acp`. Diagnostics starts in demo-safe mode: phone numbers,
provider IDs, Call SIDs, identity hashes, and event details are redacted by the
server. `Reveal verbose telemetry` reconnects with `verbose=1` for the current
page session only. Large conversation or tool payloads should be stored by
reference rather than copied into every activity row.

### Latency traces

#### Provider event time and delayed evidence

The operator diagram also accepts Twilio observations, placed by provider
occurrence time when available, even before the Worker's first observation.
Receipt time remains separately visible. Timestamps expressed in milliseconds
are not necessarily millisecond-accurate: Twilio callback RFC 2822 timestamps
and standard Call resource dates have one-second precision. Cross-clock reporting
age includes clock skew and is not a measured one-way network delay.

The outgoing SIP leg subscribes to `initiated ringing answered completed` on
`/voice/provider-status`. This endpoint verifies the Twilio signature and uses
`ParentCallSid` to correlate with an existing incoming PSTN call. It is diagnostic
only: no `From` number from a SIP child is used as caller identity, and neither
late progress nor historical enrichment can reopen a completed call. The normal
incoming-number `/voice/status` callback also preserves provider timing evidence.
Nonterminal callbacks there no longer modify operational call state.

Signed call observations schedule standard Twilio Call resource metadata reads
off the voice request's critical path. Terminal observations schedule delayed
Call Events enrichment after sixteen minutes; a once-per-minute Worker cron
processes durable jobs even when the operator page is closed. Retrieval uses the
Account SID from the authenticated Twilio form and the existing Worker
`TWILIO_AUTH_TOKEN`. `TWILIO_API_BASE` is a local-test override, not a URL accepted
from a caller. No paid Voice Insights feature is enabled.

Provider observations retain only allowlisted metadata: identifiers, explicit
parent-leg relationships, timestamps/provenance/precision, status, request path
without its query string, response status, and request duration. They never
retain raw forms, phone-number parameters, TwiML/response bodies, or signed SIP
URLs. Retries deduplicate on a durable fingerprint. Provider logs enrich Call
Activity only, never the lifecycle controller or the Orchestrator.

Apply the idempotent `provider_timing.sql` schema addition remotely before deploying
this version; fresh local databases include it in `schema.sql`. Existing historical calls with
no authenticated Account SID observation are not guessed into an account. Newly
observed calls are enriched automatically, including their earlier provider times.

The operator-only live sequence diagram is at `https://dogwalk.tools/admin/timing`,
linked from the Diagnostics tree. It is separate from `/pair`: it can discover
recent calls for every caller without a pairing ritual or access to that caller's
browser. It uses the existing operator authentication on **every** page/API
request: HTTPS HTTP Basic (`adam`, password in Keychain as above), or a verified
Cloudflare Access JWT when configured. Pairing bearer credentials do not grant
operator access. No new bearer token, URL secret, or browser-local credential
store is introduced. Treat the diagram and event inspector as verbose private
operator telemetry, including when observing a friend's call.

The diagram polls an incremental D1 projection, not the live Sandbox, so merely
watching does not wake an Agent or change call state. Call discovery is
`GET /admin/api/timing/calls` (newest 50, masked caller labels); event retrieval is
`GET /admin/api/timing?call_sid=CA...&after=0`. Event responses contain at most 500
rows, a monotonically increasing insertion `cursor`, and `has_more`. Drain all
pages and continue from the returned cursor. Late timing batches still arrive
after that cursor even when their observation timestamps precede earlier rows;
sort the merged observations by `detail.ts_ms` for display. A call ending does
not imply all asynchronous trace writes have arrived. Agent tool observations
include tool IDs/status/kind and ACP Session IDs; Prompt Turn lifecycle records
include Alias, ACP Session ID, and duration. Nested Agent sessions are only
renderable when their identities/relationships are actually observed, never
inferred from concurrent activity.

The domain bands map the current deployment: Twilio PSTN then SIP at the left,
OpenAI Voice Frontend and reasoning API, Cloudflare Orchestrator/control transport,
and Daytona-hosted Managed Sessions/Agent tools. Reasoning API durations remain
Worker-observed round trips, not model-internal compute measurements.

`Show content` is independent of raw metadata: it reveals transcript text,
Handoffs, speech/context requests, ACP engineering briefs, and Agent messages
alongside the technical timeline. This is intentionally private operator access,
not the Paired Browser experience. Turning it off hides message content in the
diagram, inspector, and local exports, but does not revoke the operator's access.
No raw audio, arbitrary provider payload, or model-private reasoning dump is added.

Historical call content is read on demand from
`GET /admin/api/timing/content?call_sid=CA...`, using the same operator gate.
Saved media-relative transcripts are labeled separately from observations with
exact timing correlations. Retention/compaction may leave gaps, which the page
reports rather than inventing content or timestamps. New calls also retain
bounded content at the instrumented boundaries; truncation is explicitly marked.

### OpenTelemetry export (issue #4, Phase 1; issue #8)

`src/otlp.ts` projects one call's journal into standard OTLP/JSON, metadata only.
`GET /admin/api/otlp/v1/logs?call_sid=CA...&after=0` returns an
`ExportLogsServiceRequest` (every journal row is one LogRecord, 500 per page; paging
travels in `x-dogwalk-cursor` / `x-dogwalk-has-more` so the body stays pure OTLP).
`GET /admin/api/otlp/v1/traces?call_sid=CA...` returns an `ExportTraceServiceRequest`
of reconstructed spans: the ended Voice Call, Orchestrator model requests and tools,
Prompt Turns (their own trace, linked to the call), and ACP RPC roundtrips matched
within one Agent Connection. Both use the operator gate; spans are matched over at most
20,000 rows per call (`x-dogwalk-truncated`). Provider occurrence time maps to `timeUnixNano` only when
known; receipt is `observedTimeUnixNano`. Log records are row-local: each depends only
on its own row, so a page fetched during a live call never changes later. A start row
names its span's trace and span ID at once; if the end never arrives, that span is
simply never exported. Every journal row records its producer when written: the
Worker Version ID (`version_metadata` binding, exported as `service.version`) and
`DEPLOYMENT_ENVIRONMENT` (`deployment.environment.name`; `production` in
`wrangler.toml`, overridden by the integration tests and worth overriding for a manual
`wrangler dev`). The export groups records into one Resource per recorded producer;
older rows keep a Resource without either, rather than borrowing today's build.
Orchestrator tools record their own outcome (`ok`, `error_result` for `ok:false`,
`returned` with no flag, or `threw`, which emits `tool.failed`), and tool span status
follows it. `tool.completed` rows from before outcomes were recorded stay `Unset`.

Live operations carry W3C trace context recorded when they start (`src/trace_context.ts`).
The front door mints each Voice Call's context into `voice_calls.trace_id`/`span_id` and
hands it to the Durable Object as a `traceparent` header. Model requests and Orchestrator
tools are child spans of that call context, snapshotted at start. Each Prompt Turn is its
own trace, and it records the initiating call as a link, not a parent. Its end row is
journaled under whichever call observed it; the traces export for the starting call
looks recorded spans' ends up across calls by `span_id` (indexed; beyond 900 open
spans or 1,000 rows per lookup, `x-dogwalk-truncated` is set). Between calls, a tool or
ACP request that completes is journaled under the scope captured when it started. The turn's context is persisted with its Managed Session: if eviction loses the
turn, the reload records `acp.turn.interrupted`, which names the span but never
completes it, since the actual end was not observed.
Each ACP request is a span whose parent is its Prompt Turn (`session/prompt`) or the call;
the response row names the request's span. Rows record `trace_id`, `span_id`,
`parent_span_id`, and for turns `link_trace_id`/`link_span_id`; the export uses those
and matches recorded starts to ends by span ID, marking spans
`dogwalk.context=recorded_at_start`. Older rows and calls keep derived IDs. Apply
`migrations/2026-11-10-voice-call-trace.sql` remotely before deploying this, and to any
existing local D1 state (or delete `.wrangler/state/v3/d1`). Attributes come from a server-side allowlist: content,
Aliases, error strings, and thought tails are dropped and counted in
`droppedAttributesCount`, whatever the page's Show content setting.

Each Orchestrator model request sends its own span as `traceparent` (no `tracestate` or
`baggage`) and its `request_id` as `X-Client-Request-Id`. OpenAI documents the client ID
for support correlation; neither header makes a provider continue the trace or return spans.
The journal records metadata only: the requested model, endpoint host and port (never the
path or key), and reasoning effort on `model.started`; the provider's `x-request-id`
(dropped unless a plain identifier of at most 128 characters) on `model.headers`; the
response `id`, served `model`, and input/output token counts on `model.completed`; and
`error_type` on `model.failed`.

Each ACP request Dogwalk sends carries its own span (the one on its `acp.sent` row) in
`params._meta.traceparent`, merged into any existing `_meta`; the ACP extensibility spec
reserves that key, and upgrade headers cannot name individual requests. No `tracestate`,
`baggage`, credentials, or content go in `_meta`. Notifications (`session/cancel`) and
responses to Agent-initiated requests carry none: they are not Dogwalk spans. The Agent
Gateway now proxies OpenCode's native API instead: it forwards a request's `traceparent`
header upstream and logs a metadata-only `agent_trace_context` line
(`SANDBOX_AGENT_GATEWAY.md`). OpenCode 2.2.6 accepts the key, but its ACP layer does not read it,
and nothing here gives the Sandbox an OTLP endpoint, so ACP spans end at the request/response
boundary.

Model request and Orchestrator tool spans follow the Development GenAI semantic conventions
pinned at `open-telemetry/semantic-conventions-genai@e6658f14c9d9ea0760825f029cb82e7673f48fab`
(2026-11-06; `src/otlp.ts` lists every adopted attribute). Model spans are named
`chat {model}` with `gen_ai.request.model`, `gen_ai.response.*`, `gen_ai.usage.*`,
`server.address`/`server.port`, and `error.type`; `gen_ai.provider.name` is `openai` only
when the recorded host is `api.openai.com` or a subdomain of it, and is omitted for any other
`ORCHESTRATOR_API_BASE` rather than guessed. Tool spans are `execute_tool {name}` with
`gen_ai.tool.name`, `gen_ai.tool.call.id`, and `gen_ai.tool.type=function`. Content
attributes (`gen_ai.input.messages` and the like) are Opt-In and never exported. Model rows
written before this change keep the `orchestrator.model_request` name and no GenAI
attributes; usage everywhere is now `gen_ai.usage.*`. Because the conventions are
Development, moving the pin is a deliberate review, never tracking `main`.

`uv run --script otlp_send.py CA...` fetches both and POSTs them unchanged to an
OTLP/HTTP receiver (default `http://localhost:4318`), honouring partial success and
retrying 429/502/503/504. `--file DIR` sends synthetic fixtures written by
`node --experimental-strip-types cf_worker/otlp_test.ts DIR`, which also checks the
projection's provenance, matching, and redaction rules. A stock `otelcol-contrib`
with the `debug` exporter is enough to verify ingestion; no Collector is deployed.
For a browsable waterfall, run a stock Jaeger v2 binary (it listens on `localhost:4318`
and serves its UI on `localhost:16686`) and send with `--signals traces`, since Jaeger
accepts traces but not logs. Jaeger 2.23.0 rendered the fixture's call and Prompt Turn
traces, with every parent resolved and the turn linked to its call.

Browser regression checks use synthetic events and mocked API requests only:
`uv run --script cf_worker/operator_timing_test.py` (requires local Google Chrome).
They cover incremental pagination, timing spans, packet-noise reduction, safe
rendering of metadata, pause/resume, caller selection, and authentication failure.

`uv run --script playtest.py --only timing --full` prints the latest call's detailed
timeline. All newly written activity/audit details carry `ts_ms` (server Unix
milliseconds); the SQL `ts` column remains Unix seconds. Historical timestamps
cannot be made more precise. The stats report uses millisecond timestamps for
handoff-to-say acceptance, which is not time-to-audible-response.

The authenticated `/admin/api/calls?verbose=1&timing=1` includes `voice.timing`
rows, hidden from the ordinary diagnostic tree and the Voice Agent's activity
summary. They record sideband receipt and message-chain wait (`queue_ms`), transcript
delta character counts and provider media offsets, handoff preparation, model
request/headers/completion/failure, tool start/end, ACP send/receipt, and actual
sideband sends versus appends held behind menus or fixtures. Every sideband command
carries an `event_id` (`<kind>-<n>`, such as `commentary-12`); acks and errors that
echo it as `client_event_id` are recorded with the command's type and delegation ID,
and the provider's `start_ms`/`end_ms` on an append ack place that say or brief on the
media clock. An error naming a command is recorded as `voice.live.command.rejected`
(or `voice.fixture.rejected`), not as a call-level `voice.live.error`. Server events
replayed on attach are dropped by `event_id` (`live.replayed`), and a delegation
repeated under a new one is one handoff. `session.usage.updated` is recorded as
`voice.live.usage` (cumulative `seconds`, context `usage_ratio`) for observation only.
Request IDs, tool-call IDs, delegation IDs, and voice-session IDs support joins. `clock_id` and `seq`
identify local observation order across Durable Object resets; database insertion
order is not observation order because timing rows are batched.

Timing rows may retain bounded, allowlisted content at conversation and ACP
boundaries. Arbitrary tool argument/result dumps, private reasoning chunks, and
audio payloads are excluded. The compact view adaptively fuses text deltas into
observed bursts by stream identity and cadence, with explicit lifecycle ends;
these are presentation segments, not guaranteed speech turns or VAD silence.
Raw deltas and observation timestamps remain available independently.
They flush off the voice message chain every second or 50 observations, and at
normal voice cleanup. This is best-effort telemetry: an abrupt reset can lose
the pending batch, and failed writes are logged rather than delaying speech.
Millisecond timestamp units do not imply millisecond measurement accuracy.
Provider `start_ms`, `end_ms`, and `offset_ms` belong to the voice session's media
clock, not the server's Unix clock. Output transcript receipt is not audio playout;
`fixture.playing` means the provider accepted a fixture and `fixture.played` that its
mixer drained, neither arrival at the telephone. No full-call audio is retained by this instrumentation.

The Twilio incoming number must send status callbacks to:

```text
https://dogwalk.tools/voice/status
```

Use `POST`. Terminal callbacks close live-call cards; a five-minute activity
window is the fallback for missed callbacks.

The Worker also supports Cloudflare Access JWT verification through
`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`. Those variables remain empty until a
path-scoped Access application is configured for `/admin` and `/admin/*`.
