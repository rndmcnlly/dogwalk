// node --test cf_worker/current_activity_test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { CurrentActivity } from "./src/current_activity.ts";

test("2.2.7: phase duration, evidence age and attention use independent clocks", () => {
  const a = new CurrentActivity();
  a.begin(0);
  const event = (type, at, id) => a.observe(type, { id }, at * 1000, true, "execute");
  const read = t => a.snapshot(t * 1000, true, []);
  event("session.step.started", 1);
  assert.equal(read(4).model, "step_started");
  event("session.text.delta", 5);
  event("session.tool.input.started", 7, "a");
  assert.equal(read(8).running, undefined);
  assert.equal(read(8).step_to_first_output_ms, undefined);
  event("session.tool.called", 9, "a");
  event("session.tool.called", 10, "b");
  event("session.tool.progress", 11, "a");
  event("session.reasoning.delta", 12);
  assert.deepEqual(read(13), { state:"active", model:"streaming", model_seconds:8, running:2,
    tools:[{kind:"execute", seconds:4},{kind:"execute", seconds:3}] });
  assert.equal(a.observedAt, 12000);
  event("session.step.streamed", 14);
  event("session.text.delta", 15);
  assert.equal(read(16).model, undefined);
  event("form.created", 16, "ask");
  assert.deepEqual(a.snapshot(19000,true,[12000]).waiting, [{for:"permission",seconds:7},{for:"elicitation",seconds:3}]);
  event("form.cancelled", 20, "ask");
  for (let i = 0; i < 23; i++) {
    event("session.tool.called", 21, String(i));
    assert.ok(read(21).tools.length <= 4);
  }
  assert.equal(read(22).running,25);
  for (let i = 0; i < 23; i++) event("session.tool.success", 22, String(i));
  event("session.tool.failed", 23, "b");
  assert.equal(read(24).tools[0].seconds, 15);
  event("session.tool.success", 25, "a");
  assert.deepEqual(read(3700), {state:"unknown",seconds:3675});
  a.end(3800000);
  event("session.tool.called", 3801, "b");
  assert.deepEqual(a.snapshot(3803000,false,[]), {state:"idle",seconds:3});
  a.begin(3804000);
  assert.deepEqual(read(3805), {state:"unknown",seconds:1});
  assert.deepEqual(new CurrentActivity().snapshot(3805000,true,[]), {state:"unknown",seconds:null});
});

test("2.6.4 loopback replay: lazy step start, first output, native input, stream end and settlement", () => {
  const a = new CurrentActivity();
  a.begin(0);
  const send = (seq, created, type, fields, assistantMessageID="msg_one") => {
    if (a.accept(seq)) a.observe(`session.${type}`, {sessionID:"ses_one", assistantMessageID, ...fields},
      created + 50, true, fields?.name === "shell" ? "execute" : "other", created);
  };
  const call = {id:"call_abc"};
  send(5,487,"step.started",{started:23});
  assert.equal(a.snapshot(538,true,[]).step_to_first_output_ms,undefined);
  send(6,490,"step.first-token");
  const read = () => a.snapshot(3600,true,[]);
  assert.equal(read().step_to_first_output_ms,467);
  send(7,492,"tool.input.started",{...call,name:"shell"});
  assert.equal(read().preparing[0].phase,"input");
  send(9,609,"tool.input.ended",call);
  assert.equal(read().preparing[0].phase,"prepared");
  send(10,616,"tool.called",{...call,executed:false});
  assert.equal(read().model_seconds,3);
  assert.equal(read().tools[0].seconds,2);
  send(11,619,"step.streamed");
  send(undefined,757,"tool.progress",call);
  assert.equal(read().model,undefined);
  assert.equal(read().running,1);
  send(12,1126,"tool.success",call);
  send(13,1132,"step.ended");
  send(10,616,"tool.called",call);
  assert.deepEqual(read(),{state:"unknown",seconds:2});
  send(14,1635,"step.started",{started:1159},"msg_two");
  send(undefined,1636,"text.delta",{delta:"late"});
  assert.equal(read().model,"step_started");
  assert.equal(a.observedAt,1685);
  send(15,1641,"step.first-token",{},"msg_two");
  assert.equal(read().step_to_first_output_ms,482);
  send(18,1730,"step.streamed",{},"msg_two");
  assert.equal(read().state,"unknown");
});
