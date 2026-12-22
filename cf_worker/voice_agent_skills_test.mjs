// Exercise the bundled Manual and the actual model-facing instructions offline.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceStamp, voiceDeployArgs } from "./deploy_voice.mjs";
import { build } from "esbuild";
import catalog from "./src/orchestrator_models.json" with { type: "json" };

const { outputFiles } = await build({
  stdin: {
    contents: `export * from "./src/voice_agent_skills";
               export { FRONTEND_INSTRUCTIONS, VoiceSession } from "./src/voice_session";`,
    resolveDir: import.meta.dirname,
  },
  bundle: true, write: false, format: "esm", loader: { ".pcm": "binary", ".md": "text" },
});
const { voiceAgentSkill, voiceAgentSkillReference, FRONTEND_INSTRUCTIONS, VoiceSession } =
  await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

function instructions(env) {
  const worker = Object.assign(Object.create(VoiceSession.prototype), { env, pinnedMemory: () => [] });
  const req = worker.orchestratorRequestBody([], {});
  return req.instructions ?? req.input[0].content[0].text;
}

test("Manual exposes triggers only, with motion guidance limited to video profiles", () => {
  const profiles = Object.keys(catalog.openai.models).map(ORCHESTRATOR_MODEL => ({ ORCHESTRATOR_MODEL }));
  profiles.push({ ORCHESTRATOR_API_BASE: "https://example.org/v1" });
  for (const profile of profiles) {
    const text = instructions(profile);
    assert.match(text, /Orchestrator Manual/);
    const names = ["whiteboard", "pair-browser", "precise-transcription", "device-authorization",
      "platform-self-knowledge", "first-call-tour", "retrospective-inquiry", "pronunciation"];
    if (catalog.openai.models[profile.ORCHESTRATOR_MODEL]?.features?.includes("video")) names.push("motion-perception");
    else assert(!text.includes("motion-perception"));
    for (const name of names) {
      const skill = voiceAgentSkill(name, names.includes("motion-perception"));
      assert(text.includes(`- ${name}: ${skill.description}`), name);
      assert(skill.body && !text.includes(skill.body), name);
      assert(!skill.body.includes("## Voice Frontend guidance"));
    }
  }
  assert.throws(() => voiceAgentSkill("motion-perception"), /unknown Voice Agent Skill/);
  assert.match(voiceAgentSkill("motion-perception", true).body, /observed timestamps/);
});

test("Whiteboard loads speech guidance separately and reads only the selected section", () => {
  const board = voiceAgentSkill("whiteboard");
  assert(board.voiceGuidance && !board.body.includes(board.voiceGuidance));
  assert(!("references" in board));
  assert.match(board.body, /whiteboard-reference\.md:[\s\S]*Chart example/);
  assert(!board.body.includes("BarChart("));
  const chart = voiceAgentSkillReference("whiteboard", "whiteboard-reference.md", "Chart example");
  assert.match(chart, /^## Chart example[\s\S]*BarChart\(/);
  assert(!chart.includes("Preview("));
  assert.throws(() => voiceAgentSkillReference("whiteboard", "DOMAIN.md", "Memory"), /no reference/);
  assert.match(voiceAgentSkillReference("platform-self-knowledge", "DOMAIN.md", "Orchestrator Manual"),
    /^### Orchestrator Manual/);
});

test("exact speech survives ordinary paraphrase guidance", () => {
  assert.doesNotMatch(FRONTEND_INSTRUCTIONS,/你好/);
  assert.match(voiceAgentSkill("pronunciation").voiceGuidance,/ní hǎo/);
  assert.match(FRONTEND_INSTRUCTIONS, /preserve exact readbacks and dictation verbatim/);
  assert.match(voiceAgentSkill("precise-transcription").voiceGuidance, /For exact dictation only/);
  assert.doesNotMatch(FRONTEND_INSTRUCTIONS, /Never speak identifiers, URLs|say it in your own words/);
});

test("deploy stamp pins clean source only, including in a detached checkout", async t => {
  const root = mkdtempSync(join(tmpdir(), "dogwalk-stamp-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  async function inspect(stamp) {
    const [, , define] = voiceDeployArgs(stamp);
    const [key, value] = [define.slice(0, define.indexOf(":")), define.slice(define.indexOf(":") + 1)];
    const result = await build({ entryPoints: ["src/voice_build.ts"], absWorkingDir: import.meta.dirname,
      bundle: true, write: false, format: "esm", define: { [key]: value } });
    const module = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString("base64")}`);
    return module.voiceBuild({});
  }
  assert.equal(sourceStamp(root), "unknown");
  git("init", "-q");
  assert.equal(sourceStamp(root), "unknown");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "--allow-empty", "-qm", "base");
  git("checkout", "-q", "--detach");
  const revision = git("rev-parse", "HEAD");
  assert.equal((await inspect(sourceStamp(root))).revision, revision);
  writeFileSync(`${root}/local`, "edit");
  const dirty = await inspect(sourceStamp(root));
  assert.equal(dirty.revision, null);
  assert.equal(dirty.dirty_base, revision);
  git("add", "local");
  assert.equal(sourceStamp(root), `dirty:${revision}`);
  assert.equal((await inspect("clean:truncated")).source, "unknown");
});

test("platform load reports this Worker and skips reconnects without leaking call IDs", async () => {
  const prior = { worker_version: "previous" };
  const marks = [{ call_sid: "private-before", voice_build: prior }, { call_sid: "private-now" }, { call_sid: "private-now" }];
  const worker = Object.assign(Object.create(VoiceSession.prototype), {
    env: { CF_VERSION_METADATA: { id: "running", timestamp: "2026-12-01T00:00:00Z", tag: "ignored" } },
    callSid: "private-now", liveSessionId: "active", liveAttached: true, activeIdentity: async () => true,
    state: { storage: { get: async key => key === "call_marks" ? marks : undefined } }, record: async () => {},
  });
  const load = () => worker.executeOrchestratorToolInner({
    name: "load_voice_agent_skill", arguments: JSON.stringify({ name: "platform-self-knowledge" }),
  }, 0);
  const result = await load();
  assert.equal(result.repository, "https://github.com/rndmcnlly/dogwalk");
  assert.deepEqual(result.running_voice_worker, { worker_version: "running", uploaded_at: "2026-12-01T00:00:00Z",
    source: "unknown", revision: null, dirty_base: null });
  assert.deepEqual(result.previous_call_voice_worker, prior);
  assert.doesNotMatch(JSON.stringify(result), /private-before|private-now/);
  assert(result.guidance.length < 8000, `Manual length ${result.guidance.length}`);
  marks.splice(1, 0, { call_sid: "unobserved-build" });
  assert.equal((await load()).previous_call_voice_worker, null);
  assert.match(instructions({}), /load platform-self-knowledge before answering/);
});
