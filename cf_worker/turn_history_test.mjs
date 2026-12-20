// Real SQLite, VoiceSession event projection, compiler and RPC. No Agent,
// provider or Daytona bindings: recall must work after losing the connection.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import "./build_walker.mjs";

const bundle = await build({
  stdin: { resolveDir: process.cwd(), contents: `
    import {VoiceSession} from "./src/voice_session";
    export class User {
      constructor(state,env) { this.state=state; this.env=env }
      async fetch(req) {
        let ready;
        const state={storage:this.state.storage,blockConcurrencyWhile:fn=>{ready=fn()}};
        const v=new VoiceSession(state,this.env,()=>{throw Error("Unexpected Daytona activation")});
        Object.assign(v,{activeIdentity:async()=>true, record:async()=>{}, timing(){},
          scheduleAlarm:async()=>{}, orchestratorEvent:async()=>{}, noteSinceGreeting:async()=>{}});
        await ready;
        const source=await req.text();
        if (source) {
          v.liveSessionId="later";
          v.liveAttached=true;
          return Response.json(await v.executeProgram(source,"later",()=>{}));
        }
        const s={id:"local",alias:"Fern",agentSessionId:"agent",sessionState:"ready",cwd:"/home/daytona"};
        v.sessions.set(s.id,s);
        if(new URL(req.url).hostname==="long"){
          for(let i=0;i<257;i++){
            v.startTurn(s,"Turn "+i);
            if(i===256){
              v.turnHistories.observe(s,"edit","completed: editing files",["early.ts"]);
              for(let j=0;j<150;j++) v.turnHistories.observe(s,"remark","Step "+j);
            }
            s.outcome="completed";
            v.turnHistories.finish(s);
          }
          return new Response("ok");
        }
        const event=(type,data)=>v.handleAgentEvent({type,data:{sessionID:"agent",...data}},Date.now(),"conn");
        v.startTurn(s,"Fix the parser");
        await event("session.reasoning.delta",{delta:"never retain private reasoning"});
        await event("session.text.delta",{delta:"The lexer is already correct. "});
        for(let i=0;i<40;i++){
          const id="read"+i;
          v.applyToolEvent(s,"session.tool.input.started",{id,name:"read"});
          v.applyToolEvent(s,"session.tool.called",{id,input:{filePath:"/home/daytona/src/"+i}});
          v.applyToolEvent(s,"session.tool.success",{id});
        }
        await event("session.inbox.enqueued",{inboxID:"one",item:{payload:{text:"Keep the old syntax"}}});
        await event("session.inbox.delivered",{inboxID:"one"});
        await event("permission.asked",{id:"p",action:"edit",resources:["parser.ts"]});
        await event("permission.replied",{requestID:"p",reply:"once"});
        await event("form.created",{form:{sessionID:"agent",title:"Which format?",id:"f"}});
        await event("form.replied",{id:"f",answers:["never retain answers"]});
        await event("session.tool.input.started",{id:"e",name:"edit"});
        await event("session.tool.called",{id:"e",input:{filePath:"parser.ts",content:"never retain code"}});
        await event("session.tool.success",{id:"e"});
        await event("session.tool.input.started",{id:"c",name:"shell"});
        await event("session.tool.called",{id:"c",input:{command:"pytest --token never-retain"}});
        await event("session.tool.failed",{id:"c",error:{message:"never retain stderr"}});
        await event("session.text.delta",{delta:"Parser updated; test runner failed."});
        await v.endPromptTurn(s,"completed");
        s.alias="Spruce";
        v.startTurn(s,"Try again");
        v.turnHistories.observe(s,"gap","Reconnected");
        await v.endPromptTurn(s,"failed",{error:"out of memory"});
        return new Response("ok");
      }
    }
    export default {fetch(req,env){return env.USER.getByName(new URL(req.url).hostname).fetch(req)}};
  ` },
  bundle:true, format:"esm", write:false, loader:{".pcm":"binary",".md":"text"},
});
const options={modules:true,compatibilityDate:"2026-07-20"};
const mf=new Miniflare({workers:[
  {...options,name:"client",script:bundle.outputFiles[0].text,serviceBindings:{WALKER:"walker"},
    durableObjects:{USER:{className:"User",useSQLite:true}}},
  {...options,name:"walker",scriptPath:".wrangler/walker/worker.js"},
]});
async function run(body, user="one"){
  const res=await mf.dispatchFetch("https://"+user+"/",{method:"POST",body});
  const text=await res.text();
  assert.equal(res.status,200,text);
  if(!body)return;
  const result=JSON.parse(text);
  assert(result.ok,text);
  return result.value;
}
try {
  await run("");
  const result=await run(`
    const turns=sessions.get("Spruce").turns
    const t=turns.list()[1]
    if(!t) return null
    return [turns.latest()?.partial,turns.latest()?.failure,t.assignment,t.changes(),
      history.turn(t.id).report(),history.turns("fern")[0]?.history()]
  `);
  assert.deepEqual(result.slice(0,4),[true,"Prompt Turn failed: out of memory","Fix the parser",["parser.ts"]]);
  assert.match(result[4],/test runner failed/);
  assert.doesNotMatch(JSON.stringify(result),/never|--token/);
  const entries=result[5];
  assert.equal(entries.find(e=>e.kind==="read").count,40);
  assert.deepEqual(entries.map(e=>e.kind),["remark","read","steering","permission","permission","elicitation","elicitation","edit","failed"]);
  assert.match(entries.at(-1).text,/running the tests/);
  assert.deepEqual(await run("return history.turns()","two"),[]);
  await run("","long");
  assert.deepEqual(await run(`
    const t = history.turns()[0]
    return [t?.entries,t?.omitted,t?.partial,t?.changes(),t?.history(120).length,
      history.turns("Fern",255).map(x=>x.assignment)]
  `,"long"),[128,23,true,["early.ts"],8,["Turn 1"]]);
  console.log("Offline Turn History passed.");
} finally {
  await mf.dispose();
}
