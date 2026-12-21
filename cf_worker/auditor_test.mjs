import test from "node:test";
import assert from "node:assert/strict";
import { Auditor, auditorListener } from "./src/auditor.ts";
import { playtestCapture } from "./src/playtest_capture.ts";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const frame = (v = 3000) => new Uint8Array(new Int16Array(4800).fill(v).buffer);
const tick = () => new Promise(resolve => setImmediate(resolve));

test("VoiceSession routes both sides and queues only urgent Findings with wake", async t => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./src/voice_session.ts",import.meta.url))],
    bundle:true,write:false,platform:"node",format:"esm",
    loader:{".md":"text",".pcm":"binary",".html":"text",".txt":"text"},
  });
  const {VoiceSession} = await import("data:text/javascript;base64,"+Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
  t.mock.timers.enable({apis:["Date","setTimeout"],now:100000});
  const env = {AUDITOR_MODEL:"gpt-6.3-astra",ORCHESTRATOR_API_KEY:"test"};
  const voice = new VoiceSession({blockConcurrencyWhile(){},waitUntil(){}},env);
  const events = [], requests = [];
  class Fake extends EventTarget {
    readyState = WebSocket.OPEN;
    accept() {}
    close() {}
    send(frame) {
      requests.push(JSON.parse(frame));
      const text = JSON.stringify({kind: requests.length === 1 ? "finding" : "urgent",text:"check "+requests.length});
      const response = {id:"r"+requests.length,output:[{content:[{type:"output_text",text}]}]};
      queueMicrotask(()=>this.dispatchEvent(new MessageEvent("message",
        {data:JSON.stringify({type:"response.completed",response})})));
    }
  }
  t.mock.method(globalThis,"fetch",async()=>({webSocket:new Fake()}));
  voice.liveAttached = true;
  voice.liveSessionId = "test";
  voice.timing = voice.record = voice.recordSpend = voice.scheduleTranscriptSave = ()=>{};
  voice.orchestratorEvent = async (text,wake)=>events.push({text,wake});
  voice.startAuditor();
  const send = (type, fields)=>voice.handleLiveMessage({data:JSON.stringify({type,...fields})});
  voice.menu = {};
  await send("session.output_transcript.delta",{delta:"excluded"});
  voice.menu = null;
  for (let i=0;i<2;i++) {
    await send("session.input_transcript.delta",{delta:"hello"});
    await send("session.output_transcript.delta",{delta:"hi"});
    await send("session.input_audio.append",{audio:Buffer.from(frame()).toString("base64")});
    await send("session.output_audio.delta",{delta:Buffer.from(frame(7000)).toString("base64")});
    t.mock.timers.tick(30000);
    await tick();
  }
  assert.deepEqual(events.map(e=>e.wake),[false,true]);
  assert.match(events[0].text,/^\[auditor_finding\]/);
  const turn = requests[0].input.at(-1);
  assert.equal(JSON.parse(turn.content[0].text).transcript,"caller: hello\nvoice: hi");
  assert.ok(Buffer.from(turn.content[1].audio_url.split(",")[1],"base64").readInt16LE(400)>4500);
  voice.stopAuditor();
});
function setup(t, review) {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 100000});
  const findings = [], failures = [], windows = [];
  const a = new Auditor({
    review: async w => { windows.push(w); return review(w); },
    close() {},
  }, async (f, trigger) => findings.push({...f,trigger}), reason => failures.push(reason));
  return {a, findings, windows, failures};
}

test("silence, mix, accelerated review, cooldown, urgent and deferred Findings", async t => {
  const {a, findings, windows} = setup(t, w => w.trigger === "handoff"
    ? '{"kind":"urgent","text":"missed negation"}' : '{"kind":"finding","text":"mismatch"}');
  const clock = t.mock.timers;
  a.audio("caller",frame(0),Date.now());
  clock.tick(31000);
  assert.equal(windows.length,0);
  a.words("voice","Thursday");
  a.words("caller","Tuesday");
  a.audio("caller",frame(),Date.now());
  a.audio("voice",frame(7000),Date.now());
  a.handoff();
  clock.tick(1);
  await tick();
  assert.equal(findings[0].kind,"urgent");
  assert.match(windows[0].transcript,/voice: Thursday\ncaller: Tuesday/);
  assert.ok(Buffer.from(windows[0].audio,"base64").readInt16LE(31000*16+400) > 4500);
  a.audio("caller",frame(),Date.now());
  a.handoff();
  clock.tick(12000);
  assert.equal(windows.length,1);
  clock.tick(18000);
  await tick();
  assert.equal(findings[1].trigger,"routine");
  assert.deepEqual(windows[1].notes,["missed negation"]);
  await a.finish();
});

test("single flight, correction, end drain, duplicate suppression", async t => {
  let resolve;
  const {a,findings,windows} = setup(t,w => w.trigger === "end"
    ? '{"kind":"finding","text":"same"}' : new Promise(r => {resolve = r;}));
  a.audio("caller",frame(),Date.now());
  a.words("caller","No, I meant");
  t.mock.timers.tick(1000);
  assert.equal(windows[0].trigger,"correction");
  a.audio("voice",frame(),Date.now());
  t.mock.timers.tick(31000);
  assert.equal(windows.length,1);
  const done = a.finish();
  resolve('{"kind":"urgent","text":"same"}');
  await done;
  assert.equal(windows.length,2);
  assert.equal(findings.length,1);
  assert.equal(findings[0].trigger,"end");
});

test("malformed result and cancellation do not deliver", async t => {
  const {a,failures,findings} = setup(t,w => w.trigger === "routine" ? "bad" : '{"kind":"urgent","text":"late"}');
  a.audio("caller",frame(),Date.now());
  t.mock.timers.tick(30000);
  await tick();
  assert.deepEqual(failures,["routine"]);
  a.audio("caller",frame(),Date.now());
  a.handoff();
  t.mock.timers.tick(1);
  a.cancel();
  await tick();
  assert.deepEqual(findings,[]);
});

test("provider output gaps survive jitter, stalled windows count evicted audio", async t => {
  const {a,windows} = setup(t,()=> '```json\n{"kind":"silent"}\n```');
  a.audio("voice",frame(),Date.now(),200);
  a.audio("voice",frame(),Date.now()+200,1200);
  a.handoff();
  t.mock.timers.tick(1);
  await tick();
  assert.equal(windows[0].seconds,1.2);
  a.audio("caller",frame(),Date.now());
  a.audio("caller",frame(),Date.now()+46000);
  await a.finish();
  assert.equal(windows[1].dropped,1);
});

test("no custom host, no tools, independent socket cursor, rollover", async t => {
  const env = {AUDITOR_MODEL:"gpt-6.3-astra",ORCHESTRATOR_API_KEY:"test"};
  assert.equal(auditorListener({...env,ORCHESTRATOR_API_BASE:"https://example.org"},()=>{}),undefined);
  assert.equal(auditorListener({...env,AUDITOR_MODEL:"gpt-6.2-sol"},()=>{}),undefined);
  const frames = [];
  class Fake extends EventTarget {
    readyState = WebSocket.OPEN;
    accept() {}
    close() { this.readyState = WebSocket.CLOSED; }
    send(frame) {
      const request = JSON.parse(frame);
      frames.push(request);
      const response = {id:"r"+frames.length,output:[{content:[{type:"output_text",text:'{"kind":"silent"}'}]}]};
      queueMicrotask(() => this.dispatchEvent(new MessageEvent("message",
        {data:JSON.stringify({type:"response.completed",response})})));
    }
  }
  t.mock.method(globalThis,"fetch",async () => ({webSocket:new Fake()}));
  const l = auditorListener(env,()=>{});
  const padded = btoa("\x34\x12".repeat(120001));
  for (let i=0; i<37; i++)
    await l.review({trigger:"routine",seconds:30,transcript:"hello",notes:["old"],audio:i===35?padded:btoa("ab")});
  l.close();
  assert.equal(frames[0].store,false);
  assert.equal(frames[0].tools,undefined);
  assert.equal(frames[1].previous_response_id,"r1");
  assert.equal(frames[1].input.length,1);
  assert.equal(frames[36].previous_response_id,undefined);
  assert.match(JSON.stringify(frames[36]),/old/);
  const ref = frames[36].input.at(-1).content[1].audio_url.split(",")[1];
  assert.equal(atob(ref).length,96000);
  assert.equal(atob(ref).slice(0,2),"\x34\x12");
});

test("research archive limited by Root, time and pending writes; no arbitrary fields", async () => {
  const writes = [], promises = [];
  const env = {PLAYTEST_AUDIO:{put:async (k,v)=>writes.push([k,v])},
    ROOT_CAPTURE_UNTIL:new Date(Date.now()+60000).toISOString()};
  let failures = 0;
  const make = root => playtestCapture(env,root,"test",p=>promises.push(p),()=>failures++);
  assert.equal(make(false),undefined);
  const archive = make(true);
  const event = {type:"session.output_audio.delta",delta:btoa("audio"),secret:"private", start_ms:10};
  archive.append(event,Date.now()+70000);
  archive.append(event,Date.now());
  archive.append({type:"session.input_audio.append",audio:btoa("voice")},Date.now());
  archive.flush();
  for (let i=0;i<2;i++) {archive.append(event,Date.now());archive.flush();}
  await Promise.all(promises);
  assert.equal(writes.length,2);
  assert.equal(failures,1);
  assert.deepEqual(writes[0][1].trim().split("\n").map(s=>JSON.parse(s).role),["voice","caller"]);
  assert.doesNotMatch(writes[0][1],/private/);
  env.ROOT_CAPTURE_UNTIL="2020-01-01";
  assert.equal(make(true),undefined);
});

test("incomplete reviews charge reported usage without delivering partial text", async t => {
  class Fake extends EventTarget {
    readyState = WebSocket.OPEN;
    accept() {}
    close() {}
    send() {
      const response = {usage:{output_tokens:768}, output:[]};
      queueMicrotask(()=>this.dispatchEvent(new MessageEvent("message",
        {data:JSON.stringify({type:"response.incomplete",response})})));
    }
  }
  t.mock.method(globalThis,"fetch",async()=>({webSocket:new Fake()}));
  const charges = [];
  const l = auditorListener({AUDITOR_MODEL:"gpt-6.3-astra",ORCHESTRATOR_API_KEY:"test"},
    (model,usage,detail)=>charges.push({usage,detail}));
  await assert.rejects(l.review({trigger:"routine",audio:"AAAA",seconds:1,notes:[],transcript:""}));
  assert.equal(charges[0].usage.output_tokens,768);
  assert.equal(charges[0].detail.failed,true);
  l.close();
});
