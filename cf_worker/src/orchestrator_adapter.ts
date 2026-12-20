import catalog from "./orchestrator_models.json" with {type:"json"};
import type { Env } from "./types";

// A Responses-compatible host can serve a familiar model name without
// implementing OpenAI extensions. Default to the portable HTTP tool loop there.
export function orchestratorEndpoint(env: Partial<Env>) {
  const base = (env.ORCHESTRATOR_API_BASE ?? catalog.openai.base).replace(/\/$/, "");
  const url = new URL(base);
  const model = env.ORCHESTRATOR_MODEL ?? catalog.defaultModel;
  const openAI = url.origin === new URL(catalog.openai.base).origin;
  const entry: {input:number; features?:string[]; efforts?:string[]} | undefined = Object.hasOwn(catalog.openai.models,model)
    ? catalog.openai.models[model as keyof typeof catalog.openai.models] : undefined;
  if (openAI && !entry) throw Error(`Unsupported Orchestrator model: ${model}`);
  const features = new Set(openAI ? catalog.openai.features : []);
  if (openAI) for (const name of entry?.features ?? []) features.add(name);
  const effort = env.ORCHESTRATOR_REASONING_EFFORT ?? (openAI ? catalog.defaultEffort : undefined);
  if (openAI && !catalog.efforts.includes(effort ?? "") && !entry?.efforts?.includes(effort ?? ""))
    throw Error(`Unsupported reasoning effort for ${model}: ${effort}`);
  const media = [
    features.has("image") && "PNG, JPEG, WebP, static GIF",
    features.has("pdf") && "PDF",
    features.has("audio") && "WAV, MP3, M4A, OGG (personal recordings: 30s from start_seconds)",
    features.has("video") && "Workspace MP4/MOV/WebM via native video reads",
  ].filter(Boolean).join("; ");
  return {
    base, model, host:url.hostname, port:Number(url.port || (url.protocol === "https:" ? 443 : 80)),
    effort, features, media, priceModel: openAI ? model : env.ORCHESTRATOR_PRICE_MODEL,
    reasoning: effort ? {reasoning:{effort}} : {},
    include: features.has("encryptedReasoning") ? {include:["reasoning.encrypted_content"]} : {},
  };
}

export type OrchestratorEndpoint = ReturnType<typeof orchestratorEndpoint>;
