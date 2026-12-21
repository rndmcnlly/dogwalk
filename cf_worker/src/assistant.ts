import { NOTE_PRELUDE, NOTE_TYPES } from "./notebook";
import { SCRATCH_PRELUDE, SCRATCH_TYPES } from "./scratch";
import { FILE_PRELUDE, FILE_TYPES } from "./walker_files";
import { WEB_PRELUDE, WEB_TYPES } from "./walker_web";
import { WATCH_PRELUDE, WATCH_TYPES } from "./walker_watches";
import { TURN_PRELUDE, TURN_TYPES } from "./turn_history";

// Keep these static: the same prefix serves a step, the Memory writer and the
// next greeting. No live observations, user content or per-call handles here.
const SESSION_TYPES = `
interface SessionInfo {
  alias: string; directory: string; report: string; remark: string | null;
  session_state: "creating" | "ready" | "closing" | "closed" | "unavailable";
  turn_state: "idle" | "in_progress" | "stopped" | "failed";
  outcome: "completed" | "cancelled" | "failed" | null;
}
interface Session extends SessionInfo {
  prompt(brief: string): { alias: string; admission_uncertain?: boolean; note: string };
}
declare const sessions: {
  list(): SessionInfo[];
  /** Local only. Finished turns newest first, four per page, even after a rename. */
  get(alias: string): SessionInfo & { turns: LocalTurns };
};
declare function getSandbox(): Promise<{
  sessions: {
    get(alias: string): Session;
    create(alias: string, directory?: string): Session;
  }
}>;`

const SESSION_PRELUDE = `
const sessions = { list: () => __call("sessions.list") };
async function getSandbox() {
  __call("sandbox.connect");
  const wrap = s => ({ ...s, prompt: text => __call("sandbox.prompt", s.alias, text) });
  return { sessions: {
    get: alias => wrap(__call("sandbox.get", alias)),
    create: (alias, directory = ".") => wrap(__call("sandbox.create", alias, directory))
  } };
}`

export const ASSISTANT_TYPES = [NOTE_TYPES, WEB_TYPES, WATCH_TYPES, FILE_TYPES, SESSION_TYPES, TURN_TYPES, SCRATCH_TYPES].join("\n");
export const ASSISTANT_PRELUDE = [NOTE_PRELUDE, WEB_PRELUDE, WATCH_PRELUDE, FILE_PRELUDE, SESSION_PRELUDE, TURN_PRELUDE, SCRATCH_PRELUDE].join("\n");

export const ASSISTANT_TOOL = {
  type: "function", name: "execute",
  description: `Run a short strict TypeScript function body. Use top-level await and return. Return compact data, never methods. Check array indices for undefined. No casts, non-null assertions, explicit any, imports, shell or raw network. The full program is checked before any action. Fix type errors; runtime errors can follow successful writes, so inspect before retrying. Only these application interfaces are available:\n${ASSISTANT_TYPES}`,
  parameters: {
    type: "object", properties: { source: { type: "string" } },
    required: ["source"], additionalProperties: false,
  },
} as const;
