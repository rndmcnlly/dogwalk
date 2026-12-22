import assert from "node:assert/strict";
import test from "node:test";
import {build} from "esbuild";

const bundle = await build({
  entryPoints:["src/voice_session.ts"], bundle:true, write:false, platform:"node", format:"esm",
  loader:{".md":"text",".pcm":"binary",".html":"text",".txt":"text"},
});
const {VoiceSession, ORCHESTRATOR_TOOLS} = await import("data:text/javascript;base64," +
  Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

function fixture(t) {
  const storage = new Map(), requests = [];
  const voice = new VoiceSession({blockConcurrencyWhile(){}, storage}, {DAYTONA_API_BASE:"https://host.invalid"});
  Object.assign(voice, {
    liveAttached:true, liveSessionId:"voice", callSid:"call", sandboxCallSid:"call",
    sandboxId:"box", attachedSandboxId:"box", providerState:"running",
    currentAssignment:async id => id === "box", activeIdentity:async()=>true,
    agentFetch:async()=>({data:{}}), timing(){}, async record(){}, async orchestratorEvent(){},
  });
  t.mock.method(globalThis,"fetch",async (url, init)=>{
    requests.push(`${init.method ?? "GET"} ${new URL(url).pathname}`);
    if (voice.offline) throw Error("private provider detail");
    return Response.json({status:voice.providerState});
  });
  const tool = (name, args={})=>voice.executeOrchestratorToolInner({name,arguments:JSON.stringify(args)},voice.callerTurn);
  const change = (action,confirmed=true)=>tool("control_sandbox",{action,confirmed});
  async function confirm(action, reply="Yes.", question) {
    const first = await change(action,false);
    assert.match(first.question,/price is unknown/i);
    voice.heard.push({role:"voice",text:question ?? first.question,startMs:1},{role:"caller",text:reply,startMs:2});
    await voice.receiveDelegation(`d${voice.callerTurn}`,3);
    return change(action);
  }
  return {voice,storage,requests,tool,change,confirm};
}

test("hosting reads stay independent of projection, connection and activation",async t=>{
  const {voice,requests,tool} = fixture(t);
  voice.sandboxId = null;
  assert.equal((await tool("inspect_sandbox")).status,"unassigned");
  assert.deepEqual(requests,[]);
  voice.sandboxId = "box";
  for (const status of ["running","pausing","paused","stopped"]) {
    voice.providerState = status;
    const read = await tool("inspect_sandbox");
    assert.equal(read.agent_connected,false);
    assert.equal(read.status,status);
    assert.equal(read.hosting_usd,null);
  }
  voice.offline = true;
  assert.equal((await tool("inspect_sandbox")).status,"unknown");
  assert.deepEqual(requests,Array(5).fill("GET /sandboxes/box"));
  assert.match(ORCHESTRATOR_TOOLS.find(t=>t.name==="current_call_cost").description,/standalone inference/);
});

for (const action of ["pause","stop"]) test(`${action} needs readback and fresh yes; remains asleep after use`,async t=>{
  const {voice,requests,confirm,change} = fixture(t);
  assert.equal((await change(action)).ok,false);
  assert.equal((await confirm(action,"No.")).ok,false);
  assert.equal((await confirm(action,"Yes.","Keep talking?")).ok,false);
  assert.deepEqual(requests,[]);
  voice.agentReady=true;
  voice.agentEvents={readyState:WebSocket.OPEN,close(){}};
  assert.equal((await confirm(action)).requested,action);
  assert.equal(voice.agentReady,false);
  assert.equal(voice.sandboxCallSid,null);
  await voice.maintainSandbox();
  assert.deepEqual(requests,["GET /sandboxes/box",`POST /sandboxes/box/${action}`]);
});

test("sleep fails closed for pending work, co-present work, unknown activity and held credentials",async t=>{
  const {voice,requests,confirm,change,storage} = fixture(t);
  voice.sessions.set("local",{turnState:"in_progress"});
  assert.match((await change("stop")).error,/active/);
  voice.sessions.clear();
  for (const data of [{other:{type:"running"}},null,[]]) {
    voice.agentFetch = async()=>({data});
    assert.match((await confirm("pause")).error,/idle/);
  }
  voice.agentFetch = async()=>({data:{}});
  storage.set("signed_links",[{expiresAt:Date.now()+60000}]);
  assert.match((await confirm("stop")).error,/access/);
  assert.ok(requests.every(r=>r.startsWith("GET ")));
});

test("start and resume use existing activation and await the connection",async t=>{
  const {voice,confirm} = fixture(t);
  let starts = 0;
  voice.activateSandbox = async()=>{starts++; voice.sandboxCallSid=voice.callSid;};
  voice.ensureAgent = ()=>{};
  assert.match((await confirm("start")).status,/requested/);
  assert.equal(starts,1);
  assert.ok(voice.agentAwaited);
});

test("stale requests and assignment changes cannot stop the Sandbox",async t=>{
  const {voice,requests,confirm} = fixture(t);
  voice.agentFetch = async()=>{voice.callerTurn++; return {data:{}};};
  assert.match((await confirm("stop")).error,/superseded/);
  voice.agentFetch = async()=>{voice.currentAssignment=async()=>false; return {data:{}};};
  assert.match((await confirm("stop")).error,/changed/);
  assert.ok(requests.every(r=>r.startsWith("GET ")));
});

test("a lost stop response neither retries nor claims completion",async t=>{
  const {voice,requests,confirm} = fixture(t);
  voice.agentFetch = async()=>{voice.offline=true; return {data:{}};};
  const result = await confirm("stop");
  assert.match(result.error,/outcome unknown/);
  assert.doesNotMatch(result.error,/private provider detail/);
  assert.equal(voice.sandboxCallSid,null);
  assert.deepEqual(requests,["GET /sandboxes/box","POST /sandboxes/box/stop"]);
});
