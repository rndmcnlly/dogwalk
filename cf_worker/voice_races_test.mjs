// node --test cf_worker/voice_races_test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("./src/voice_session.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", loader: { ".pcm": "binary", ".md": "text" },
});
const { VoiceSession } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

function fixture() {
  const session = {id:"local", alias:"Maple", agentSessionId:"remote", sessionState:"ready", turnState:"idle"};
  const voice = Object.assign(Object.create(VoiceSession.prototype), {
    liveSessionId:"A", liveAttached:true, callerTurn:1, heard:[], activeIdentity:async () => true,
    requireAgent() {}, record: async () => {}, sessions:new Map([[session.id,session]]),
    permissions:new Map(), permissionRetries:new Map(), preparingPrompt:new WeakSet(), executionStarts:new Map(),
    agentEventChain:Promise.resolve(), thoughts:new Map(), activity:new WeakMap(), timing() {},
    notifications:[], async orchestratorEvent(text) { this.notifications.push(text); },
    endedExecutions:new Set(), notifyOnly:new WeakMap(), sent:[],
    async agentFetch(method,path) { this.sent.push([method,path]); return {}; },
  });
  return {voice,session};
}

for (const boundary of ["creation","persistence"]) {
  test(`withhold an obsolete prompt after ${boundary}`, async () => {
    const {voice,session} = fixture();
    voice.createManagedSession = async () => { voice.liveSessionId = "B"; };
    voice.persistSessions = async () => { voice.callerTurn++; };
    const result = await voice.executeOrchestratorToolInner({
      name:"begin_prompt_turn", arguments:JSON.stringify({alias:"Maple", prompt:"Old request",
        create_in:boundary === "creation" ? "." : null, feedback:"summarize"}),
    },1);
    assert.match(result.error,/superseded/);
    assert.deepEqual(voice.sent,[]);
    assert.equal(voice.sessions.get(session.id),session);
    assert.equal(session.turnState,boundary === "creation" ? "idle" : "failed");
  });
}

test("lost interrupt response restores only permissions still held by the Agent", async () => {
  const {voice,session} = fixture();
  const withdrawn = ["answered","waiting"].map(requestId => ({sessionId:session.id,requestId}));
  voice.agentFetch = async () => ({data:[{id:"waiting"}]});
  await voice.reconcileWithdrawn(session,withdrawn);
  assert.deepEqual([...voice.permissions.values()],[withdrawn[1]]);
  assert.match(voice.notifications[0],/permission_no_longer_pending/);
});

test("a client starting work during persistence keeps its own observed turn", async () => {
  const {voice,session} = fixture();
  voice.persistSessions = async () => {
    voice.persistSessions = async () => {};
    voice.callerTurn++;
    await voice.handleAgentEvent({type:"session.execution.started",data:{sessionID:"remote"}},123,"socket");
  };
  const result = await voice.executeOrchestratorToolInner({
    name:"begin_prompt_turn", arguments:JSON.stringify({alias:"Maple",prompt:"Old request"}),
  },1);
  assert.match(result.error,/superseded/);
  assert.deepEqual(voice.sent,[]);
  assert.equal(session.turnState,"in_progress");
  assert.equal(session.turnStartedAt,123);
  assert.match(voice.notifications[0],/turn_started_elsewhere/);
});

test("a failed list keeps permission recovery pending until a verified retry", async () => {
  const {voice,session} = fixture();
  const p = {sessionId:session.id,requestId:"waiting"};
  voice.agentFetch = async () => { throw new Error("offline"); };
  await voice.reconcileWithdrawn(session,[p]);
  assert.equal(voice.permissions.size,0);
  assert.equal(voice.permissionRetries.size,1);
  voice.agentFetch = async () => ({data:[{id:"waiting"}]});
  await voice.retryPermissions(session);
  assert.equal(voice.permissions.get("waiting"),p);
  assert.equal(voice.permissionRetries.size,0);
});

test("unattended permission read cannot clear a later withdrawal; catch-up reports absence", async () => {
  const {voice,session} = fixture();
  const p = {sessionId:session.id,requestId:"waiting",title:"run tests"};
  voice.agentFetch = async () => ({data:[]});
  const stale = voice.syncPermissions(session);
  voice.permissionRetries.set(session,[p]);
  await stale;
  assert.deepEqual(voice.permissionRetries.get(session),[p]);
  assert.equal(voice.notifications.length,0);
  await voice.syncPermissions(session);
  assert.equal(voice.permissionRetries.size,0);
  assert.match(voice.notifications[0],/permission_no_longer_pending.*run tests/);
});

test("unattended listing runs before the replies received while it waits", async () => {
  const {voice,session} = fixture();
  voice.agentFetch = async () => {
    voice.agentEventChain = voice.agentEventChain.then(() => voice.permissionResolvedElsewhere({requestID:"new"}));
    return {data:[{id:"new",sessionID:"remote"}]};
  };
  voice.noteSinceGreeting = async () => {};
  await voice.queuePermissionSync(session);
  await voice.agentEventChain;
  assert.equal(voice.permissions.size,0);
  assert.match(voice.notifications.at(-1),/permission_resolved/);
});
