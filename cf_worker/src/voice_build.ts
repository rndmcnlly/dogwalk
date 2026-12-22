import type { Env } from "./types";

// Only the stamped voice bundle defines this. Plain Wrangler and test builds
// can still report a Worker version without inventing its source.
declare const DOGWALK_SOURCE: string;

export const DOGWALK_REPOSITORY = "https://github.com/rndmcnlly/dogwalk";

export function voiceBuild(env: Pick<Env, "CF_VERSION_METADATA">) {
  const stamp = typeof DOGWALK_SOURCE === "string" ? DOGWALK_SOURCE : "";
  const match = /^(clean|dirty):([0-9a-f]{40})$/.exec(stamp);
  return {
    worker_version: env.CF_VERSION_METADATA?.id || null,
    uploaded_at: env.CF_VERSION_METADATA?.timestamp || null,
    source: match?.[1] ?? "unknown",
    revision: match?.[1] === "clean" ? match[2] : null,
    dirty_base: match?.[1] === "dirty" ? match[2] : null,
  };
}
