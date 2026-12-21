// Exercise actual VoiceSession methods without opening a provider connection.
// Run: node --test cf_worker/pairing_lifecycle_test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { ACCESS_COMPONENTS, boardElements, UPLOAD_LIMITS, uploadFolder } from "./src/board_images.ts";

const source = readFileSync(new URL("src/voice_session.ts", import.meta.url), "utf8");
import { build } from "esbuild";
import catalog from "./src/orchestrator_models.json" with {type:"json"};
import { orchestratorEndpoint } from "./src/orchestrator_adapter.ts";
test("Responses profiles select supported tools and preserve the prewarmed prefix", async () => {
  const {outputFiles} = await build({absWorkingDir:import.meta.dirname,entryPoints:["src/voice_session.ts"],
    bundle:true,write:false,format:"esm",loader:{".pcm":"binary",".md":"text"}});
  const {VoiceSession} = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
  const worker = Object.assign(Object.create(VoiceSession.prototype), {
    env:{}, pinnedMemory() { return [{role:"developer",content:"memory"}]; }
  });
  for (const [model,entry] of Object.entries(catalog.openai.models)) {
    worker.env = {ORCHESTRATOR_MODEL:model};
    const endpoint = orchestratorEndpoint(worker.env);
    assert(endpoint.features.has("websocket") && endpoint.features.has("prewarm"));
    const req = worker.orchestratorRequestBody([], {});
    assert.equal(req.model,model);
    const formats = req.tools.find(t=>t.name==="inspect_media").description;
    assert.match(formats,/PNG.*PDF/);
    assert.equal(formats.includes("WAV"),!!entry.features?.includes("audio"));
    assert.equal(formats.includes("MP4"),!!entry.features?.includes("video"));
    if (!entry.features?.includes("audio")) await assert.rejects(worker.inspectMedia("a.wav",0),/cannot inspect audio/);
  }
  assert.throws(()=>orchestratorEndpoint({ORCHESTRATOR_MODEL:"unknown"}), /Unsupported/);
  worker.env = {ORCHESTRATOR_API_BASE:"https://example.org/v1", ORCHESTRATOR_MODEL:catalog.defaultModel};
  const portable = worker.orchestratorRequestBody([{type:"reasoning",encrypted_content:"private"}],{});
  assert(!portable.tools.some(t=>t.name==="inspect_media"));
  assert.deepEqual(portable.input,[{role:"developer",content:"memory"}]);
  assert(!portable.instructions.includes("inspect_media"));
  assert(!portable.include && !portable.reasoning && !portable.prompt_cache_options);
  worker.env = {};
  const history = [{role:"user", content:"first"}];
  const body = worker.orchestratorRequestBody(history, {}, "activity 1");
  assert.equal(body.model, catalog.defaultModel);
  assert.equal(body.reasoning.effort, catalog.defaultEffort);
  assert(!("context" in body.reasoning));
  assert.equal(body.store, false);
  assert(body.include.includes("reasoning.encrypted_content"));
  assert(!("instructions" in body));
  assert.equal(body.input[0].role, "developer");
  assert.match(body.input[0].content[0].text, /Orchestrator/);
  assert.equal(body.input[0].content[0].prompt_cache_breakpoint.mode, "explicit");
  const warm = worker.orchestratorRequestBody([], {prompt_cache_options:{prewarm:true}});
  assert.equal(warm.prompt_cache_options.prewarm, true);
  assert.equal(warm.prompt_cache_options.mode, "explicit");
  assert.equal(warm.store, false);
  assert.deepEqual(warm.input,body.input.slice(0,1));
  assert.deepEqual(warm.tools,body.tools);
  assert(!("prewarm" in body.prompt_cache_options));
  assert.equal(body.input[1].content, "memory");
  assert.equal(body.input[2].content[0].prompt_cache_breakpoint.mode, "explicit");
  assert.equal(body.input.at(-1).role, "user");
  assert.equal(body.input.at(-1).content, "activity 1");
  history.push({type:"function_call", call_id:"c"}, {type:"function_call_output", call_id:"c", output:"result"});
  const next = worker.orchestratorRequestBody(history, {prompt_cache_options:{comparison_response_id:"prev"}}, "activity 2");
  assert.deepEqual(next.input.slice(0,3), body.input.slice(0,3));
  assert.equal(next.prompt_cache_options.mode, "explicit");
  assert.equal(next.prompt_cache_options.comparison_response_id, "prev");
  assert.equal(next.input.at(-2).output[0].prompt_cache_breakpoint.mode, "explicit");
  assert.equal(next.input.at(-1).content, "activity 2");
  assert.equal(history[0].content, "first");
  assert.equal(history[2].output, "result");
  const parallel = Array.from({length: 5}, (_, i) => ({type:"function_call", call_id:`p${i}`}));
  const batch = worker.orchestratorRequestBody([...history, ...parallel,
    ...parallel.map(({call_id}) => ({type:"function_call_output", call_id, output:"ok"}))], {}, "activity 3");
  assert.deepEqual(batch.input.slice(0,5), next.input.slice(0,5));
  assert.equal(batch.input.at(-3).output, "ok");
  assert.equal(batch.input.at(-2).output[0].prompt_cache_breakpoint.mode, "explicit");
  for (let i=0; i<6; i++) history.push({role:"user", content:`turn ${i}`});
  const writer = worker.orchestratorRequestBody([...history,{role:"developer",content:"write"}], {tool_choice:"none"});
  assert.equal(JSON.stringify(writer).match(/prompt_cache_breakpoint/g).length, 4);
  assert.equal(writer.input.at(-1).content, "write");
  assert.equal(writer.input.at(-2).content[0].text, "turn 5");
});
const methods = ["pairRequest", "resolvePairingClaim", "cleanupVoice", "endPairingTimers", "grantAccess", "workspacePath", "revokeNumber", "stopAuditor"].map((name) => {
  const start = source.search(new RegExp("  private (?:async )?" + name + "\\("));
  const end = source.indexOf("\n  private ", start + 1);
  assert.ok(start >= 0 && end > start, name);
  return source.slice(start, end);
});
const code = stripTypeScriptTypes(`globalThis.Harness = class Harness { ${methods.join("\n")}\n};`);

function harness(hash = async () => "ticket-hash", failDelete = false, fetch = null) {
  const pending = [], warnings = [], cleared = [], events = [];
  const context = vm.createContext({
    Response, Date, fetch, WebSocket: { OPEN: 1 }, normalizeDisplayName: (input) => input.trim().toLowerCase(),
    ACCESS_COMPONENTS, UPLOAD_LIMITS, uploadFolder, GATEWAY_PORT: 8765, isTakeoverPort: (port) => port === 7681 || port === 6080, DAEMON_PORTS: [2280, 2281, 22220], WORKSPACE_ROOT: "/home/daytona", errorMessage: (error) => error.message,
    newBrowserSecret: () => "ticket-secret", sha256Hex: hash,
    setTimeout: () => 7, clearTimeout: (id) => cleared.push(id),
    summarizeLevels: () => ({}), newLevels: () => ({}), lastWords: () => [],
    console: { warn: (message) => warnings.push(message) },
  });
  vm.runInContext(code, context);
  const session = new context.Harness();
  let closed = false, saved = false;
  const stored = new Map();
  Object.assign(session, {
    web: {clear() {}}, callWatches: {reset() {}},
    pairing: { codeHash: "code-hash", expiresAt: Date.now() + 90_000, display: "main", unclaimedTimer: 3, claim: null },
    liveAttached: true, liveSessionId: "live-1", identityHash: "identity", callSid: "call-1",
    live: { readyState: 1, close: () => { closed = true; } },
    inputLevels: { open: {} }, transcript: [],
    env: { DB: { prepare: () => ({ bind: () => ({ run: async () => {
      if (failDelete) throw new Error("simulated D1 outage");
    } }) }) } },
    state: {
      waitUntil: (promise) => pending.push(promise),
      storage: { put: async (key, value) => stored.set(key, value), delete: async (key) => stored.delete(key), get: async (key) => stored.get(key) },
    },
    endMenu() {}, record: async () => {}, flushTiming: async () => {}, sendLive() {},
    saveTranscript: async () => { saved = true; }, orchestratorEvent: async (line) => { events.push(line); }, writeNextGreeting: async () => {},
    closeOutContext: async () => {}, pairedBrowsers: async () => stored.get("paired_browsers") ?? [], scheduleAlarm: async () => {},
  });
  return { session, pending, warnings, cleared, stored, events, get closed() { return closed; }, get saved() { return saved; } };
}
const request = () => new Request("https://voice-session/pair/claim", { method: "POST", headers: { "x-dogwalk-code-hash": "code-hash" } });

test("loss of the last vouch closes live browser and voice, and retries a refused provider hangup after eviction", async () => {
  const calls = [];
  const h = harness(undefined, false, async url => {
    calls.push(url);
    return new Response(null, { status: calls.length === 1 ? 503 : 204 });
  });
  h.session.state.storage.transaction = callback => callback(h.session.state.storage);
  h.stored.set("paired_browsers", [{ secretHash: "old" }]);
  const closed = [];
  h.session.state.getWebSockets = () => [{ close: () => closed.push("browser") }];
  h.session.closeAgent = () => closed.push("agent");
  h.session.queueGrantRevocations = async () => closed.push("grants");
  assert.equal((await h.session.revokeNumber()).status, 503);
  assert.equal(h.session.liveAttached, false);
  assert(h.closed && h.stored.get("revoked") && !h.stored.has("paired_browsers"));
  assert.deepEqual(closed, ["agent", "browser", "grants"]);
  h.session.liveSessionId = null; // Durable storage alone must suffice.
  assert.equal((await h.session.revokeNumber()).status, 204);
  assert.equal(calls.length, 2);
  assert.equal(calls[0], calls[1]);
  assert(calls[1].endsWith("/live-1/hangup"));
  assert(!h.stored.has("active_live_session"));
});

test("disconnect during the secret hash cannot install a stale waiting claim", async () => {
  let completeHash;
  const h = harness(() => new Promise((resolve) => { completeHash = resolve; }));
  const claiming = h.session.pairRequest(request(), "/pair/claim");
  await h.session.cleanupVoice("disconnect");
  completeHash("ticket-hash");
  assert.equal((await claiming).status, 404);
  assert.equal(h.session.pairing.claim, null);
  assert.equal(h.closed, true);
  await Promise.all(h.pending);
});

test("disconnect expires an installed claim, even when D1 deletion fails", async () => {
  const h = harness(undefined, true);
  assert.equal((await h.session.pairRequest(request(), "/pair/claim")).status, 200);
  assert.equal(h.session.pairing.claim.state, "waiting");
  await h.session.cleanupVoice("disconnect");
  await Promise.all(h.pending);
  assert.equal(h.session.pairing.claim.state, "expired");
  assert.equal(h.session.pairing.codeHash, "");
  assert.equal(h.session.pairing.expiresAt, 0);
  assert.equal(h.closed, true);
  assert.equal(h.saved, true);
  assert.equal(h.session.cleaningUpVoice, false);
  assert.equal(h.stored.get("last_call").reason, "disconnect");
  assert.equal(h.warnings.length, 1);
});

test("disconnect preserves an accepted browser's uncollected credential", async () => {
  const h = harness();
  h.session.pairing.claim = { state: "accepted", token: "accepted-credential" };
  await h.session.cleanupVoice("disconnect");
  await Promise.all(h.pending);
  assert.equal(h.session.pairing.claim.state, "accepted");
  assert.equal(h.session.pairing.claim.token, "accepted-credential");
});

const claimRequest = () => new Request("https://voice-session/pair/claim", {
  method: "POST", headers: { "x-dogwalk-code-hash": "code-hash", "x-dogwalk-browser": "Chrome on a Mac", "x-dogwalk-place": "near Santa Cruz" },
});

test("a claim wakes the Orchestrator with pairing_claimed and waits without a timer", async () => {
  const h = harness();
  assert.equal((await h.session.pairRequest(claimRequest(), "/pair/claim")).status, 200);
  assert.deepEqual(h.events, ['[harness event] pairing_claimed: {"device":"Chrome on a Mac","place":"near Santa Cruz","display":"main"}']);
  assert.equal(h.session.pairing.claim.state, "waiting");
  assert.equal("timer" in h.session.pairing.claim, false);
});

test("accept_browser joins the claiming browser to a Display, honoring a spoken override", async () => {
  const h = harness();
  h.stored.set("paired_browsers", [{ secretHash: "old", display: "slides" }]);
  await h.session.pairRequest(claimRequest(), "/pair/claim");
  const result = plain(await h.session.resolvePairingClaim("accepted", " Slides "));
  assert.deepEqual(result, { ok: true, outcome: "accepted", display: "slides", mirrors_existing_display: true, device: "Chrome on a Mac" });
  assert.equal(h.session.pairing.claim.state, "accepted");
  assert.equal(h.session.pairing.claim.token, "identity.ticket-secret");
  assert.equal(h.session.pairing.codeHash, "");
  assert.deepEqual(h.stored.get("paired_browsers").map((item) => item.display), ["slides", "slides"]);
  await assert.rejects(h.session.resolvePairingClaim("accepted"), /no browser is waiting to pair/);
});

test("accept_browser without an override keeps pair_browser's Display", async () => {
  const h = harness();
  await h.session.pairRequest(claimRequest(), "/pair/claim");
  const result = plain(await h.session.resolvePairingClaim("accepted", "  "));
  assert.equal(result.display, "main");
  assert.equal(result.mirrors_existing_display, false);
});

test("refuse_browser spends the code and pairs nothing; with no claim both tools throw", async () => {
  const h = harness();
  await assert.rejects(h.session.resolvePairingClaim("refused"), /no browser is waiting to pair/);
  await assert.rejects(h.session.resolvePairingClaim("accepted"), /no browser is waiting to pair/);
  await h.session.pairRequest(claimRequest(), "/pair/claim");
  assert.deepEqual(plain(await h.session.resolvePairingClaim("refused")), { ok: true, outcome: "refused", device: "Chrome on a Mac" });
  assert.equal(h.session.pairing.claim.state, "refused");
  assert.equal(h.session.pairing.claim.token, null);
  assert.equal(h.session.pairing.codeHash, "");
  assert.equal(h.stored.get("paired_browsers"), undefined);
});

const statusRequest = () => new Request("https://voice-session/pair/claim/status", { headers: { "x-dogwalk-secret": "ticket-secret" } });
const status = async (h) => plain(await (await h.session.pairRequest(statusRequest(), "/pair/claim/status")).json());

test("an accept in flight reads as waiting until its credential exists", async () => {
  const h = harness();
  await h.session.pairRequest(claimRequest(), "/pair/claim");
  let release;
  h.session.pairedBrowsers = () => new Promise((resolve) => { release = () => resolve([]); });
  const accepting = h.session.resolvePairingClaim("accepted");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await status(h), { state: "waiting" });
  await assert.rejects(h.session.resolvePairingClaim("accepted"), /no browser is waiting to pair/);
  release();
  assert.equal(plain(await accepting).outcome, "accepted");
  assert.deepEqual(await status(h), { state: "accepted", token: "identity.ticket-secret" });
});

test("a code replaced while accept_browser awaits stores no browser", async () => {
  const h = harness();
  await h.session.pairRequest(claimRequest(), "/pair/claim");
  const claim = h.session.pairing.claim;
  let release;
  h.session.pairedBrowsers = () => new Promise((resolve) => { release = () => resolve([]); });
  const accepting = h.session.resolvePairingClaim("accepted");
  await new Promise((resolve) => setImmediate(resolve));
  h.session.pairing = null;  // pair_browser replaced the code
  release();
  await assert.rejects(accepting, /ended before it was accepted/);
  assert.equal(h.stored.get("paired_browsers"), undefined);
  assert.equal(claim.state, "expired");
  assert.equal(claim.token, null);
});

// Access Grants (DOMAIN.md): drawing in a call is the authorization. Results cross back from the
// harness's realm, so they compare as plain JSON.
const plain = (value) => JSON.parse(JSON.stringify(value));
const ACCESS_BOARD = 'root = Stack([Preview(5173), Preview(8765), Preview(70000), Terminal(), Terminal("Build"), Desktop(), SshAccess(), Download("out/a.zip"), Download("../../etc/passwd"), Upload("talk-slides"), Upload("../etc"), Preview(5173)])';

test("a board drawn in a call grants its Access Elements for the minutes asked, on valid targets only", () => {
  const h = harness();
  const before = Date.now();
  const { access, refused } = plain(h.session.grantAccess(boardElements(ACCESS_BOARD), 90));
  assert.deepEqual(Object.keys(access), ["preview:5173", "terminal:", "desktop:", "ssh:", "download:out/a.zip", "upload:talk-slides"]);
  assert.deepEqual(access["upload:talk-slides"].upload, { limits: { file_bytes: 25_000_000, files: 20, bytes: 100_000_000 }, files: 0, bytes: 0, failures: 0 });
  for (const [key, grant] of Object.entries(access)) {
    assert.equal(`${grant.kind}:${grant.target}`, key);
    assert.ok(grant.expires_at >= before + 90 * 60_000 && grant.expires_at <= Date.now() + 90 * 60_000);
    assert.equal(grant.revoked, undefined);
  }
  // A Terminal has no name since provider-hosted terminals (#65): Terminal("Build") is the one Terminal.
  assert.deepEqual(refused.map((item) => item.key), ["preview:8765", "preview:70000", "download:../../etc/passwd", "upload:../etc"]);
  assert.match(refused[0].reason, /Agent Gateway/);
  assert.match(refused[1].reason, /port number/);
  assert.match(refused[2].reason, /under \/home\/daytona/);
  assert.match(refused[3].reason, /inside ~\/uploads/);
});

test("outside a call, nothing on a board is granted", () => {
  const h = harness();
  h.session.liveAttached = false;
  const { access, refused } = plain(h.session.grantAccess(boardElements(ACCESS_BOARD), 60));
  assert.deepEqual(access, {});
  assert.ok(refused.length >= 4 && refused.every((item) => /only while drawing in a call/.test(item.reason)));
});
