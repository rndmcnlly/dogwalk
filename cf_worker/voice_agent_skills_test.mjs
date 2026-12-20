// Exercise the bundled Manual and the actual model-facing instructions offline.
import assert from "node:assert/strict";
import test from "node:test";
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
      "platform-self-knowledge", "first-call-tour", "retrospective-inquiry"];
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
  assert.match(FRONTEND_INSTRUCTIONS, /preserve exact readbacks and dictation verbatim/);
  assert.match(voiceAgentSkill("precise-transcription").voiceGuidance, /For exact dictation only/);
  assert.doesNotMatch(FRONTEND_INSTRUCTIONS, /Never speak identifiers, URLs|say it in your own words/);
});
