import test from "node:test";
import assert from "node:assert/strict";
import { Auditor, auditorListener } from "./src/auditor.ts";
import { playtestCapture } from "./src/playtest_capture.ts";
import { build } from "esbuild";
import { Miniflare, Response as EdgeResponse } from "miniflare";
import { fileURLToPath } from "node:url";

const frame = (v = 3000) => new Uint8Array(new Int16Array(4800).fill(v).buffer);
const tick = () => new Promise(resolve => setImmediate(resolve));
const gemini = {AUDITOR_MODEL:"gemini-helium",AUDITOR_GEMINI_API_KEY:"auditor-key"};
const review = {trigger:"routine",seconds:1,transcript:"caller: hello",notes:[],dropped:0,
  input_cutoff_ms:1000,caller_only:false,audio:btoa("ab".repeat(8000))};
function reply(value, finishReason="STOP") {
  return Response.json({
    candidates:[{finishReason,content:{parts:[{thought:true,text:"private"},{text:JSON.stringify(value)}]}}],
    usageMetadata:{promptTokenCount:1000,cachedContentTokenCount:200,candidatesTokenCount:20,
      thoughtsTokenCount:30,totalTokenCount:1050},
  });
}

test("workerd reaches the Gemini endpoint but never follows a redirect with call data",async t=>{
  const bundle=await build({bundle:true,write:false,format:"esm",stdin:{
    resolveDir:fileURLToPath(new URL("./src/",import.meta.url)),
    contents:`import {auditorListener} from "./auditor.ts";
      export default {async fetch(request) {
        const listener=auditorListener(${JSON.stringify(gemini)},()=>{});
        try {return new Response(await listener.review(await request.json()))}
        catch {return new Response(null,{status:502})}
        finally {listener.close()}
      }}`
  }});
  const urls=[];
  const mf=new Miniflare({modules:true,compatibilityDate:"2026-07-20",script:bundle.outputFiles[0].text,
    outboundService:async request=>{
      urls.push(request.url);
      await request.arrayBuffer();
      if(urls.length===2) return EdgeResponse.redirect("https://other.invalid/",307);
      return EdgeResponse.json({candidates:[{finishReason:"STOP",content:{parts:[{text:'{"kind":"silent"}'}]}}]});
    }});
  t.after(()=>mf.dispose());
  const send=()=>mf.dispatchFetch("https://test.invalid/",{method:"POST",body:JSON.stringify(review)});
  const first=await send();
  assert.equal(first.status,200);
  assert.deepEqual(await first.json(),{kind:"silent"});
  assert.equal((await send()).status,502);
  assert.deepEqual(urls,Array(2).fill("https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent"));
});

test("direct Helium keeps bounded WAV and notes, resets on caller-only and preserves urgent wakes",async t=>{
  const VoiceSession=await voiceClass();
  t.mock.timers.enable({apis:["Date","setTimeout"],now:100000});
  const requests=[],events=[],charges=[],logs=[];
  assert.throws(()=>auditorListener({AUDITOR_MODEL:"gemini-helium",ORCHESTRATOR_API_KEY:"other"},()=>{}));
  assert.equal(auditorListener({},()=>{}),undefined);
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    requests.push({url,init,body:JSON.parse(init.body)});
    return reply(requests.length===3 ? {kind:"urgent",text:"caller reversal",missed_speech:true}
      : {kind:"silent",note:"mixed observation"});
  });
  const v=new VoiceSession({blockConcurrencyWhile(){},waitUntil(){}},gemini);
  Object.assign(v,{liveAttached:true,liveSessionId:"leg",silenceRequested:true,
    record:(type,detail)=>logs.push([type,detail]),recordSpend:(...args)=>charges.push(args),
    orchestratorEvent:async (text,wake)=>events.push([text,wake])});
  v.startAuditor();
  for(let i=0;i<3;i++){
    if(i===2) v.auditor.suppressOutput();
    v.auditor.words("voice","mixed");
    v.auditor.words("caller","stop");
    for(let j=0;j<7;j++) v.auditor.audio("caller",new Uint8Array(48000),Date.now());
    t.mock.timers.tick(30000);
    await tick();
  }
  v.stopAuditor();
  assert.equal(requests.length,3);
  const {url,init,body}=requests[0];
  assert.equal(url,"https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent");
  assert.equal(init.headers["x-goog-api-key"],"auditor-key");
  assert.equal(init.redirect,"manual");
  assert.equal(body.tools,undefined);
  assert.equal(body.generationConfig.thinkingConfig.thinkingLevel,"MINIMAL");
  assert.equal(body.generationConfig.responseJsonSchema.properties.missed_speech.type,"boolean");
  const parts=requests[1].body.contents[0].parts;
  assert.deepEqual(JSON.parse(parts[2].text).prior_observations,["mixed observation"]);
  const wav=Buffer.from(parts[1].inlineData.data,"base64");
  assert.equal(wav.toString("ascii",0,4),"RIFF");
  assert.equal(wav.readUInt32LE(24),8000);
  assert.equal(wav.length,96000+44);
  const last=requests[2].body.contents[0].parts;
  assert.equal(last.length,2);
  assert.equal(JSON.parse(last[0].text).caller_only,true);
  assert.doesNotMatch(JSON.stringify(last),/mixed/);
  assert.equal(events.length,1);
  assert.equal(events[0][1],true);
  assert.match(events[0][0],/"check_in":false/);
  assert.equal(charges.length,3);
  assert.equal(charges[0][1],(800*1.5+200*.075+50*7.5)/1e6);
  assert.deepEqual(charges[0][3],{purpose:"auditor",model:"gemini-helium"});
  assert.doesNotMatch(JSON.stringify(logs),/private|mixed observation|auditor-key/);
});

test("Helium meters partial responses, rejects HTTP errors and aborts slow or cancelled reviews",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const charges=[];
  const l=auditorListener(gemini,(model,usage,detail)=>charges.push({usage,detail}));
  const mock=t.mock.method(globalThis,"fetch",async()=>reply({kind:"urgent",text:"partial"},"MAX_TOKENS"));
  await assert.rejects(l.review(review));
  assert.equal(charges[0].detail.failed,true);
  assert.equal(charges[0].usage.output_tokens,50);
  mock.mock.mockImplementation(async()=>Response.json({error:{message:"sensitive"}},{status:429}));
  await assert.rejects(l.review(review),/Incomplete Auditor review/);
  mock.mock.mockImplementation((_,{signal})=>new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(Error("aborted")))));
  const slow=l.review(review);
  t.mock.timers.tick(15000);
  await assert.rejects(slow,/aborted/);
  const active=l.review(review);
  l.close();
  await assert.rejects(active,/aborted/);
  await assert.rejects(l.review(review),/closed/);
  assert.equal(mock.mock.callCount(),4);
});

async function voiceClass() {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./src/voice_session.ts",import.meta.url))],
    bundle:true,write:false,platform:"node",format:"esm",
    loader:{".md":"text",".pcm":"binary",".html":"text",".txt":"text"},
  });
  const {VoiceSession} = await import("data:text/javascript;base64,"+Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
  return VoiceSession;
}

test("VoiceSession routes both sides and queues only urgent Findings with wake", async t => {
  const VoiceSession = await voiceClass();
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

test("offline blind vs prompted: same tone, isolated histories, delayed availability", async t => {
  // A synthetic acoustic control, not a model benchmark. Count an injected
  // tone by zero crossings without ever supplying its name or expected count
  // to the blind listener. A question can precede delivery of either result.
  t.mock.timers.enable({apis:["Date","setTimeout"],now:100000});
  const tone = new Uint8Array(Int16Array.from({length:4800},(_,i)=>8000*Math.sin(i*Math.PI/12)).buffer);
  const scores = [];
  for (const prompted of [false,true]) {
    const review = Promise.withResolvers();
    const a = new Auditor({close(){}, async review(w) {
      assert.deepEqual(w.notes,[]);
      assert.equal(w.transcript.includes("tone"),prompted);
      const bytes = Buffer.from(w.audio,"base64");
      const samples = new Int16Array(bytes.buffer,bytes.byteOffset,bytes.length/2);
      const rises = samples.filter((v,i)=>i && v>0 && samples[i-1]<=0).length;
      await review.promise;
      return JSON.stringify({kind:"finding",text:`${Math.round(rises/w.seconds)} Hz`});
    }},async f=>scores.push(f),()=>assert.fail());
    a.audio("caller",tone,Date.now());
    const question = Date.now()+1;
    if (prompted) {
      t.mock.timers.tick(1);
      a.words("caller","Did you hear a tone?");
    }
    a.handoff();
    t.mock.timers.tick(0);
    t.mock.timers.tick(1);
    if (!prompted) a.words("caller","Did you hear a tone?");
    t.mock.timers.tick(1);
    review.resolve();
    await tick();
    const f = scores.at(-1);
    assert.equal(f.input_cutoff_ms >= question,prompted);
    assert.ok(f.available_ms > question);
    assert.ok(Math.abs(parseInt(f.text)-1000)<=5);
    a.cancel();
  }
  assert.equal(scores.length,2);
});

test("offline recovery replay: waits, noisy line, repeated speech, interruption and hangup", async t => {
  const VoiceSession = await voiceClass();
  t.mock.timers.enable({apis:["Date","setTimeout"],now:100000});
  const events = [], decisions = [];
  const v = new VoiceSession({blockConcurrencyWhile(){},waitUntil(){}},
    {AUDITOR_MODEL:"gpt-6.3-astra",ORCHESTRATOR_API_KEY:"test"});
  Object.assign(v,{liveAttached:true, liveSessionId:"leg",live:{readyState:WebSocket.OPEN},
    record:(type,d)=>{if(type==="auditor.finding") decisions.push(d.decision)},
    recordSpend(){},timing(){},scheduleTranscriptSave(){},
    orchestratorEvent:async (text,wake)=>events.push({wake,...JSON.parse(text.slice(18))})});
  v.startAuditor();
  let count=0, disposition;
  v.auditor.listener.review=async()=>JSON.stringify({kind:"finding",text:`uncertain ${count++}`,...disposition});
  async function window(result={}, interrupt) {
    disposition=result;
    for (let i=0;i<2;i++) v.auditor.audio("caller",frame(),Date.now());
    t.mock.timers.tick(30000);
    interrupt?.();
    await tick();
  }
  const missed={missed_speech:true};
  v.appendTranscript("caller",{delta:"Please wait silently."});
  await window(missed);
  v.appendTranscript("caller",{delta:" I'm back."});
  await window({kind:"silent"});
  assert.equal(events.length,1); // level alone never wakes
  await window(missed);
  await window(missed);
  v.appendTranscript("caller",{delta:" Hello."});
  await window(missed,()=>v.auditor.words("caller","new words"));
  await window(missed,()=>v.auditor.audio("voice",frame(),Date.now()));
  await window(missed,()=>{v.recording={}});
  v.recording=null;
  await window(missed);
  disposition={...missed,kind:"urgent"};
  v.auditor.audio("caller",frame(),Date.now());
  await v.auditor.finish();
  assert.deepEqual(decisions,["waiting","check_in","already_checked","insufficient_or_stale",
    "insufficient_or_stale","busy","check_in","ended"]);
  assert.deepEqual(events.map(e=>e.wake),[false,true,false,false,false,false,true,false]);
  assert.deepEqual(events.map(e=>e.check_in),events.map(e=>e.wake));
});

test("busy and waiting suppress check-ins but never silence a live urgent reversal",async t=>{
  const VoiceSession=await voiceClass();
  t.mock.timers.enable({apis:["Date","setTimeout"],now:100000});
  const logged=[];
  const v=new VoiceSession({blockConcurrencyWhile(){},waitUntil(){}},
    {AUDITOR_MODEL:"gpt-6.3-astra",ORCHESTRATOR_API_KEY:"test"});
  Object.assign(v,{liveAttached:true,liveSessionId:"leg",live:{readyState:WebSocket.OPEN},
    record:(type,d)=>{if(type==="auditor.finding") logged.push([d.decision,d.wake])},
    orchestratorEvent:async()=>{}});
  v.startAuditor();
  let kind="finding";
  v.auditor.listener.review=async()=>JSON.stringify({kind,missed_speech:true,text:`uncertain ${logged.length}`});
  async function review() {
    for(let i=0;i<2;i++) v.auditor.audio("caller",frame(),Date.now());
    t.mock.timers.tick(30000);
    await tick();
  }
  v.orchestrating=true;
  await review();
  assert.equal(v.urgentRevision,0);
  kind="urgent";
  await review();
  v.orchestrating=false;
  v.silenceRequested=true;
  await review();
  assert.deepEqual(logged,[["busy",false],["busy",true],["waiting",true]]);
  assert.equal(v.urgentRevision,2);
  assert.equal(v.checkedIn,false);
  v.stopAuditor();
});

test("private delivery invalidates mixed windows and keeps only caller evidence until a fresh leg",async t=>{
  const stale=Promise.withResolvers();
  const {a,findings,windows}=setup(t,w=>w.caller_only
    ? '{"kind":"urgent","text":"possible caller reversal","missed_speech":true}' : stale.promise);
  a.audio("voice",frame(),Date.now());
  a.handoff();
  t.mock.timers.tick(0);
  a.words("voice","buffered");
  a.audio("voice",frame(),Date.now());
  a.suppressOutput();
  stale.resolve('{"kind":"urgent","text":"stale mixed window"}');
  await tick();
  a.words("voice","late output");
  a.audio("voice",frame(9000),Date.now());
  t.mock.timers.tick(30000);
  assert.equal(windows.length,1);
  assert.deepEqual(findings,[]);
  a.audio("caller",frame(),Date.now());
  a.suppressOutput();
  a.words("caller","stop");
  for(let i=0;i<2;i++) a.audio("caller",frame(),Date.now());
  a.audio("voice",frame(9000),Date.now());
  t.mock.timers.tick(30000);
  await tick();
  assert.equal(windows[1].caller_only,true);
  assert.equal(windows[1].transcript,"caller: stop");
  assert.equal(windows[1].seconds,.6);
  assert.equal(findings.length,1);
  assert.equal(findings[0].kind,"urgent");
  assert.equal(findings[0].caller_only,true);
  assert.equal(findings[0].quiet_tail,false);
  a.cancel();
  const fresh=new Auditor({review:async w=>{windows.push(w);return '{"kind":"silent"}'},close(){}},async()=>{},()=>assert.fail());
  fresh.words("voice","new leg");
  fresh.audio("voice",frame(),Date.now());
  await fresh.finish();
  assert.equal(windows.at(-1).caller_only,false);
  assert.equal(windows.at(-1).transcript,"voice: new leg");
});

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
  await l.review({...review,caller_only:true});
  l.close();
  assert.equal(frames[37].previous_response_id,undefined);
  assert.equal(frames[37].input.at(-1).content.length,2);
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
