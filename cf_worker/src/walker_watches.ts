// Guest programs end at registration. Only bounded data and host timers survive.
export const WATCH_TYPES = `
type Watch = {
  name: string; delivery: "wake" | "cue"; pendingCue: boolean;
  trigger: { seconds: number; dueAtMs: number } | { alias: string; literal: string };
};
// One-shot, this live call only. 8 active, 32 registrations. Names: 1-48 characters.
// Default wake: watch_fired for judgment. Only use cue when requested: fixed speech
// ("Time's up." or "The activity you asked about was mentioned."), no substitutions.
declare const watches: {
  after(name: string, seconds: number, delivery?: "wake" | "cue"): Watch; // integer 1-3600
  // Future remarks, plan steps and tool status, even when unfollowed. Case-insensitive
  // literal substring (1-120 characters, first 1024 of each update); a mention
  // does not establish an outcome.
  activity(name: string, alias: string, literal: string, delivery?: "wake" | "cue"): Watch;
  list(): Watch[];
  cancel(name: string): boolean;
};
`;

export const WATCH_PRELUDE = `
const watches = {
  after: (...args) => __call("watches.after", ...args),
  activity: (...args) => __call("watches.activity", ...args),
  list: (...args) => __call("watches.list", ...args),
  cancel: (...args) => __call("watches.cancel", ...args)
};
`;

type Session = { id: string; alias: string };
type Trigger = { seconds: number; dueAtMs: number } | { session: Session; literal: string };
type Watch = {
  name: string;
  delivery: "cue" | "wake";
  trigger: Trigger;
  firedAt?: number;
  timer?: ReturnType<typeof setTimeout>;
};

function describe({ name, delivery, trigger, firedAt }: Watch) {
  return { name, delivery, pendingCue: firedAt !== undefined,
    trigger: "session" in trigger ? { alias: trigger.session.alias, literal: trigger.literal } : { ...trigger } };
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.length > max || !value.trim() || /\p{Cc}/u.test(value))
    throw new Error(`${field} must be 1-${max} characters on one line`);
  return value;
}

type WatchHost = {
  resolve(alias: string): Session;
  cue(words: string): boolean;
  report(event: string, wake: boolean): void;
  staleMs: number;
};

export class CallWatches {
  private active = new Map<string, Watch>();
  private registrations = 0;
  private readonly host: WatchHost;

  constructor(host: WatchHost) {
    this.host = host;
  }

  call(op: string, args: unknown[]): unknown {
    if (op === "watches.list" && !args.length) return Array.from(this.active.values(), describe);
    const name = text(args[0], "watch name", 48).trim();
    if (op === "watches.cancel" && args.length === 1) return this.cancel(name);
    const after = op === "watches.after";
    const required = after ? 2 : 3;
    if ((!after && op !== "watches.activity") || args.length < required || args.length > required + 1)
      throw new Error("Invalid watch operation or arguments");
    if (this.active.has(name)) throw new Error("Watch name in use; cancel it first");
    if (this.active.size >= 8 || this.registrations >= 32) throw new Error("Watch limit: 8 active, 32 registrations per call");
    const delivery = args[required] === undefined ? "wake" : args[required];
    if (delivery !== "wake" && delivery !== "cue") throw new Error("Expected wake or cue");
    let trigger: Trigger;
    if (after) {
      const seconds = args[1];
      if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > 3600)
        throw new Error("Expected 1-3600 whole seconds");
      trigger = { seconds, dueAtMs: Date.now() + seconds * 1000 };
    } else {
      trigger = { session: this.host.resolve(text(args[1], "alias", 100)), literal: text(args[2], "literal", 120) };
    }
    const watch: Watch = { name, trigger, delivery };
    if ("seconds" in trigger) watch.timer = setTimeout(() => this.fire(watch, trigger.dueAtMs), trigger.seconds * 1000);
    this.active.set(name, watch);
    this.registrations++;
    return describe(watch);
  }

  observe(session: Session, summary: string): void {
    if (!this.active.size) return;
    const sample = summary.slice(0, 1024).toLowerCase();
    for (const watch of this.active.values()) {
      const t = watch.trigger;
      if (watch.firedAt === undefined && "session" in t && t.session.id === session.id
        && sample.includes(t.literal.toLowerCase())) this.fire(watch, Date.now());
    }
  }

  closed(session: Session): void {
    for (const watch of this.active.values()) {
      const t = watch.trigger;
      if ("session" in t && t.session.id === session.id) this.finish(watch, "session_closed");
    }
  }

  reset(): void {
    for (const name of this.active.keys()) this.cancel(name);
    this.registrations = 0;
  }

  private cancel(name: string): boolean {
    const watch = this.active.get(name);
    if (!watch) return false;
    clearTimeout(watch.timer);
    return this.active.delete(name);
  }

  private fire(watch: Watch, at: number): void {
    // A stale callback must never affect a replacement with the same name.
    if (this.active.get(watch.name) !== watch) return;
    if (watch.delivery === "wake") return this.finish(watch, "wake");
    if (Date.now() - at >= this.host.staleMs) return this.finish(watch, "cue_expired");
    const words = "seconds" in watch.trigger ? "Time's up." : "The activity you asked about was mentioned.";
    if (this.host.cue(words)) return this.finish(watch, "cue_requested");
    watch.firedAt = at;
    watch.timer = setTimeout(() => this.fire(watch, at), 500);
  }

  private finish(watch: Watch, outcome: "wake" | "cue_requested" | "cue_expired" | "session_closed"): void {
    this.cancel(watch.name);
    const { name, trigger } = describe(watch);
    // Neither a match nor its source text is an instruction or proof of success.
    this.host.report(`[harness event] watch_fired: ${JSON.stringify({ name, trigger, outcome })}`, outcome !== "cue_requested");
  }
}
