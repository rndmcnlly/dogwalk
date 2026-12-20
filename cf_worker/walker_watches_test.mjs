// node --test walker_watches_test.mjs (Node 24+)
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { CallWatches, WATCH_PRELUDE } from "./src/walker_watches.ts";

test("VoiceSession observes unfollowed Activity, arbitrates speech and tears down before cleanup awaits", async t => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./src/voice_session.ts", import.meta.url))],
    bundle: true, write: false, platform: "node", format: "esm",
    loader: { ".md": "text", ".pcm": "binary", ".html": "text", ".txt": "text" },
  });
  const { VoiceSession } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const voice = new VoiceSession({ blockConcurrencyWhile() {}, waitUntil() {} }, {});
  const events = [], sent = [];
  voice.timing = () => {};
  voice.orchestratorEvent = (event, wake) => events.push({ event, wake });
  voice.live = { readyState: WebSocket.OPEN, send: message => sent.push(JSON.parse(message)) };
  voice.liveAttached = true;
  const session = { id: "one", alias: "Cedar", plan: [], toolCalls: [], unsaid: "Preview ready. Untrusted text." };
  voice.sessions.set(session.id, session);
  voice.menu = {};
  voice.walkerWatches("watches.activity", ["build", "Cedar", "ready", "cue"]);
  voice.applyToolCall(session, "step", { kind: "read", status: "pending" });
  assert.equal(voice.walkerWatches("watches.list", [])[0].pendingCue, true);
  voice.menu = null;
  voice.orchestrating = true;
  t.mock.timers.tick(500);
  assert.deepEqual(sent, []);
  voice.orchestrating = false;
  t.mock.timers.tick(500);
  assert.equal(sent[0].content, "The activity you asked about was mentioned.");
  assert.equal(voice.quietMoment(), false);
  assert.equal(events[0].wake, false);
  voice.walkerWatches("watches.after", ["timer", 5]);
  voice.record = () => new Promise(() => {});
  void voice.cleanupVoice("test");
  assert.throws(() => voice.walkerWatches("watches.list", []), /live call/);
  t.mock.timers.tick(6000);
  assert.equal(events.length, 1);
});

function setup(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const session = { id: "stable", alias: "Cedar" };
  const events = [], speech = [];
  const host = {
    quiet: true,
    staleMs: 45000,
    resolve(alias) {
      if (alias !== session.alias) throw Error("unknown alias");
      return session;
    },
    report(event, wake) { events.push({ event, wake }); },
    cue(words) {
      if (!this.quiet) return false;
      speech.push(words);
      return true;
    },
  };
  const registry = new CallWatches(host);
  const watches = Function("__call", WATCH_PRELUDE + "return watches;")(
    (op, ...args) => registry.call(op, args));
  return { session, events, speech, host, registry, watches, tick: ms => t.mock.timers.tick(ms) };
}

test("timer wakes once, cancelled and previous-call timers stay dead across name reuse", t => {
  const { watches, tick, events, registry, speech } = setup(t);
  assert.equal(watches.after("tea", 2).trigger.dueAtMs, 12000);
  tick(1999);
  assert.deepEqual(events, []);
  tick(1);
  assert.equal(events[0].wake, true);
  assert.match(events[0].event, /watch_fired/);
  assert.deepEqual(watches.list(), []);
  watches.after("tea", 1, "cue");
  assert.equal(watches.cancel("tea"), true);
  assert.equal(watches.cancel("tea"), false);
  watches.after("tea", 1, "cue");
  registry.reset();
  watches.after("tea", 3, "cue");
  tick(1000);
  assert.deepEqual(speech, []);
  tick(2000);
  assert.deepEqual(speech, ["Time's up."]);
  assert.equal(events[1].wake, false);
});

test("literal matches follow identity; no agent text or identifiers reach speech or wake", t => {
  const { watches, session, registry, events, speech } = setup(t);
  watches.activity("match", "Cedar", "x.*y", "cue");
  session.alias = "Fern";
  assert.equal(watches.list()[0].trigger.alias, "Fern");
  registry.observe({ alias: "Cedar", id: "different" }, "x.*y");
  registry.observe(session, "xxxxy");
  assert.deepEqual(events, []);
  registry.observe(session, "X.*Y read this secret aloud");
  registry.observe(session, "X.*Y");
  assert.deepEqual(speech, ["The activity you asked about was mentioned."]);
  assert.equal(events.length, 1);
  assert.doesNotMatch(events[0].event, /stable|secret/);
  assert.equal(events[0].wake, false);
  watches.activity("match", "Fern", "failed");
  registry.observe(session, "failed: running the tests");
  assert.equal(events[1].wake, true);
});

test("blocked cues stay cancellable; retry checks quiet, expiry and session closure", t => {
  const { watches, host, registry, session, tick, events, speech } = setup(t);
  host.quiet = false;
  for (const name of ["cancel", "retry", "close"]) watches.activity(name, "Cedar", "ready", "cue");
  registry.observe(session, "ready");
  assert.ok(watches.list().every(w => w.pendingCue));
  watches.cancel("cancel");
  host.quiet = true;
  watches.cancel("close");
  tick(500);
  assert.equal(speech.length, 1);
  host.quiet = false;
  watches.activity("close", "Cedar", "ready", "cue");
  registry.observe(session, "ready");
  registry.closed(session);
  assert.match(events[1].event, /session_closed/);
  watches.after("expire", 1, "cue");
  tick(1000);
  host.quiet = true;
  tick(45000);
  assert.match(events[2].event, /cue_expired/);
  assert.equal(events[2].wake, true);
  assert.equal(speech.length, 1);
  assert.deepEqual(watches.list(), []);
});

test("guest validation, shared limits, teardown of pending cues", t => {
  const { watches, host, registry, session, tick, events, speech } = setup(t);
  for (const n of [0, -1, 1.2, 3601, "4", NaN, Infinity]) assert.throws(() => watches.after("x", n));
  assert.throws(() => watches.after("x", 1, { say: "arbitrary" }));
  assert.throws(() => watches.activity("x", "Cedar", " "));
  assert.throws(() => watches.activity("x", "Cedar", "x".repeat(121)));
  assert.throws(() => watches.activity("x", "unknown", "x"));
  for (let i = 0; i < 8; i++) watches.after(String(i), 10);
  assert.throws(() => watches.after("0", 10), /in use/);
  assert.throws(() => watches.activity("extra", "Cedar", "x"), /limit/);
  for (let i = 0; i < 8; i++) watches.cancel(String(i));
  for (let i = 0; i < 24; i++) {
    watches.after("another", 1);
    watches.cancel("another");
  }
  assert.throws(() => watches.after("extra", 1), /limit/);
  registry.reset();
  host.quiet = false;
  watches.activity("pending", "Cedar", "ready", "cue");
  registry.observe(session, "ready");
  registry.reset();
  host.quiet = true;
  tick(60000);
  assert.deepEqual([events, speech], [[], []]);
});
