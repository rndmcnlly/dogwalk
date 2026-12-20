import type WalkerWorker from "./walker_worker";

export type WalkerResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { kind: string; message: string; line?: number; column?: number } };

// Only this adapter runs in the Voice Session. Keep compiler, VM, and guest
// values in a separate isolate. JSON prevents RPC capabilities crossing back.
export async function runWalker(
  source: string, declarations: string, prelude: string,
  invoke: (op: string, args: unknown[]) => Promise<unknown>,
  env: { WALKER?: Service<WalkerWorker> } = {},
): Promise<WalkerResult> {
  const fail = (kind: string, message: string): WalkerResult => ({ ok: false, error: { kind, message } });
  if (!env.WALKER) return fail("Unavailable", "Walker service unavailable.");
  if (source.length > 16_384) return fail("Limit", "Script exceeds 16384 characters.");
  let active = true;
  let calls = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = env.WALKER.run(source, declarations, prelude, async (request: string) => {
      if (!active || ++calls > 32 || request.length > 32_768) throw new Error("Walker call limit exceeded.");
      const [op, args] = JSON.parse(request);
      if (typeof op !== "string" || !Array.isArray(args)) throw new Error("Invalid Walker call.");
      const response = JSON.stringify({ value: await invoke(op, args) });
      // Four maximal serialized create requests plus UUIDs, timestamps and revisions.
      if (response.length > 4 * (32_768 + 1024)) throw new Error("Walker operation result too large.");
      return response;
    });
    const deadline = new Promise<never>((_, reject) => {
      // Allow the VM's 45 s budget plus compilation and RPC overhead.
      timer = setTimeout(() => reject(new Error("Walker deadline exceeded.")), 50_000);
    });
    return JSON.parse(await Promise.race([result, deadline]));
  } catch {
    return fail("Unavailable", "Walker exceeded its limits or the service failed. Earlier operations may have run.");
  } finally {
    active = false;
    clearTimeout(timer);
  }
}
