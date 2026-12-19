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
    permissions:new Map(), agentEventChain:Promise.resolve(), thoughts:new Map(), activity:new WeakMap(),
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
});
