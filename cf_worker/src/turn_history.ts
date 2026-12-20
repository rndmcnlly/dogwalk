// A User's account of observed Prompt Turns. Keep it separate from the small,
// frequently rewritten Managed Session projection and from Orchestrator Memory.
export const TURN_TYPES = `
interface TurnEntry { at: string; kind: string; text: string; count: number; paths: string[] }
interface Turn {
  id: string; alias: string; started: string; ended: string; assignment: string | null;
  outcome: "completed" | "cancelled" | "failed" | "unknown"; failure: string | null;
  partial: boolean; omitted: number; entries: number; changedPaths: number; reportLength: number;
  /** Chronological evidence, up to 10 entries per page. Advance by returned length. Agent statements are claims. */
  history(offset?: number): TurnEntry[];
  /** Paths named by successful edit tools, 32 per page. Not a filesystem diff. */
  changes(offset?: number): string[];
  /** Retained Agent text, 6000 characters per page, offset in characters. */
  report(offset?: number): string;
}
interface LocalTurns { latest(): Turn | null; list(offset?: number): Turn[] }
`;

export const TURN_PRELUDE = `
function __turn(t) {
  const id = t.id;
  return { ...t, history: (i=0) => __call("turns.history",id,i),
    changes: (i=0) => __call("turns.changes",id,i), report: (i=0) => __call("turns.report",id,i) };
}
history.turns = (alias="",offset=0) => __call("turns.list",alias,offset).map(__turn);
history.turn = id => __turn(__call("turns.get",id,0));
sessions.get = alias => {
  const info = __call("sessions.local",alias);
  const list = (offset=0) => __call("turns.attached",alias,offset).map(__turn);
  return { ...info, turns: { list, latest: () => list()[0] ?? null } };
};`;

type Session = {
  alias: string; agentSessionId: string; assignment: string | null; report: string;
  turnStartedAt?: number | null; turnEndedAt?: number | null; turnState: string;
  turnTrace?: {traceId: string} | null; failure: string | null; outcome: string | null;
};
type Entry = { at: string; kind: string; text: string; paths: string[]; count: number };
type Evidence = { entries: Entry[]; changes: string[]; partial: boolean; omitted: number };
const empty = (): Evidence => ({ entries: [], changes: [], partial: false, omitted: 0 });
const iso = (at: number) => new Date(at).toISOString();
const rank = (e: Entry) => ["read","search","fetch","other"].includes(e.kind) ? 0
  : ["edit","execute"].includes(e.kind) ? 1 : ["remark","plan"].includes(e.kind) ? 2 : 3;

// Repeat operations have one record, with a few representative paths. Preserve
// all distinct observed edits separately, even when earlier entries roll off.
function append(e: Evidence, kind: string, text: string, paths: string[], at: number) {
  if (kind === "gap" || kind === "unsettled") e.partial = true;
  const names = paths.map(p => p.slice(0, 300));
  if (kind === "edit") for (const path of names) {
    if (e.changes.includes(path)) continue;
    if (e.changes.length < 256) e.changes.push(path);
    else e.partial = true;
  }
  const last = e.entries.at(-1);
  if (last && last.kind === kind && last.text === text && !["steering","permission","elicitation"].includes(kind)) {
    last.count++;
    last.paths = [...new Set([...last.paths,...names])].slice(0, 4);
    return;
  }
  const limit = kind === "steering" ? 12000 : 700;
  if (text.length > limit || paths.some(p => p.length > 300)) e.partial = true;
  e.entries.push({ kind, text: text.slice(0, limit), paths: names.slice(0, 4), count: 1, at: iso(at) });
  if (e.entries.length > 128) {
    const lowest = Math.min(...e.entries.map(rank));
    e.entries.splice(e.entries.findIndex(item => rank(item) === lowest), 1);
    e.omitted++;
    e.partial = true;
  }
}

export class TurnHistories {
  private sql: SqlStorage;
  constructor(private storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS turn_evidence (
      trace TEXT PRIMARY KEY, evidence TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS turn_history (
      id TEXT PRIMARY KEY, trace TEXT UNIQUE, agent TEXT NOT NULL, alias TEXT NOT NULL,
      summary TEXT NOT NULL, evidence TEXT NOT NULL, report TEXT NOT NULL)`);
  }

  private read(trace: string): Evidence {
    const row = this.sql.exec<{evidence:string}>("SELECT evidence FROM turn_evidence WHERE trace=?",trace).toArray()[0];
    return row ? JSON.parse(row.evidence) : empty();
  }

  observe(s: Session, kind: string, text: string, paths: string[] = [], at = Date.now()) {
    if (!s.turnTrace || s.turnState !== "in_progress") return;
    const trace = s.turnTrace.traceId;
    const e = this.read(trace);
    append(e,kind,text,paths,at);
    // A burst of long corrections must also fit one SQLite row.
    let encoded = JSON.stringify(e);
    while (encoded.length > 400_000 && e.entries.length > 1) {
      e.entries.shift();
      e.omitted++;
      e.partial = true;
      encoded = JSON.stringify(e);
    }
    this.sql.exec("INSERT OR REPLACE INTO turn_evidence VALUES (?,?)", trace, encoded);
  }

  // Synchronous with the session state transition. No model or provider calls.
  finish(s: Session, gap?: string) {
    if (!s.turnTrace || s.turnStartedAt == null) return;
    const trace = s.turnTrace.traceId;
    const e = this.read(trace);
    const end = s.turnEndedAt ?? Date.now();
    if (gap) append(e,"gap",gap,[],end);
    const id = crypto.randomUUID();
    const summary = { id, alias:s.alias, started:iso(s.turnStartedAt), ended:iso(end),
      assignment:s.assignment?.slice(0,12000) ?? null, outcome:s.outcome ?? "unknown",
      failure:s.failure?.slice(0,600) ?? null, partial:e.partial || s.report.length >= 64000 || (s.assignment?.length ?? 0)>12000,
      omitted:e.omitted, entries:e.entries.length, changedPaths:e.changes.length, reportLength:s.report.length };
    this.storage.transactionSync(() => {
      this.sql.exec("INSERT OR IGNORE INTO turn_history VALUES (?,?,?,?,?,?,?)",
        id,trace,s.agentSessionId,s.alias,JSON.stringify(summary),JSON.stringify(e),s.report);
      this.sql.exec("DELETE FROM turn_evidence WHERE trace=?",trace);
      this.sql.exec("DELETE FROM turn_history WHERE rowid IN (SELECT rowid FROM turn_history ORDER BY rowid DESC LIMIT -1 OFFSET 256)");
    });
    const milestones = e.entries.filter(item => ["failed","plan","remark","gap"].includes(item.kind)
      || (item.kind === "execute" && !item.text.endsWith("running a command")))
      .slice(-3).map(item => `${item.kind}: ${item.text.slice(0,160)}${item.count > 1 ? ` (${item.count} times)` : ""}`);
    return { id, partial:summary.partial, edits:e.changes.slice(0,4).map(p=>p.slice(0,100)), milestones };
  }

  query(op: string, args: unknown[], resolve: (alias:string) => string) {
    const [key,offset] = args;
    if (typeof key !== "string" || key.length > 128 || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
      throw Error("Invalid Turn History key or offset");
    if (op === "turns.list" || op === "turns.attached") {
      const attached = op === "turns.attached";
      const where = attached ? "agent=?" : "(?='' OR alias=? COLLATE NOCASE)";
      const params = attached ? [resolve(key)] : [key,key];
      return page(this.sql.exec<{summary:string}>(`SELECT summary FROM turn_history WHERE ${where}
        ORDER BY rowid DESC LIMIT 4 OFFSET ?`,...params,offset).toArray().map(row=>JSON.parse(row.summary)));
    }
    const row = this.sql.exec<{summary:string; evidence:string; report:string}>(
      "SELECT summary,evidence,report FROM turn_history WHERE id=?",key).toArray()[0];
    if (!row) throw Error("Turn History unavailable; use history.turns()");
    if (op === "turns.get") return JSON.parse(row.summary);
    if (op === "turns.report") return row.report.slice(offset,offset+6000);
    const e: Evidence = JSON.parse(row.evidence);
    if (op === "turns.history") return page(e.entries.slice(offset,offset+10));
    if (op === "turns.changes") return e.changes.slice(offset,offset+32);
    throw Error("Unknown Turn History operation");
  }
}

// Leave room for the RPC envelope even for JSON-escaped control characters.
function page<T>(items: T[]): T[] {
  while (items.length > 1 && JSON.stringify(items).length > 130_000) items.pop();
  return items;
}
