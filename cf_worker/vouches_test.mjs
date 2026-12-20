// Run with node vouches_test.mjs. Execute the Worker's real queries against SQLite.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { stripTypeScriptTypes } from "node:module";
import vm from "node:vm";

const { outputFiles } = await build({ entryPoints: ["src/vouches.ts"], bundle: true, write: false, format: "esm" });
const { vouch, retract, listVouches, trackCreate, deleteRevokedSandboxes, confirmsVouch, speakablePhone, normalizeRecipient, vouchQuestion } =
  await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const db = new DatabaseSync(":memory:");
db.exec(readFileSync("schema.sql", "utf8"));
const prepare = sql => {
  const stmt = db.prepare(sql);
  let params = [];
  return {
    bind(...values) {
      params = sql.includes("?1") ? [Object.fromEntries(values.map((v, i) => ["?" + (i + 1), v]))] : values;
      return this;
    },
    all() { return { results: stmt.all(...params) }; },
    run() { return stmt.run(...params); },
  };
};
const env = {
  GUEST_AGENT_SECRET: "TEST",
  DB: { prepare, batch(statements) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map(s => s.all());
      db.exec("COMMIT");
      return results;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  } },
  VOICE_SESSIONS: {
    idFromName: name => name,
    get: name => ({ fetch: async () => { disconnected.add(name); return { ok: true }; } }),
  },
};
const disconnected = new Set();
// Exercise the accepted-call cleanup outbox across provider and network failures.
const worker = readFileSync("src/index.ts","utf8");
const cleanup = worker.slice(worker.indexOf("async function queueLiveHangup("), worker.indexOf("async function decideLiveCall("));
const responses = [503, null, 404, 204];
const {queueLiveHangup, retryLiveHangups, clearLiveHangup, attemptLiveHangup} = vm.runInNewContext(
  stripTypeScriptTypes(`${cleanup}\n({queueLiveHangup, retryLiveHangups, clearLiveHangup, attemptLiveHangup})`), {
    async decideLiveCall(_, id, action) {
      assert.equal(action,"hangup");
      const status = responses.shift();
      if (status === null) throw new Error("offline");
      return {status,ok:status===204};
    }
  });
const pendingHangups = () => db.prepare("SELECT count(*) AS n FROM pending_live_hangups").get().n;
await queueLiveHangup(env,"withdrawn");
assert.equal(pendingHangups(),1);
for (const remaining of [1,0]) {
  db.exec("UPDATE pending_live_hangups SET retry_at=0");
  await retryLiveHangups(env);
  assert.equal(pendingHangups(),remaining);
}
await queueLiveHangup(env,"attach-failed");
assert.equal(pendingHangups(),0);
assert.equal(responses.length,0);
responses.push(503,204);
await queueLiveHangup(env,"recovered");
db.exec("UPDATE pending_live_hangups SET retry_at=0");
await clearLiveHangup(env,"recovered");
await attemptLiveHangup(env,"recovered");
assert.deepEqual(responses,[204]);
const phone = i => `+1202555010${i}`;
const readback = `Voice: ${vouchQuestion("vouch_for_number",phone(2))}`;
assert(confirmsVouch([readback, "Caller: Yes."], phone(2), "vouch_for_number"));
assert(!confirmsVouch([readback, "Caller: Yes."], phone(2), "retract_vouch"));
assert(!confirmsVouch([`Voice: Confirm ${speakablePhone(phone(2))}?`, "Caller: Yes."], phone(2), "vouch_for_number"));
for (const reply of ["cancel", "no", "yes, wait", "a different number", "what time is it?"])
  assert(!confirmsVouch([readback, `Caller: ${reply}`], phone(2)));
assert(!confirmsVouch(["Caller: Yes"], phone(2)));
assert(!confirmsVouch([readback, "Caller: Yes"], phone(3)));

// Drive the actual handoff and tool methods across cancellation, a delayed
// tool result, and an unrelated yes. Only a fresh exchange can authorize.
const source = readFileSync("src/voice_session.ts", "utf8");
const methods = ["receiveDelegation", "manageVouch"].map(name => {
  const start = source.indexOf(`  private async ${name}(`);
  assert(start > 0);
  return source.slice(start, source.indexOf("\n  private ", start + 1));
});
let mutations = 0;
const session = vm.runInNewContext(stripTypeScriptTypes(`new class { ${methods.join("\n")}\n}()`), {
  confirmsVouch, speakablePhone, normalizeRecipient, requiredString: (args, k) => args[k],
  vouchQuestion, listVouches: () => [], vouch: () => ++mutations,
});
Object.assign(session, {userId:1, callSid:"call", callerTurn:0, liveAttached:true, env:{}, heard:[],
  delegations:new Set(), timing(){}, async record(){}, async orchestratorEvent(){}, async callerCountry(){return "US";}});
const handoff = (...lines) => {
  session.takeTranscript = () => lines;
  return session.receiveDelegation(String(session.callerTurn), 0);
};
const change = (turn = session.callerTurn) => session.manageVouch("vouch_for_number",
  {recipient_phone:phone(2), caller_confirmed_readback:true}, turn);
await handoff("Caller: Vouch for this number.");
assert((await change()).readback);
await handoff(readback, "Caller: Cancel.");
assert.equal(session.pendingVouch, null);
await handoff("Caller: Yes.");
assert((await change()).readback);
await handoff(readback, "Caller: Yes.");
const previous = session.callerTurn;
await handoff("Caller: Wait.");
await assert.rejects(() => change(previous), /superseded/);
assert.equal(mutations, 0);
assert((await change()).readback);
await handoff(readback, "Silence: 35s", "Caller: Yes.");
await session.manageVouch("list_vouches", {}, session.callerTurn);
assert.equal(await change(), 1);
assert((await change()).readback);
assert.equal(mutations, 1);
const lookup = i => db.prepare("SELECT * FROM active_users WHERE home_phone=?").get(phone(i));
function call(i) {
  const id = lookup(i).id;
  db.prepare("INSERT INTO voice_calls(call_sid,phone_number,user_id,status,started_at,last_activity_at) VALUES (?,?,?,'in-progress',0,0)").run(`call${id}`,phone(i),id);
  return (op, target) => op(env, id, `call${id}`, phone(target));
}
db.prepare("INSERT INTO users(identity_hash,home_phone,registered_at) VALUES('root',?,0)").run(phone(1));
db.exec("INSERT INTO access_root VALUES(1,1)");
const root = call(1);
await root(vouch, 2);
await root(vouch, 3);
const a = call(2), b = call(3);
// Independent callers can both enroll numbers without a software quota.
const race = await Promise.allSettled([a(vouch, 4), b(vouch, 5)]);
assert.deepEqual(race.map(r => r.status), ["fulfilled","fulfilled"]);
assert(lookup(5));
await b(vouch, 4);
const old = lookup(4), c = call(4);
await c(vouch, 2);
await assert.rejects(() => b(retract, 2));
assert.equal((await root(retract, 2)).numbers_disconnected, 0);
assert.equal((await listVouches(env.DB, 1, "call1")).vouches.length, 1);
db.exec("INSERT INTO sandbox_assignments(user_id,provider_id,provisioning_started_at) VALUES(4,'guest',0),(1,'root',0)");
db.exec("INSERT INTO pairing_codes SELECT 'hash','name',identity_hash,123,0 FROM users WHERE id=4");
await trackCreate(env.DB, old.id, "lost-response");
let visible = false;
const removed = [];
globalThis.fetch = async (url, init) => {
  if (init.method === "DELETE") {
    if (!visible) return new Response(null, {status:503});
    removed.push(new URL(url).pathname);
    return new Response(null, {status:204});
  }
  const labels = JSON.parse(new URL(url).searchParams.get("labels"));
  assert.equal(labels["dogwalk.dev/identity"], `identity-v1:${old.identity_hash}`);
  return Response.json({sandboxes: visible ? [{id:"late",name:"lost-response",status:"running"}] : []});
};
const cut = await b(retract, 4);
assert.equal(cut.numbers_disconnected, 2);
assert.equal(cut.remote_cleanup_pending, true);
assert.equal(db.prepare("SELECT attempts FROM sandbox_deletions WHERE provider_id='guest'").get().attempts, 1);
assert.equal(db.prepare("SELECT count(*) AS n FROM pairing_codes").get().n, 0);
assert.equal(db.prepare("SELECT provider_id FROM sandbox_assignments").get().provider_id, "root");
assert(disconnected.has(old.identity_hash));
await root(vouch, 4);
assert.notEqual(lookup(4).identity_hash, old.identity_hash);
await assert.rejects(() => trackCreate(env.DB, old.id, "after-loss"));
assert.equal(db.prepare("SELECT checks FROM pending_sandbox_creates").get().checks, 1);
visible = true;
db.exec("UPDATE pending_sandbox_creates SET next_check=0");
assert(await deleteRevokedSandboxes(env));
assert.deepEqual(removed.sort(), ["/sandboxes/guest", "/sandboxes/late"]);
db.exec(`INSERT INTO sandbox_deletions(provider_id,user_id,reaped_at,next_attempt_at,noticed_at,superseded)
  VALUES('loser',1,0,0,0,1),('ordinary',1,0,0,NULL,0)`);
assert(await deleteRevokedSandboxes(env));
assert.equal(removed.at(-1),"/sandboxes/loser");
assert.equal(removed.length,3);
assert.equal(db.prepare("SELECT count(*) AS n FROM pending_sandbox_creates").get().n, 0);
assert.equal(lookup(2), undefined);
await assert.rejects(() => c(vouch, 5)); // Old call resumed after a re-vouch.
db.exec("UPDATE voice_calls SET ended_at=1 WHERE call_sid='call1'");
await assert.rejects(() => root(retract, 4));
assert(lookup(4));
console.log("Vouch transactions, uncapped enrollment, cycle, revocation, stale calls and re-admission passed");
