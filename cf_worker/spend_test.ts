// Spend ledger pricing and the Opening's budget clause: node --experimental-strip-types cf_worker/spend_test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { budgetClause, canOfferRecovery, currentCallCost, liveCost, monthStart, responseUsage, tokenCost } from "./src/spend.ts";
import type { Env } from "./src/types.ts";

assert.equal(canOfferRecovery(38), false);
assert.equal(canOfferRecovery(39), true);

// The prompt-caching guide's own example, at gpt-6.1-sol's prices: 1,000 ordinary, 4,000 cached,
// 3,000 written for 30 minutes and 4,000 for 12 hours, plus 500 output.
const usage = responseUsage({
  input_tokens: 12_000, output_tokens: 500, output_tokens_details: { reasoning_tokens: 200 },
  input_tokens_details: { cached_tokens: 4_000, cache_write_tokens: 7_000,
    cache_write_tokens_details: { ttl_30m_tokens: 3_000, ttl_12h_tokens: 4_000 } },
});
const expected = (1_000 * 2 + 4_000 * 0.1 + 3_000 * 1.25 * 2 + 4_000 * 2.5 * 2 + 500 * 10) / 1_000_000;
assert.ok(Math.abs(tokenCost("gpt-6.1-sol", usage)! - expected) < 1e-12);
for (const [tokens, input, cached, shortWrite, longWrite, output] of [
  [272_000, 8, 0.4, 10, 20, 40],
  [272_001, 16, 0.8, 20, 40, 60],
]) {
  const cost = ((tokens - 11_000) * input + 4_000 * cached + 3_000 * shortWrite
    + 4_000 * longWrite + 500 * output) / 1e6;
  assert.ok(Math.abs(tokenCost("gpt-6.3-astra", { ...usage, input_tokens: tokens })! - cost) < 1e-12);
  assert.ok(Math.abs(tokenCost("gpt-6.1-terra", { ...usage, input_tokens: tokens })! - cost / 8) < 1e-12);
}
assert.equal(tokenCost("gpt-6-luna", {input_tokens: 300_000, output_tokens: 1000}), 0.06075);

// Writes without a lifetime split are priced as 30-minute writes; content never survives.
const plain = responseUsage({ input_tokens: 100, output_tokens: 0, input_tokens_details: { cache_write_tokens: 100 }, text: "secret" })!;
assert.equal(tokenCost("gpt-6.1-sol", plain), 100 * 1.25 * 2 / 1_000_000);
assert.ok(!("text" in plain));
// Before #54 the details were dropped, so cached tokens read as 0.
assert.equal((plain.input_tokens_details as Record<string, number>).cached_tokens, 0);

assert.equal(tokenCost("unknown-model", usage), null);
assert.equal(responseUsage({ input_tokens: 0, output_tokens: 0 }), null);
assert.equal(liveCost(60), 0.05);
assert.equal(liveCost(-5), 0);

assert.equal(budgetClause({ budget_usd: 80, month_usd: 59 }), null);
assert.equal(budgetClause({ budget_usd: 80, month_usd: 61.4 }), "Dogwalk has used about 61 of its 80 dollar budget this month.");
assert.match(budgetClause({ budget_usd: 80, month_usd: 80.2 })!, /used its 80 dollar budget/);
assert.equal(budgetClause({ budget_usd: null, month_usd: 500 }), null);

assert.equal(monthStart(new Date(Date.UTC(2026, 10, 13, 18))), Date.UTC(2026, 10, 1) / 1000);

// Exercise the actual D1 query with SQLite and the Worker's schema.
const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
const env = { DB: { prepare: (sql: string) => ({ bind: (sid: string) => ({
  all: () => ({ results: db.prepare(sql).all({ "?1": sid }) }),
}) }) } } as unknown as Env;
db.exec(`INSERT INTO voice_calls (call_sid, phone_number, status, started_at, last_activity_at)
         VALUES ('root', 'caller', 'in-progress', 100, 100)`);
const activity = db.prepare(`INSERT INTO call_activity (call_sid, ts, source, direction, event, detail)
  VALUES ('root', ?, 'voice', 'internal', ?, json_object('live_session_id', ?))`);
const spend = db.prepare("INSERT INTO spend (call_sid, ts, component, usd, detail) VALUES (?, 110, ?, ?, ?)");
const clock = Date.now;
try {
  Date.now = () => 101_000;
  env.ORCHESTRATOR_MODEL = "gpt-6.2-sol";
  assert.equal((await currentCallCost(env, "root")).voice_frontend_usd, 0.0008);
  activity.run(101, "voice.live.attached", "first");
  assert.deepEqual(await currentCallCost(env, "root"), {
    elapsed_seconds: 1, orchestrator_model:"gpt-6.2-sol", orchestrator_usd: 0, voice_frontend_usd: 0, twilio_usd: 0.0125, total_usd: 0.0125,
    agent_inference_usd: 0, combined_usd: 0.0125, auditor_usd: 0, auditor_models: [],
  });
  env.AUDITOR_MODEL = "unpriced";
  const unknown = await currentCallCost(env, "root");
  assert.equal(unknown.auditor_usd, null);
  assert.equal(unknown.total_usd, null);
  assert.equal(unknown.combined_usd, null);
  assert.equal(unknown.orchestrator_usd, 0);
  assert.equal(unknown.agent_inference_usd, 0);
  env.AUDITOR_MODEL = "gpt-6-luna";
  for (const purpose of ["prewarm", "greeting", "step", "memory"]) {
    spend.run("root", "orchestrator", 0.01, JSON.stringify({ model: "gpt-6.3-astra", purpose }));
  }
  spend.run("other", "orchestrator", 10, '{"model":"gpt-6.3-astra"}');
  spend.run("root", "orchestrator", 0.01, '{"model":"gpt-6.2-sol"}');
  spend.run("root", "sandbox_agents", 0.5, null);
  spend.run("root", "sandbox_agents", 2, null);
  spend.run("other", "sandbox_agents", 10, null);
  spend.run(null, "sandbox_agents", 10, null);
  spend.run("root", "baseline", 10, null);
  for (const seconds of [10, 20]) spend.run("root", "voice_frontend", liveCost(seconds), '{"live_session_id":"first"}');
  Date.now = () => 161_000; // 61 seconds inbound, exactly one minute on SIP.
  assert.deepEqual(await currentCallCost(env, "root"), {
    elapsed_seconds: 61, orchestrator_model:"gpt-6.2-sol", orchestrator_usd: 0.05, voice_frontend_usd: 0.05, twilio_usd: 0.021, total_usd: 0.121,
    agent_inference_usd: 2.5, combined_usd: 2.621, auditor_usd: 0, auditor_models: [],
  });
  Date.now = () => 162_000;
  assert.equal((await currentCallCost(env, "root")).twilio_usd, 0.025);
  activity.run(162, "voice.live.detached", "first");
  activity.run(180, "voice.live.attached", "second");
  Date.now = () => 190_000; // 71 Live seconds, three SIP minutes, two inbound minutes.
  assert.deepEqual(await currentCallCost(env, "root"), {
    elapsed_seconds: 90, orchestrator_model:"gpt-6.2-sol", orchestrator_usd: 0.05, voice_frontend_usd: 0.0592, twilio_usd: 0.029, total_usd: 0.1382,
    agent_inference_usd: 2.5, combined_usd: 2.6382, auditor_usd: 0, auditor_models: [],
  });
  for (const sid of ["root","root","other"])
    spend.run(sid, "orchestrator", 0.02, '{"model":"listener","purpose":"auditor"}');
  env.AUDITOR_MODEL = "gemini-helium";
  const split = await currentCallCost(env, "root");
  assert.deepEqual(split.auditor_models, ["listener"]);
  assert.equal(split.auditor_usd, 0.04);
  assert.equal(split.orchestrator_usd, 0.05);
  assert.equal(split.total_usd, 0.1782);
  assert.equal(split.combined_usd, 2.6782);
  spend.run("root", "voice_frontend", liveCost(11), '{"live_session_id":"second"}');
  assert.equal((await currentCallCost(env, "root")).voice_frontend_usd, 0.06);
  env.ORCHESTRATOR_API_BASE = "https://example.org/v1";
  assert.equal((await currentCallCost(env,"root")).orchestrator_usd,null);
  env.ORCHESTRATOR_MODEL = "unknown";
  assert.equal((await currentCallCost(env,"root")).total_usd,null);
  assert.equal((await currentCallCost(env,"root")).combined_usd,null);
  assert.equal((await currentCallCost(env,"root")).agent_inference_usd,2.5);
  await assert.rejects(currentCallCost(env, "other"), /unavailable/);
  db.exec("UPDATE voice_calls SET ended_at = 190");
  await assert.rejects(currentCallCost(env, "root"), /unavailable/);
} finally {
  Date.now = clock;
  db.close();
}
console.log("spend_test ok");
