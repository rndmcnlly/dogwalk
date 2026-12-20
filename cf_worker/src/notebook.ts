// Private to one VoiceSession. KV lives alongside the User's Memory, so the
// existing forget operation also erases Notes. Compaction never touches them.
export const NOTE_TYPES = `
interface Note { id: string; title: string; text: string; created: string; updated: string; revision: number }
interface Excerpt { role: "caller" | "voice"; text: string; startMs: number; endMs: number; silenceBeforeSeconds?: number }
interface Conversation { ended: string; count: number; preview: string }
declare const notebook: {
  search(words?: string, offset?: number): Note[]; // 4 at a time, newest first; literal substring, case insensitive
  get(id: string): Note;
  create(title: string, text: string): Note;
  edit(id: string, revision: number, title: string, text: string): Note;
  remove(id: string, revision: number): boolean;
};
declare const history: {
  /** Last 256 finished turns across sessions, newest first, four per page. Optional alias at turn end, including closed sessions and reused aliases. */
  turns(alias?: string, offset?: number): Turn[];
  turn(id: string): Turn;
  calls(sinceISO?: string, beforeISO?: string): Conversation[]; // up to ten retained voice sessions, newest first
  read(ended: string, offset?: number): Excerpt[]; // ten entries starting at index offset
  search(words: string, sinceISO?: string): (Excerpt & {ended: string})[];
  current(): Excerpt[];
};`

export const NOTE_PRELUDE = `
const notebook = {
  search: (q = "", offset = 0) => __call("notes.search", q, offset),
  get: id => __call("notes.get", id),
  create: (title, text) => __call("notes.create", title, text),
  edit: (id, rev, title, text) => __call("notes.edit", id, rev, title, text),
  remove: (id, rev) => __call("notes.remove", id, rev)
};
const history = {
  calls: (since = "", before = "") => __call("history.calls", since, before),
  read: (ended, offset = 0) => __call("history.read", ended, offset),
  search: (q, since = "") => __call("history.search", q, since),
  current: () => __call("history.current")
};`

interface Note {
  id: string; title: string; text: string; created: string; updated: string; revision: number;
}
interface Excerpt { role: "caller" | "voice"; text: string; startMs: number; endMs: number; silenceBeforeSeconds?: number }
interface Transcript { ended_at: string; entries: Excerpt[] }

export function field(value: unknown, max: number, optional = false): string {
  if (typeof value !== "string" || value.length > max || (!optional && !value.trim()))
    throw Error(`Expected ${optional ? "a" : "a nonempty"} string up to ${max} characters`);
  return value;
}

function date(value: unknown, fallback: number): number {
  if (value === "") return fallback;
  const ms = Date.parse(field(value, 40));
  if (!Number.isFinite(ms)) throw Error("Use an ISO date or timestamp");
  return ms;
}

const excerpt = ({ role, text, startMs, endMs, silenceBeforeSeconds }: Excerpt) =>
  ({ role, text, startMs, endMs, silenceBeforeSeconds });

function offset(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw Error("Invalid offset");
  return value;
}

export async function personal(storage: DurableObjectStorage, current: Excerpt[], op: string,
  args: unknown[], checkWrite: () => void): Promise<unknown> {
  if (op === "history.current") return current.map(excerpt);
  if (op === "history.read") {
    const saved = await storage.get<Transcript[]>("call_transcripts") ?? [];
    const call = saved.find(c => c.ended_at === args[0]);
    if (!call) throw Error("Unknown conversation; use history.calls()");
    const start = offset(args[1]);
    return call.entries.slice(start, start + 10).map(excerpt);
  }
  if (op === "history.calls" || op === "history.search") {
    const search = op === "history.search";
    const since = date(args[search ? 1 : 0], -Infinity);
    const before = search ? Infinity : date(args[1], Infinity);
    const saved = await storage.get<Transcript[]>("call_transcripts") ?? [];
    const calls = saved.filter(c => Date.parse(c.ended_at) >= since && Date.parse(c.ended_at) < before).reverse();
    if (!search) return calls.map(c => ({
      ended: c.ended_at, count: c.entries.length,
      preview: c.entries.filter(e => e.role === "caller").map(e => e.text).join(" ").slice(0, 300),
    }));
    // Literal matching on the original string preserves offsets across case folding.
    const literal = new RegExp(field(args[0], 256).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
    return calls.flatMap(c => c.entries.flatMap(e => {
      const hit = literal.exec(e.text);
      if (!hit) return [];
      return [{ ended: c.ended_at, ...excerpt(e),
        text: e.text.slice(Math.max(0, hit.index - 200), hit.index + hit[0].length + 200) }];
    })).slice(0, 40);
  }
  const prefix = "note:";
  if (op === "notes.search") {
    const q = field(args[0], 256, true).toLowerCase();
    const start = offset(args[1]);
    const notes = await storage.list<Note>({ prefix });
    return [...notes.values()].filter(n => `${n.title}\n${n.text}`.toLowerCase().includes(q))
      .sort((a, b) => b.updated.localeCompare(a.updated)).slice(start, start + 4);
  }
  const create = op === "notes.create";
  const id = create ? crypto.randomUUID() : field(args[0], 64);
  const key = prefix + id;
  if (op === "notes.get") {
    const note = await storage.get<Note>(key);
    if (!note) throw Error("Note not found");
    return note;
  }
  if (!create && op !== "notes.edit" && op !== "notes.remove") throw Error("Unknown Notebook operation");
  return storage.transaction(async tx => {
    const previous = create ? undefined : await tx.get<Note>(key);
    if (!create && (!previous || previous.revision !== args[1])) throw Error("Note changed or missing. Read again.");
    if (create && (await tx.list({ prefix, limit: 256 })).size >= 256) throw Error("Notebook full (256 Notes)");
    checkWrite();
    if (op === "notes.remove") return tx.delete(key);
    const now = new Date().toISOString();
    const note: Note = {
      id, title: field(args[create ? 0 : 2], 160), text: field(args[create ? 1 : 3], 16_000),
      created: previous?.created ?? now, updated: now, revision: (previous?.revision ?? 0) + 1,
    };
    await tx.put(key, note);
    return note;
  });
}
