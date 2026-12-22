// Offline, real SQLite and Code Mode; synthetic writer replies and callbacks.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";
import "./build_walker.mjs";

const bundle = await build({
  stdin: {resolveDir: import.meta.dirname, contents: `
    import {VoiceSession, FRONTEND_INSTRUCTIONS, ORCHESTRATOR_INSTRUCTIONS} from "./src/voice_session";
    export class User {
      constructor(state,env) {this.storage=state.storage; this.env=env}
      async fetch(req) {
        const scenario=new URL(req.url).pathname;
        const db=this.storage, events=[], requests=[], owners=[];
        const v=Object.create(VoiceSession.prototype);
        const saved=await db.get("orchestrator_memory");
        const state={storage:db,waitUntil(){}};
        Object.assign(v,{env:this.env,state,callSid:"one",liveSessionId:"one",liveAttached:true,
          activeIdentity:async()=>true,record:async(...args)=>events.push(args),
          mentionsKnownPhone:async()=>false,web:{invoke:async()=>[]},
          timing(){},writeNextGreeting:async()=>{},contextTokens:80000,
          memory:saved,transcript:[],orchestratorContext:await db.get("orchestrator_context")??[],
          orchestratorEvent:async()=>{throw Error("Unexpected notification")}});
        const run=source=>v.executeProgram(source,"one",()=>{});
        if(scenario==="/instructions") return Response.json([FRONTEND_INSTRUCTIONS,ORCHESTRATOR_INSTRUCTIONS]);
        if(scenario==="/recall") return Response.json([v.pinnedMemory(),await run(await req.text())]);
        if(scenario==="/skip"){
          const starting=v.startCompaction("sensitive focus");
          v.callSid="two";
          await starting;
          return Response.json(events);
        }
        const preference="Use Europe/Paris for future appointment times.";
        const note=await run('return notebook.create("Time zone", "'+preference+'")');
        if(!note.ok) throw Error(JSON.stringify(note));
        v.liveAttached=false;
        v.memory={text:"x".repeat(11999),chars:11999};
        v.orchestratorContext=[{role:"user",content:"sensitive transcript"}, {role:"user",content:preference}];
        await db.put({orchestrator_memory:v.memory,orchestrator_context:v.orchestratorContext});
        const gate=Promise.withResolvers(), retry=Promise.withResolvers();
        if(scenario==="/rollback") state.storage={transaction:fn=>db.transaction(async tx=>{
          await fn(tx); throw Error("sensitive storage failure");
        })};
        if(scenario==="/reset" || scenario==="/forget") state.storage={transaction:async fn=>{
          await db.transaction(fn);
          v.orchestratorContext=[{role:"user",content:"replacement"}];
          if(scenario==="/forget"){
            v.forgetting=true;
            v.memory=null;
            await db.deleteAll();
          } else {
            await db.put("orchestrator_context",v.orchestratorContext);
            v.liveAttached=true;
            v.orchestratorEvent=async text=>events.push(["notification",text]);
          }
        }};
        if(scenario==="/cut"){
          await db.put("call_marks",[{call_sid:"two",context_index:3}]);
          state.storage={put:db.put.bind(db),transaction:fn=>db.transaction(async tx=>{
            await fn(tx);
            retry.resolve();
            await gate.promise;
          })};
        }
        v.memoryRequest=async (body,sid)=>{
          owners.push(sid);
          const ask=body.input.find(item=>typeof item.content==="string" && /^\\[(write|condense) memory\\]/.test(item.content)).content;
          requests.push([ask,JSON.stringify(body.input).includes("sensitive transcript")]);
          if(scenario==="/empty") return "  ";
          if(scenario==="/error") throw Error("sensitive provider error");
          if(scenario==="/edge") return "x".repeat(12000);
          if(scenario==="/cut"){
            v.orchestratorContext.push({role:"user",content:"later"},{role:"user",content:"latest"});
            return preference;
          }
          if(scenario==="/incomplete" && requests.length===2)
            return VoiceSession.prototype.memoryRequest.call(v,body,sid);
          if(requests.length===2 && scenario==="/race"){retry.resolve();await gate.promise}
          if(requests.length<3 || scenario==="/overflow") return "𐐀".repeat(6001);
          return preference;
        };
        await v.closeOutContext();
        const writing=v.compaction;
        if(scenario==="/cut"){
          await retry.promise;
          v.contextTokens=160000;
          const saving=v.saveOrchestratorContext();
          gate.resolve();
          await saving;
        }
        if(scenario==="/race"){
          await retry.promise;
          for(const sid of ["two","three"]){
            v.callSid=sid;
            v.orchestratorContext.push({role:"user",content:sid});
            await v.closeOutContext();
          }
          await db.put("call_marks",[{call_sid:"two",context_index:2},{call_sid:"three",context_index:3}]);
          v.liveAttached=true;
          gate.resolve();
        }
        await writing;
        const durable=await db.get("orchestrator_memory");
        if(scenario==="/forget") return Response.json([v.memory,durable??null,events]);
        return Response.json({chars:durable.chars,same:durable.text===v.memory.text,
          context:v.orchestratorContext,stored:await db.get("orchestrator_context"),marks:await db.get("call_marks"),
          versions:(await db.get("orchestrator_memory_versions"))?.length??0,
          archives:(await db.get("orchestrator_archives"))?.length??0,events,requests,owners});
      }
    }
    export default {fetch(req,env){return env.USER.getByName(new URL(req.url).hostname).fetch(req)}};
  `}, bundle:true, format:"esm", write:false, loader:{".pcm":"binary",".md":"text"},
});
const options={modules:true,compatibilityDate:"2026-07-20"};
const mf=new Miniflare({workers:[
  {...options,name:"client",script:bundle.outputFiles[0].text,serviceBindings:{WALKER:"walker"},
    bindings:{ORCHESTRATOR_API_BASE:"https://offline.invalid/v1"},
    outboundService:()=>Response.json({status:"incomplete",output:[{type:"message",content:[{text:"sensitive partial"}]}]}),
    durableObjects:{USER:{className:"User",useSQLite:true}}},
  {...options,name:"walker",scriptPath:".wrangler/walker/worker.js"},
]});
async function run(path,body="") {
  const res=await mf.dispatchFetch("https://"+path,{method:"POST",body});
  const text=await res.text();
  assert.equal(res.status,200,text);
  return JSON.parse(text);
}
try {
  for(const prompt of await run("a/instructions")){
    assert.match(prompt,/lead with the takeaway.*Group by meaning.*Pause for the caller/);
    assert.match(prompt,/benchmark.*exact deadline or pass threshold/);
    assert.match(prompt,/requested precision and anything the caller must act on exactly/);
  }
  for(const [scenario,cause] of Object.entries({overflow:"budget",empty:"empty",error:"provider",rollback:"storage",incomplete:"incomplete"})){
    const r=await run(scenario+"/"+scenario);
    assert.equal(r.chars,11999);
    assert(r.same && !r.versions && !r.archives);
    assert.deepEqual(r.context,r.stored);
    assert.equal(r.context.length,2);
    assert.equal(r.events.at(-1)[1].memory_stored,false);
    assert.equal(r.events.at(-1)[1].cause,cause);
    assert(!JSON.stringify(r.events).includes("sensitive"));
    assert.equal(r.requests.length,scenario==="incomplete"?2:["overflow","rollback"].includes(scenario)?3:1);
  }
  assert.deepEqual(await run("skip/skip"),[["orchestrator.compaction.skipped",{reason:"call_changed"},{callSid:"one",liveSessionId:null}]]);
  const reset=await run("reset/reset");
  assert(reset.same && reset.versions===1 && reset.chars<11999);
  assert.deepEqual(reset.context,reset.stored);
  assert.deepEqual(reset.context.map(x=>x.content),["replacement"]);
  assert.equal(reset.events[0][0],"orchestrator.compaction.failed");
  assert.equal(reset.events[0][1].cause,"context_changed");
  assert.equal(reset.events[0][1].memory_stored,true);
  assert.match(reset.events[1][1],/new Memory is pinned.*replacement conversation/);
  assert.deepEqual(await run("forget/forget"),[null,null,[]]);
  const cut=await run("cut/cut");
  assert.equal(cut.archives,1);
  assert.deepEqual(cut.context,cut.stored);
  assert.deepEqual(cut.context.map(x=>x.content),["later","latest"]);
  assert.equal(cut.marks[0].context_index,1);
  const search='localTime("Europe/Paris"); return await web.search("public fact");';
  assert.deepEqual((await run("web/recall",search))[1],{ok:true,value:[]});
  assert.match((await run("web/recall",'notebook.search("zone");'+search))[1].error.message,/private reads/);
  assert.equal((await run("edge/edge")).chars,12000);
  const r=await run("a/race");
  assert.deepEqual(r.owners,["one","one","one"]);
  assert.match(r.requests[0][0],/Carry over still-relevant items from the pinned Memory/);
  assert.deepEqual(r.requests.map(x=>x[1]),[true,false,false]);
  assert.deepEqual(r.requests.map(x=>x[0].match(/Target (\d+)/)?.[1]),["8000","6000","4000"]);
  assert(r.requests.every(([ask])=>ask.includes("standing preferences") && ask.includes("unresolved commitments")));
  assert(r.same && r.versions===1 && r.archives===1);
  assert.deepEqual(r.context,r.stored);
  assert.deepEqual(r.context.map(x=>x.content),["two","three"]);
  assert.deepEqual(r.marks.map(m=>m.context_index),[0,1]);
  assert.deepEqual(r.events.at(-1)[2],{callSid:"one",liveSessionId:null});
  const lookup=`const note=notebook.search("time zone")[0];
    if (!note) return null;
    const zone=note.text.split(" ")[1];
    if (!zone) return null;
    return [localTime(zone,${Date.parse("2026-01-01T00:00Z")}).offsetMinutes,
      localTime(zone,${Date.parse("2026-07-01T00:00Z")}).offsetMinutes];`;
  const [pinned,result]=await run("a/recall",lookup);
  assert.match(pinned[0].content,/Europe\/Paris/);
  assert.deepEqual(result,{ok:true,value:[60,120]});
  assert.deepEqual(await run("other/recall",lookup),[[],{ok:true,value:null}]);
  console.log("Offline Memory and recall passed.");
} finally {await mf.dispose()}
