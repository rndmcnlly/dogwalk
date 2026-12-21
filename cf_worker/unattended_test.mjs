// Accelerated time, real VoiceSession alarm decisions, no provider connections.
import {readFileSync} from "node:fs";
import {stripTypeScriptTypes} from "node:module";
import {DatabaseSync} from "node:sqlite";
import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";
import { SESSION_SCRATCH, clearSessionStorage } from "./src/scratch.ts";

const source = readFileSync(new URL("src/voice_session.ts", import.meta.url), "utf8");
const methods = ["maintainSandbox", "scheduleAlarm", "alarm", "sendCallNotice", "runningTurns", "currentAssignment", "protectWork", "persistSessions"].map(name => {
  const start = source.search(new RegExp(`  (?:private )?(?:async )?${name}\\(`));
  assert(start >= 0, name);
  return source.slice(start, source.indexOf("\n  }", start) + 4);
});
const script = stripTypeScriptTypes(`new class { ${methods.join("\n")}\n}()`);
const minute = 60_000;
function setup() {
  let now = 1_800_000_000_000, alarm = 0;
  const calls = {idle:0, lifetime:0, connect:0, check:0};
  const session = vm.runInNewContext(script, {
    Date:{now:()=>now}, KEEPALIVE_MS:30_000, SESSION_SCRATCH, clearSessionStorage, console, browserExpiresAt:()=>0,
    resetIdleTimer:async () => calls.idle++, renewRunLimit:async () => calls.lifetime++,
    getSandbox:async () => ({status:session.providerState ?? "running"}),
  });
  const running = {id:"a",agentSessionId:"one",turnState:"in_progress"};
  Object.assign(session, {
    callSid:"current", sandboxCallSid:null, permissionRetries:new Map(),
    queuePermissionSync:s=>session.syncPermissions(s),
    sessions:new Map([["a", running]]), permissions:new Map(), active:{one:{type:"running"}},
    attachedSandboxId:"box", sandboxId:"box", identityHash:"owner", liveAttached:false,
    state:{storage:{get:async()=>undefined,getAlarm:async()=>alarm,setAlarm:async t=>alarm=t,deleteAlarm:async()=>alarm=0}},
    syncPermissions:async()=>{}, pairedBrowsers:async()=>[], endExpiredTakeovers:async()=>{}, flushAccessRevocations:async()=>{},
    nextIdleReset:0,nextLifetimeReset:0, workCheckFailedAt:0,monitoringSuspended:false,
    valid:true, connected:true, currentAssignment:async()=>session.valid,
    protectWork:async()=>session.valid, agentConnected:()=>session.connected,
    ensureAgent:()=>{calls.connect++;session.connected=true;}, closeAgent:()=>{session.connected=false;},
    agentFetch:async()=>{calls.check++;return {data:session.active};},
    catchUp:async()=>{for(const item of session.sessions.values())
      if(!session.active[item.agentSessionId]) item.turnState="stopped";},
    agentEventChain:Promise.resolve(), record:async()=>{},
  });
  return {session,calls, running, alarm:()=>alarm, async advance(minutes) {
    const end=now+minutes*minute;
    await session.scheduleAlarm();
    while(alarm && alarm<=end) {
      assert(alarm>now);
      now=alarm;
      await session.alarm();
    }
    now=end;
  }};
}

test("a missed hangup leaves a durable scratch deadline, retried on deletion failure", async()=>{
  const h=setup();
  h.session.sessions.clear();
  const storage=h.session.state.storage;
  const expiresAt=1_800_000_000_000+minute;
  let saved={callSid:"old",entries:[["lap",3]],expiresAt}, attempts=0;
  storage.get=async key=>key===SESSION_SCRATCH ? saved : undefined;
  storage.transaction=async run=>run(storage);
  storage.delete=async key=>{
    assert.equal(key,SESSION_SCRATCH);
    if (++attempts===1) throw Error("transient failure");
    saved=undefined;
  };
  let flushes=0;
  h.session.flushAccessRevocations=async()=>{flushes++};
  await h.advance(1);
  assert.equal(flushes,1,"scratch cleanup failure must not delay access revocation");
  assert.equal(h.alarm(),expiresAt+30_000);
  await h.advance(1);
  assert.equal(attempts,2);
  assert.equal(saved,undefined);
  assert.equal(h.alarm(),0);
});

test("silent work crosses idle and wall-clock deadlines, then stops renewing", async()=>{
  const h=setup();
  await h.advance(65);
  assert.equal(h.calls.idle,13);
  await h.advance(24*60);
  assert.equal(h.calls.lifetime,3);
  assert.equal(h.calls.idle,301);
  h.session.active={};
  await h.advance(10);
  assert.equal(h.running.turnState,"stopped");
  assert.equal(h.calls.idle,301);
  assert.equal(h.alarm(),0);
});

test("maintenance protection is bound to this exact active User and provider ID", async()=>{
  const db=new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("schema.sql",import.meta.url),"utf8"));
  db.exec(`INSERT INTO users(id,identity_hash,registered_at,home_phone) VALUES
      (1,'root',0,'+12025550100'),(2,'owner',0,'+12025550101');
    INSERT INTO access_root VALUES(1,1);
    INSERT INTO vouches(sponsor_id,recipient_id) VALUES(1,2);
    INSERT INTO sandbox_assignments(user_id,provider_id,provisioning_started_at) VALUES(2,'box',0)`);
  const h=setup();
  delete h.session.currentAssignment;
  delete h.session.protectWork;
  h.session.env={DB:{prepare:sql=>({bind:(...args)=>({
    first:()=>db.prepare(sql).get(...args),
    run:()=>({meta:db.prepare(sql).run(...args)}),
  })})}};
  await h.advance(1);
  const protectedNow=()=>db.prepare("SELECT work_until>unixepoch() AS busy FROM sandbox_assignments").get().busy;
  assert.equal(protectedNow(),1);
  assert(await h.session.protectWork("box",false));
  assert.equal(protectedNow(),0);
  db.exec("UPDATE sandbox_assignments SET provider_id='replacement'");
  await h.advance(6);
  assert.equal(h.calls.idle,1);
  assert.equal(protectedNow(),0);
  db.exec("UPDATE sandbox_assignments SET provider_id='box'; DELETE FROM vouches");
  assert(!await h.session.protectWork("box",true));
  assert(!await h.session.currentAssignment("box"));
  assert.equal(protectedNow(),0);
  db.close();
});

test("reconstructed and disconnected objects reconcile only the current assignment", async()=>{
  const h=setup();
  h.session.sandboxId=null;
  h.session.connected=false;
  await h.advance(6);
  assert.equal(h.calls.connect,1);
  assert(h.calls.idle>0);
  h.session.connected=false;
  await h.advance(6);
  assert.equal(h.calls.connect,2);
  const before={...h.calls};
  h.session.valid=false;
  h.session.connected=false;
  await h.advance(20);
  assert.deepEqual(h.calls,before);
  const r=setup();
  r.session.revoked=true;
  await r.advance(65);
  assert.equal(r.calls.idle+r.calls.lifetime+r.calls.connect,0);
});

test("a waiting turn cannot starve a second runnable turn or silently grant permission", async()=>{
  const h=setup();
  h.session.permissions.set("permission",{sessionId:"a"});
  h.session.sessions.set("b",{id:"b",agentSessionId:"two",turnState:"in_progress"});
  h.session.active.two={type:"running"};
  await h.advance(65);
  assert.equal(h.calls.idle,13);
  h.session.sessions.delete("b");
  delete h.session.active.two;
  await h.advance(20);
  assert.equal(h.calls.idle,13);
  assert(h.session.permissions.has("permission"));
  assert(h.session.connected && h.alarm());
  h.session.syncPermissions=async()=>h.session.permissions.clear();
  await h.advance(6);
  assert(h.calls.idle>13);
  const before=h.calls.idle;
  h.session.liveAttached=true;
  await h.advance(10);
  assert(h.calls.idle>before);
  const waiting=setup();
  waiting.session.permissions.set("p",{sessionId:"a"});
  await waiting.advance(6);
  assert.equal(waiting.calls.idle,0);
  waiting.session.liveAttached=true;
  await waiting.advance(6);
  assert(waiting.calls.idle>0 && waiting.session.permissions.has("p"));
});

test("a turn first seen during catch-up keeps the machine awake",async()=>{
  const h=setup();
  h.session.active={};
  h.session.catchUp=async()=>{
    h.session.active={two:{type:"running"}};
    h.running.turnState="stopped";
    h.session.sessions.set("b",{id:"b",agentSessionId:"two",turnState:"in_progress"});
  };
  await h.advance(6);
  assert.equal(h.calls.idle,2);
});

test("lease release failure preserves completion while admission still fails closed",async()=>{
  const {session,running}=setup();
  let saved;
  session.state.storage.put=async(_,rows)=>{saved=rows[0].turnState;};
  session.projectedWork=true;
  session.protectWork=async()=>{throw new Error("D1 unavailable");};
  running.turnState="stopped";
  await session.persistSessions();
  assert.equal(saved,"stopped");
  running.turnState="in_progress";
  await assert.rejects(session.persistSessions(),/D1 unavailable/);
});

test("a call keeps only an activated Sandbox up; stale work and provider pauses do not trigger starts", async()=>{
  const live=setup();
  live.session.sessions.clear();
  live.session.liveAttached=true;
  await live.advance(10);
  assert(live.alarm());
  assert.equal(live.calls.idle,0);
  live.session.sandboxCallSid=live.session.callSid;
  await live.advance(65);
  assert.equal(live.calls.idle,13);
  assert.equal(live.calls.check,0);
  const lost=setup();
  lost.session.agentFetch=async()=>({data:null});
  await lost.advance(65);
  assert(lost.alarm());
  assert.equal(lost.calls.idle,0);
  lost.session.agentFetch=async()=>({data:lost.session.active});
  await lost.advance(21);
  assert(lost.calls.idle>0);
  const paused=setup();
  paused.session.providerState="paused";
  paused.session.connected=false;
  await paused.advance(65);
  assert.equal(paused.calls.idle+paused.calls.connect,0);
  const changed=setup();
  changed.session.agentFetch=async()=>{changed.session.attachedSandboxId="replacement";return {data:changed.session.active};};
  await changed.advance(1);
  assert.equal(changed.calls.idle,0);
});
