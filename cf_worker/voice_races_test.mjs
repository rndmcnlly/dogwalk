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

test("prewarm, incremental Handoff, lost stream after a tool, HTTP replay and new socket", async t => {
  const {voice} = fixture();
  const frames = [], posts = [], actions = [], records = [];
  let warming;
  Object.assign(voice,{
    env:{ORCHESTRATOR_API_KEY:"fake"}, state:{waitUntil(p){warming=p},storage:{async put(){}}},
    sessions:new Map(), memory:{text:"private"}, orchestratorContext:[], orchestratorWake:true,
    orchestratorQueue:["[handoff one]\nCaller: Save a note"], trimOrchestratorContext:async()=>{},
    record:async (event,detail)=>records.push({event,detail}),
    async executeOrchestratorTool(call){actions.push(call.name);return {ok:true,id:"saved"}},
  });
  const tool={type:"function_call",name:"execute",call_id:"first",arguments:"{}"};
  class Socket extends EventTarget {
    readyState=WebSocket.OPEN;
    accept(){}
    close(){this.readyState=WebSocket.CLOSED}
    send(text){
      frames.push(JSON.parse(text));
      if(frames.length===3){
        this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({type:"response.output_item.done",item:tool})}));
        this.dispatchEvent(new Event("close"));
        return;
      }
      const response={id:"resp_"+frames.length,status:"completed",output:frames.length===2?[tool]:[]};
      this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({type:"response.completed",response})}));
    }
  }
  t.mock.method(globalThis,"fetch",async (_,init)=>{
    if(init.headers.Upgrade)return {webSocket:new Socket()};
    posts.push(JSON.parse(init.body));
    return Response.json({id:"http",output:[]});
  });
  voice.prewarmOrchestrator("call","A");
  voice.prewarmOrchestrator("call","A");
  await warming;
  assert.equal(records[0].event,"orchestrator.prewarm");
  await voice.runOrchestrator();
  assert.deepEqual(actions,["execute"]);
  assert.equal(frames.length,3);
  assert.equal(frames[0].prompt_cache_options.prewarm,true);
  assert.equal(frames[0].input.length,1);
  assert.equal(frames[1].previous_response_id,"resp_1");
  assert.equal(frames[1].input[0].content,"[memory] private");
  assert.equal(frames[2].previous_response_id,"resp_2");
  assert.equal(frames[2].input.length,1);
  assert.equal(posts.length,1);
  assert.deepEqual(posts[0].input.at(-1),frames[2].input[0]);
  assert.match(JSON.stringify(posts[0].input.at(-1)),/saved/);
  assert.equal(posts[0].previous_response_id,undefined);
  await voice.orchestratorModel();
  assert.deepEqual(frames[3].input,posts[0].input);
  assert.equal(frames[3].previous_response_id,undefined);
  voice.memory={text:"rewritten"};
  voice.orchestratorContext=[{role:"user",content:"new"}];
  await voice.orchestratorModel();
  assert.equal(frames[4].previous_response_id,undefined);
  assert.equal(frames[4].input[1].content,"[memory] rewritten");
  assert(frames.every(frame=>frame.store===false));
});

test("pending caller speech withholds admission quietly; an older say cannot interrupt the next Handoff", async () => {
  const {voice}=fixture();
  let steps=0;
  Object.assign(voice,{orchestratorWake:true,orchestratorQueue:["agent_connected"],orchestratorContext:[],
    heard:[{role:"caller",taken:false}],state:{storage:{async put(){}}},trimOrchestratorContext:async()=>{},
    orchestratorModel:async()=>++steps===1?[{type:"function_call",name:"begin_prompt_turn",arguments:"{}"}]:[],
    frontendAppend(){throw Error("stale speech sent")}});
  await voice.runOrchestrator();
  assert.equal(steps,1);
  assert.match(voice.orchestratorContext.at(-1).output,/superseded/);
  const response=await voice.executeOrchestratorToolInner({name:"say",arguments:"{}"},0);
  assert.match(response.error,/New caller input/);
});

test("successful hangup saves the receipt without running a second inference", async () => {
  const {voice}=fixture();
  let steps=0;
  Object.assign(voice,{orchestratorWake:true,orchestratorQueue:["hang up"],orchestratorContext:[],
    state:{storage:{async put(){}}},trimOrchestratorContext:async()=>{},setCallHandoff:async()=>{},hangupLive:async()=>{},
    orchestratorModel:async()=>++steps===1?[{type:"function_call",name:"end_call",arguments:"{}"}]:[]});
  await voice.runOrchestrator();
  assert.equal(steps,1);
  assert.match(voice.orchestratorContext.at(-1).output,/ending call/);
});

test("media survives follow-ups and reconstruction without entering durable history", async t => {
  const {voice}=fixture();
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=","base64");
  const saved=[], requests=[];
  Object.assign(voice,{env:{},sessions:new Map(),orchestratorWake:true,orchestratorQueue:["describe the picture"],orchestratorContext:[],
    state:{storage:{async put(k,value){saved.push(JSON.stringify(value))}}},trimOrchestratorContext:async()=>{},
    personalFiles:()=>({get:()=>({bytes:png.length,seconds:null}),stream:()=>new Response(png).body}),
    recordSpend:async()=>{},requireSandbox(){throw Error("unexpected Sandbox activation")}});
  t.mock.method(globalThis,"fetch",async (_,init)=>{
    requests.push(JSON.parse(init.body));
    const output=requests.length===1?[{type:"function_call",name:"inspect_media",call_id:"img",
      arguments:JSON.stringify({path:"personal/a/sample.png",start_seconds:null})}]:[];
    return Response.json({id:"r",output});
  });
  await voice.runOrchestrator();
  voice.orchestratorQueue.push("What about the left side?");
  voice.orchestratorWake=true;
  await voice.runOrchestrator();
  assert.equal(requests.length,3);
  for(const req of requests.slice(1)) {
    assert.equal(req.store,false);
    assert.equal(JSON.stringify(req.input).split("data:image/png;base64,").length,2);
  }
  assert(!saved.join("").includes("base64"));
  assert(!JSON.stringify(voice.orchestratorRequestBody(voice.orchestratorContext,{tool_choice:"none"})).includes("base64"));
  voice.orchestratorContext=[{role:"user",content:"after compaction"}];
  await voice.orchestratorModel();
  assert(!JSON.stringify(requests.at(-1)).includes("base64"));
  assert.equal(voice.media,undefined);
});

test("video reads are scoped to one Workspace reference and replayed only in live input", async t => {
  const {voice}=fixture();
  const requests=[],saved=[];
  let decoded=0;
  Object.assign(voice,{env:{},sessions:new Map(),orchestratorWake:true,orchestratorQueue:["describe clip.mp4"],
    orchestratorContext:[],sandboxId:"mine",requireSandbox:async()=>{},mentionsKnownPhone:async()=>false,
    workspaceFileInfo:async path=>({path:"/home/daytona/"+path,size:900}),realWorkspacePath:async path=>path,
    toolbox:async()=>({toolbox:"box",headers:{}}),recordSpend:async()=>{},trimOrchestratorContext:async()=>{},
    state:{storage:{async put(k,value){saved.push(JSON.stringify(value))}}}});
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    if(url.startsWith("box/")){
      decoded++;
      const result={frames:[{timestamp_seconds:0,image_url:"data:image/jpeg;base64,QUJD"}]};
      return Response.json({state:"terminal",exitCode:0,logs:{frames:[{data:JSON.stringify(result)}]}});
    }
    const request=JSON.parse(init.body);
    requests.push(request);
    const output=[];
    if(requests.length===1)output.push({type:"function_call",name:"inspect_media",call_id:"movie",arguments:'{"path":"clip.mp4"}'});
    if(requests.length===2){
      const part=request.input.at(-1).content[1];
      assert.equal(part.type,"input_video_reference");
      for(const id of ["other",part.video_id])output.push({type:"video_read_call",video_id:id,call_id:id,execution:"client",
        frames:{fps:2},start_seconds:0,end_seconds:1,modalities:["frames"]});
    }
    return Response.json({id:"r",output});
  });
  await voice.runOrchestrator();
  assert.equal(decoded,1);
  assert.equal(requests.length,3);
  assert.equal(requests[2].tools.at(-1).type,"video_read");
  assert.match(requests[2].input.at(-2).output,/unavailable/);
  assert.equal(requests[2].input.at(-1).output.frames[0].image_url,"data:image/jpeg;base64,QUJD");
  assert.doesNotMatch(saved.join(""),/base64|video_read_call/);
});

test("a long gap follows its next word across cuts and splits same-speaker speech once", () => {
  const {voice} = fixture();
  Object.assign(voice,{transcript:[],scheduleTranscriptSave() {}});
  const add = (role,delta,start_ms,end_ms) => voice.appendTranscript(role,{delta,start_ms,end_ms});
  add("caller","Wait.",0,1000);
  add("caller"," ",30000,30200);
  add("caller"," Resume.",36000,37000);
  assert.deepEqual(voice.takeTranscript(35000),["Caller: Wait."]);
  assert.deepEqual(voice.takeTranscript(),["Silence: 35s","Caller: Resume."]);
  assert.deepEqual(voice.takeTranscript(),[]);
  assert.equal(voice.transcript[1].silenceBeforeSeconds,35);
  add("voice","Checking.",37500,40000);
  add("caller"," Actually",38000,38500);
  add("caller"," wait.",49500,50000);
  assert.deepEqual(voice.takeTranscript(),["Voice: Checking.","Caller: Actually wait."]);
  add("caller"," Hold.",60000,61000);
  add("caller"," Go.",96000,97000);
  assert.deepEqual(voice.takeTranscript(),["Silence: 10s","Caller: Hold.","Silence: 35s","Caller: Go."]);
});

test("invalid timing or nontranscribed playback breaks the silence clock", async () => {
  const {voice} = fixture();
  Object.assign(voice,{transcript:[],scheduleTranscriptSave() {},live:{readyState:WebSocket.OPEN,send(){}},
    liveEventId:()=>"fixture",flushHeldAppends(){}});
  const say = (start_ms,end_ms) => voice.appendTranscript("caller",{delta:" word",start_ms,end_ms});
  say(0,1000);
  say(5000,undefined);
  say(40000,41000);
  const playing = voice.playFixture({seconds:30,base64:""},"play_audio");
  voice.fixture.done("played");
  await playing;
  say(76000,77000);
  assert.deepEqual(voice.takeTranscript(),["Caller: word word word word"]);
});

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
