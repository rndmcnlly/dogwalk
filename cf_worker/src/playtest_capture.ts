// Independent, time-limited research capture. Never expose these objects to
// the Voice Agent, the Sandbox, or any Worker HTTP route.
import type { Env } from "./types";

export function playtestCapture(env: Env, root: boolean, callSid: string,
  keep: (p: Promise<void>) => void, failed: () => void) {
  const bucket = env.PLAYTEST_AUDIO;
  const until = Date.parse(env.ROOT_CAPTURE_UNTIL ?? "");
  if (!root || !bucket || !(Date.now() < until)) return;
  const prefix = `${callSid}/${Date.now()}-${crypto.randomUUID()}`;
  let buffer: string[] = [];
  let length = 0, sequence = 0, pending = 0;
  function flush() {
    if (!buffer.length) return;
    const key = `${prefix}/${String(sequence++).padStart(5,"0")}.jsonl`;
    const chunk = buffer;
    buffer = [];
    length = 0;
    if (pending >= 2) return failed();
    pending++;
    keep(Promise.resolve().then(async () => {
      await bucket!.put(key, chunk.join(""));
    }).catch(failed).finally(() => { pending--; }));
  }
  return {
    flush,
    append(message: Record<string, unknown>, receivedMs: number) {
      if (receivedMs >= until) return;
      const role = message.type === "session.input_audio.append" ? "caller"
        : message.type === "session.output_audio.delta" ? "voice" : null;
      if (!role) return;
      const pcm = role === "caller" ? message.audio : message.delta;
      if (typeof pcm !== "string" || !pcm || pcm.length > 64000) return;
      const line = JSON.stringify({role, receivedMs, pcm,
        startMs: typeof message.start_ms === "number" ? message.start_ms : undefined,
        endMs: typeof message.end_ms === "number" ? message.end_ms : undefined}) + "\n";
      buffer.push(line);
      length += line.length;
      if (length >= 1024 * 1024) flush();
    },
  };
}
