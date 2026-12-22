import type { Listener, MeterReview } from "./auditor.ts";
import { monoWav, toBase64 } from "./pcm.ts";

export const HELIUM = "gemini-helium";
const url = `https://generativelanguage.googleapis.com/v1beta/models/${HELIUM}:generateContent`;
const schema = {
  type: "object", required: ["kind"], additionalProperties: false,
  properties: {
    kind: { type: "string", enum: ["silent", "finding", "urgent"] },
    text: { type: "string" }, note: { type: "string" }, missed_speech: { type: "boolean" },
  },
};

// Normalize only numeric counts. Google includes cached tokens in the prompt
// and bills thinking tokens even when there are no visible answer tokens.
function usage(raw: Record<string, unknown> | undefined) {
  if (!raw) return null;
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
  const input = count(raw.promptTokenCount), reasoning = count(raw.thoughtsTokenCount);
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: Math.min(input, count(raw.cachedContentTokenCount)) },
    output_tokens: Math.max(count(raw.totalTokenCount) - input, count(raw.candidatesTokenCount) + reasoning),
    output_tokens_details: { reasoning_tokens: reasoning },
  };
}

function audio(pcm: Uint8Array) {
  return { inlineData: { mimeType: "audio/wav", data: toBase64(monoWav([pcm], 8000)) } };
}

export function geminiListener(key: string, instructions: string, metered: MeterReview): Listener {
  let tail: Uint8Array | undefined;
  let callerOnly = false;
  let pending: AbortController | undefined;
  let closed = false;
  return {
    async review(window) {
      if (closed) throw Error("Auditor closed");
      const start = Date.now();
      const pcm = Uint8Array.from(atob(window.audio), c => c.charCodeAt(0));
      const previous = window.caller_only === callerOnly ? tail : undefined;
      callerOnly = window.caller_only;
      tail = undefined; // Never bridge a failed review with stale audio.
      const parts = [
        ...(previous ? [{ text: "Prior audio for continuity only. Do not report on it again." }, audio(previous)] : []),
        { text: JSON.stringify({ trigger: window.trigger, transcript: window.transcript,
          missing_audio_frames: window.dropped, caller_only: callerOnly, prior_observations: window.notes }) },
        audio(pcm),
      ];
      const controller = pending = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15_000);
      try {
        const response = await fetch(url, {
          // workerd supports manual and follow. Never forward the credential or audio.
          method: "POST", signal: controller.signal, redirect: "manual",
          headers: { "content-type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: instructions }] },
            contents: [{ role: "user", parts }],
            generationConfig: { thinkingConfig: { thinkingLevel: "MINIMAL" }, maxOutputTokens: 768,
              responseMimeType: "application/json", responseJsonSchema: schema },
          }),
        });
        const result = await response.json<{
          usageMetadata?: Record<string, unknown>;
          candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
        }>();
        const candidate = result.candidates?.[0];
        const complete = response.ok && candidate?.finishReason === "STOP";
        metered(HELIUM, usage(result.usageMetadata), { trigger: window.trigger, seconds: window.seconds,
          input_cutoff_ms: window.input_cutoff_ms, dropped: window.dropped, ms: Date.now() - start,
          continued: false, overlap_seconds: (previous?.length ?? 0) / 16000, failed: !complete });
        if (!complete || controller.signal.aborted) throw Error("Incomplete Auditor review");
        const text = candidate.content?.parts?.filter(p => !p.thought).map(p => p.text ?? "").join("");
        if (!text) throw Error("Missing Auditor result");
        tail = pcm.slice(-6 * 16000);
        return text;
      } finally {
        clearTimeout(timeout);
        pending = undefined;
      }
    },
    close() {
      closed = true;
      pending?.abort();
      tail = undefined;
    },
  };
}
