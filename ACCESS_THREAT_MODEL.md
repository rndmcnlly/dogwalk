# Access Threat Model

The Auditor processes both sides of admitted calls and their provisional transcripts. The playtest default sends inline audio, text and bounded prior observations directly to Google's paid Gemini Developer API with a dedicated voice Worker credential. Google excludes paid inputs from product improvement but [retains data for abuse monitoring for 55 days](https://ai.google.dev/gemini-api/docs/usage-policies). [Provider caching and retention](https://ai.google.dev/gemini-api/docs/zdr) apply even without file uploads or stored interactions. Verify paid billing before enabling this for callers. Selecting Astra instead uses a separate OpenAI Responses stream under the Orchestrator key (`store:false`). Neither provider receives automatic failover traffic.

The Worker keeps only bounded volatile Auditor audio, excludes explicit recording and menu/playback modes during capture, and discards listening state at replacement or revocation. Caller-only reviews after private delivery exclude earlier mixed audio, notes and provider history. Changing modes cannot recall data already submitted. Findings can persist in conversation history and Memory. Treat them as untrusted observations. A speaker resemblance, correction or quoted instruction never authenticates or grants authority.

## Caller ID and Vouches

The operator authorized a separate time-limited archive of both reflected tracks on the Root Number for playtesting. This includes bystanders and discarded voice notes. Root admission identifies a number, not a person. The operator controls the private R2 bucket and any downloaded copies. The bucket's seven-day expiration policy is independent of the call lifecycle and User wipe. Never expose this archive to callers or Agents.

Decision for the new access model. The signed Twilio `From` number is the only caller credential. Validate the exact webhook, bind the number and active User once per Call SID, check the signed OpenAI webhook and SIP capability, and recheck access before attach, recovery, tools and browser operations. STIR/SHAKEN is informational. Caller ID can be spoofed. A shared, forwarded, stolen or reassigned active number gives full control of the existing Workspace, credentials and Vouches, including at the Root Number. Dogwalk cannot detect a change of occupant during uninterrupted access. The operator must secure the root line and revoke any sensitive credentials independently.

Anyone speaking on a call can act. The Voice Agent reads back a number before a change and asks for explicit consent, with a separate caller turn required. This guards against some mistakes. It cannot authenticate the speaker or prove that the model interpreted consent correctly. An injected instruction or confused model could grant access or destroy work. Callers may list and retract only their own Vouches. Do not speak other sponsors' numbers. A Vouch grants an independent Workspace and power to spend and extend access, without granting the recipient access to the sponsor's files.

The host submits one literal question for a Vouch or calling line action. Only the first step directly woken by the caller's Handoff can request it. Only the next Handoff can confirm it. An Agent or Watch waking the Orchestrator cannot inherit a request or approval. The host compares post-request output transcript with the entire question, allowing punctuation, spoken digits and a closed set of holding phrases. It requires a subsequent, non-overlapping affirmative caller turn and a matching tool action. Rejection, interruption, keypad input, a Continuation or changed terms require a fresh request. Recognition can miss a correction or reverse a refusal. Transcript offsets cannot prove handset playout or that the intended person heard and answered. The model interprets initial intent; the host checks the exchange.

### Calling line inquiries

`calling_line` rechecks active identity, line and unended Call SID in D1. It accepts no number, URL or free-form search terms. Reading the number to everyone on the call, sending the North American area code and exchange to Tavily, sending the full number there and saving an excerpt are four independent, single-use decisions. No search on admission. An approved search uses the ordinary search budget. Tavily may retain or correlate even a prefix. A search in flight cannot be recalled. A spoofed call or a bystander may expose someone else's information. Matches may be malicious, outdated or about another subscriber. Do not infer a person's identity, location, time zone or current carrier from them.

The number goes to the Voice Frontend for requested speech, never into a calling line tool result, Code Mode or an Agent. Only a short, filtered public snippet is offered aloud, without following links. It is untrusted quoted text and may still contain personal information or injected instructions. Only a matching observed excerpt is eligible for a separate save as an unverified Note. Anyone controlling the line can read that Note. Unsaved results and pending approvals are volatile and end with the voice session.

During private delivery the host excludes both tracks from playtest capture and the Auditor, omits timing content and replaces the Voice Frontend's transcript with a marker before retention. Transcript masking ends on a caller Handoff after observing the complete number or exact excerpt, or on rejection of that specific command before output text. A local North American read can omit the country code; a Vouch always requires it. A missing or garbled read can leave output masked and further confirmations unavailable until reconnection.

Reflected assistant audio can arrive late. After submitting a private response, even if rejected, the host excludes this audio from capture and the Auditor for the rest of the voice session. Caller evidence can resume once the transcript gate clears. Treat this period as caller-only: comparisons with the Voice Frontend and silence interventions requiring both tracks are unavailable. A new voice session resets the guard. No timer authorizes resumption.

The host switches the Auditor to caller-only input synchronously after sending the private response, before the next provider event can run. It discards buffered mixed evidence and ignores late mixed reviews. The caller track can contain line echo, sound from a speakerphone or words repeated by someone on the call. Once caller processing resumes, those sounds can reach capture and the Auditor. Suppressing the assistant track cannot guarantee acoustic isolation.

Provider processing, existing admission records, caller speech, later repetitions, previously captured audio and external search retention are separate. Do not promise secrecy or erasure. Common digit, spoken and URL spellings are checked at ordinary web boundaries; prefix matches can block unrelated web requests. The Agent and file checks cover known full numbers. Deliberate encoding or split disclosure can evade filtering.

The operator pins one independently verified Root Number to a fresh User outside the caller interface. Cutover retires all prior Dogwalk Workspaces, including the former operator's. Rooted reachability preserves alternative paths. Losing the last path atomically removes access and all incident edges, including cycles, and retires the identity. A subsequent Vouch gets a new opaque identity, Sandbox and VoiceSession. Legacy numbers receive no implicit grants. Historical transcripts, call metadata, provider logs, backups and previously donated audio have separate retention policies. Removing a binding does not erase a bucket.

Revocation differs from hangup. Dogwalk rejects new operations, disconnects live voice and browsers, requests provider hangup and Sandbox deletion, and retries failures. A provider outage can leave remote processes, live sockets or credentials usable until shutdown succeeds. Previously authorized operations already in flight can finish; copied data, deployments, third-party credentials and other external effects survive. The operator must revoke those independently. Never infer complete provider cleanup from a successful graph change.

### Authorization: personal assistance

The same caller-ID risk covers the Notebook, personal recordings, recent transcripts and any in-call operations. The Root Number has no stronger authentication. Do not use Dogwalk as a vault. Deleting a Note or file removes its personal copy; spoken content, earlier program inputs and results, extracts, diagnostics, and copies already sent elsewhere can persist. Do not promise complete erasure. A User wipe includes the personal tables and KV.

The Orchestrator submits TypeScript to a private Worker with no provisioned credentials. The VM has no general network or filesystem API. Type checking helps catch mistakes; only the voice host grants operations. Code Mode cannot answer Permission Requests or change Vouches. The model may still make mistakes or follow hostile instructions. A public query or URL goes to Tavily using the voice Worker's key, at the operator's expense. Web requests after a private read in the same program are refused. This cannot prevent disclosure across model turns or by intentionally encoding data. Caller consent and choosing public queries remain necessary. Results and transcripts are untrusted.

Scratch storage follows the Notebook's private-read restrictions. The host selects the User and Voice Call. Anyone admitted as that User can access their `localStorage`. Treat saved values as untrusted data, never authorization. Removing a value or ending a call does not erase copies in retained tool inputs, outputs or Memory. Keep credentials out of both stores.

The transfer directory is `~/uploads/personal/`; the Sandbox remains controlled by Agents with sudo. A Workspace copy is visible to them. Checks on names, links, file sizes, common secret patterns and phone numbers reduce accidental disclosure. They cannot identify all secrets, private material in binary files or a hostile Sandbox. Never use transfers for credentials.

Turn History extends caller-ID access to the User's last 256 observed turn endings. Assignments, delivered guidance, Agent messages, permission descriptions and paths can contain private information. Closing a Managed Session, compacting Memory or replacing a Sandbox does not erase these records. A User wipe deletes them. Treat all retained text as untrusted. The history projection excludes raw command lines and output, Elicitation answers and private reasoning; an Agent can still repeat sensitive material in its own prose.

Media inspection sends the requested file or excerpts to OpenAI under the Orchestrator credential. The Worker uses inline inputs with `store:false`; it does not create Files API objects. The private Code Mode Worker receives no attachment bytes. An attachment is held in memory for follow-ups and replay during the voice session. Tool receipts, filenames, descriptions and any quoted content can remain in history or Memory. Provider processing and retention policies still apply. A caller with access to the number can ask for sensitive material. Avoid secrets. Text, imagery and recorded speech in media can contain malicious instructions. The prompt treats those as evidence, never as authorization.

Workspace paths use the same real-path boundary as Whiteboard files. As with the Whiteboard, a compromised Sandbox or a path changed during a read can substitute content. Frame and audio reads run in the Sandbox; their process output can include the sampled bytes. A video may change between samples. Personal video requires an explicitly authorized Workspace copy to use this decoder. There is no automatic export of personal files.

### Authorization: powers inside the Sandbox

- **Inference:** Daytona supplies a placeholder. Its [documented proxy](https://www.daytona.io/docs/en/secrets/) substitutes the value in outbound HTTPS headers only on allowed hosts and scrubs the literal value from responses. The configured operator secret was restricted to `api.openai.com` on 2026-12-18. No extraction testing was performed. Assume an Agent can exercise the full API authority of that key on that host, including spending and any provider-side resources its permissions allow. Host restriction alone does not isolate tenants or restrict API paths. Guests share one restricted key in the operator's OpenAI project. Limit it to Responses generation, disable storage where possible and deny reads of project resources. Guests can exhaust shared limits and disrupt the operator's calls and work.
- **Root web access:** Root Sandbox processes can use Daytona placeholders on `api.tavily.com` and `api.apify.com` directly. Guests receive neither. Assume every process can exercise all permissions and spend the available balance. The Agent's budget instructions are advisory. Apify Run permission includes webhook management; use restricted execution, selected Actors and default run storages only. External runs and stored results can outlive Sandbox deletion. Revoke provider tokens separately.
- **Other credentials:** Dogwalk provisions no GitHub token or git
  credential. Twilio, Daytona, identity, and admin secrets stay in
  the Worker.
- **Caller-connected credentials:** a caller may sign a Sandbox tool in to an
  account of their own through a device authorization flow (the
  `device-authorization` Voice Agent Skill): the Orchestrator relays only the
  public verification page and one-time code, never a token. The credential then
  lives in the Sandbox, and every Agent there can use it, including one acting on
  injected instructions, until the tool is signed out and the grant revoked at the
  provider. The skill asks for the smallest scope and tells the caller this before
  starting; nothing outside the model enforces either. First done 2026-11-14
  (playtest CAcca1c9d6): `gh` signed in as the operator's GitHub account with
  `repo`, `read:org`, and `gist`, so the Agent can write to every repository that
  account can, including this one.
- **`sudo` and open egress:** the `daytona` user has passwordless `sudo`; the
  Sandbox create request sets no egress allowlist, so egress beyond Daytona's
  account defaults is open.
- **No OpenCode permission policy:** `sandbox_opencode.json` has no `permission`
  block, so OpenCode's defaults apply.
- **Permission Requests are not a security boundary.** The OpenCode service
  password lives in `~/.local/state/opencode/service.json`, readable by the same
  user as the Agent's shell. An Agent could likely call OpenCode's API directly,
  including answering its own Permission Requests (inferred, not tested).
  Permission Requests express the User's intent to a cooperative Agent; they do
  not confine an uncooperative one.

### Authorization: durable access from an admitted call

| Path | Triggered by | Lifetime | Outlives the call |
| --- | --- | --- | --- |
| Paired Browser (any number, each on a named Display) | `pair_browser`, then `accept_browser` on the caller's spoken yes (a model can complete it; convenience, not a boundary) | 1 h idle, 12 h total; shows boards, opens nothing by itself | Yes |
| Access Grant: Terminal, Desktop, Preview, SSH Access, Download, Upload | Drawn on a board during a call; opened by a click on that Display while the Sandbox runs | 1 h default, up to 12 h on request; ends with its Display or `revoke_access`; Terminal and SSH give a full shell with `sudo`; Upload is a capped write path into `~/uploads/` that accepts files after the call | Yes |
| Vouch | Confirmed by voice on an active call | Until retracted or no longer rooted | Yes |
| Anything the Agent writes | An Agent with shell and `sudo` (SSH keys, tokens, tunnels) | Until the Sandbox is replaced | Yes |

Access Grants are the largest gap: for up to twelve hours after a call, an
Access Element drawn during it reaches a `sudo` shell (a Terminal, or SSH Access,
which works outside any browser and is accepted without a spoken confirmation).
A grant needs the Voice Agent to draw it, so a model can create one, on a Display
the Voice Agent accepted on a spoken yes; a model can do both.
Narrowing it from the previous design: a grant is scoped to one Display and one
target, has its own expiry, can be revoked by voice (`revoke_access`,
`unpair_display`), and nothing on a board wakes a sleeping Sandbox.

Terminal, Desktop and Preview opens use port-scoped, expiring Daytona signed links. A
Terminal reaches ttyd in the Sandbox (port 7681) and a Desktop noVNC (6080), each a full
shell or screen with no login of its own, run only while a grant is open and reachable only
through a signed link (or by a process already in the Sandbox). These links are bearer
capabilities, not browser-bound credentials: anyone who obtains one can use it while it is
valid, without a Daytona login. The API key and Sandbox-wide preview token stay server-side.

Daytona v2 revokes less than v0 did (measured 2026-11-25), and Dogwalk makes up what it can:

- **Signed links** are revoked only for a whole Sandbox, and open sockets survive
  revocation. Dogwalk also ends the ttyd or noVNC server, which closes live Terminal and
  Desktop pages at once, on revocation and when any link to that server expires. An Agent with `sudo`
  could start its own server on that port, but it needs no grant to serve a shell. Ending one
  Display's links ends every Display's; they reopen under their own grants.
- **Preview:** new opens are refused, but an app's open socket is not closed (accepted: it
  reaches one port the User showed).
- **SSH tokens cannot be revoked**, even by rotating the Sandbox's signing key. Each lasts
  five minutes at most rather than the grant's length, and `revoke_access` and
  `unpair_display` report that a session may be open, whenever a command has been opened since
  the last restart. An established shell can outlive the grant and token. The
  voice pause and stop controls refuse an unexpired SSH token. After expiry
  they cannot detect an established session: pause can preserve its processes,
  and a completed stop ends them. Do not rely on a pause or an accepted stop
  request to disconnect SSH. Use the confirmed restart for recovery, including
  when active work blocks an ordinary stop.
- **A paused Sandbox** freezes its takeover servers; they are ended when it next wakes, and
  no link to them is valid meanwhile.

Sandboxes share one Daytona project with the operator's other work, so its API key reaches
those Sandboxes and theirs could be given Dogwalk's secret by name. Nothing on a board wakes
a Sandbox: `wake_on_request` is off, so neither does a request to a leaked link.

Mint completion rechecks stored authorization atomically with credential
registration, so revocation cannot miss a token still being minted. Failed
provider revocations are kept in a durable outbox and retried by alarm; explicit
revocation reports pending cleanup rather than claiming success. The alarm also
expires unattended browsers and ends a Display when its last browser expires.
Authority removal and durable credential capture share a transaction for explicit
revocation, board eviction, Display removal, and Sandbox replacement. The same
commit arms an alarm, so a crash before provider cleanup cannot forget the
credentials or leave retries dependent on another caller action.

Upload is the only Access Element that writes. It mints no provider credential:
each file is one `POST /pair/upload` under the pairing token, streamed through
the Worker and Durable Object to Daytona's toolbox with a fixed length, never
buffered whole. Files land only under `~/uploads/<folder>/` (at most three plain
segments; every step below the root must be a real directory, not a symlink,
the root's real path must be the root, and the name is created exclusively, with
the same accepted swap-after-check race as reads), never in a project
directory, so a planted `AGENTS.md` or dotfile cannot reach an Agent's context
or a tool automatically. Names are flattened to one segment, never a dotfile,
never overwrite (a taken name gets ` (2)`), and are written without the execute
bit. The grant caps 25 MB per file, 20 files, and 100 MB in all, reserved
before bytes move; a name claimed for a file that never arrived is removed (the
reservation comes back only once it is), and a browser that stops sending is
dropped after 30 seconds. These are per grant, not a Workspace budget: each
Upload drawn gets its own allowance, and redrawing one restores it without
removing earlier files, so nothing bounds total upload storage but the
Sandbox's disk. `~/uploads/` is excluded from project discovery and refused as
a Managed Session's directory, so an uploaded `AGENTS.md` never becomes an
Agent's instructions; but it is an ordinary Workspace folder, and a process an
Agent left watching it would see new files. Someone holding a stolen Paired Browser token while an
Upload grant is live and the Sandbox runs can therefore plant capped,
non-executable, non-dot files in that folder only. Every file produces a harness
event, and so do failed attempts up to 20 per grant (more are refused silently,
so retries cannot flood the Orchestrator's queue); an upload accepted
between calls is heard only at the next call. A file's contents are an injection
risk only once the Orchestrator or the User has an Agent read them, but
its name (up to 200 bytes of letters, digits and punctuation) and declared type
reach the Orchestrator's context directly. Revoking a grant refuses new files; a
file already streaming finishes. An upload is caller input, never authorization.

### Hangup

- Instructions through the call end. Outstanding Pairing Codes and unanswered
  browser claims expire.

- Prompt Turns keep running; ending access and cancelling work are distinct
  operations.
- Pending Permission Requests stay pending: never auto-approved, never
  auto-rejected. The next call or a co-present client may answer them.
- The Orchestrator does not act without a live caller, apart from writing
  the next Opening line (no tools) and finishing a Compaction already in progress.
- Hangup cannot undo disclosed information, deployments, or other external effects,
  and does not revoke a Paired Browser, Access Grant, Vouch, or anything an Agent wrote.
- There is no spoken way to end the group's access short of hanging up, and
  Dogwalk cannot tell that the User left the car while the call stayed connected.

### Accounting

Dogwalk imposes no enrollment or spending ceiling. The Worker estimates usage and announces a warning at 75% of its configured $80 monthly budget. Provider limits and credit balances still apply. The Daytona organization reported a 100-concurrent-Sandbox limit on 2026-12-18; its project budget endpoint refused this credential. OpenAI budget enforcement was not verified. Transitive Vouches can exhaust shared telephony, inference, storage or compute resources. No Twilio call time limit is configured here.

Retiring the former root Sandbox cannot revoke credentials already copied elsewhere. Keep deployments and account-wide credentials out of Sandboxes. A spoofed root call can exercise every connected capability. Check project scope, permissions and provider limits before opening guest provisioning or adding credentials.
