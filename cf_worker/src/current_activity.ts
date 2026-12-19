// One uninterrupted observation of one Managed Session. Unlike recent Activity,
// this never goes to storage: a reconnect cannot prove which tools are still open.
export class CurrentActivity {
  // Worker receipt time of evidence, separate from the transition clocks.
  observedAt?: number;
  private tools = new Map<string, {
    kind: string; phase: "input" | "prepared" | "called"; since: number; hosted?: boolean;
  }>();
  private forms = new Map<string, number>();
  private model?: { phase: "step_started" | "streaming"; since: number };
  private message?: string;
  private stepStart?: number;
  private firstOutputMs?: number;
  private sequence = -1;
  private gap?: number;
  private ended = false;
  private streamEnded = false;

  private idleSince?: number;
  constructor(idleSince?: number) { this.observedAt = this.idleSince = idleSince; }

  begin(at?: number) {
    this.observedAt = at;
    this.tools.clear();
    this.forms.clear();
    this.model = undefined;
    this.message = undefined;
    this.stepStart = this.firstOutputMs = undefined;
    this.streamEnded = this.ended = false;
    this.idleSince = undefined;
    this.gap = at;
  }

  end(at: number) {
    this.begin(at);
    this.ended = true;
    this.idleSince = at;
  }

  // Durable events are ordered per session. Transient deltas have no sequence.
  accept(seq?: number) {
    if (seq !== undefined) {
      if (seq <= this.sequence) return false;
      this.sequence = seq;
    }
    return true;
  }

  observe(type: string, data: Record<string, any>, at: number, running: boolean, kind = "other", created?: number) {
    const id = String(data.id ?? "");
    if (type.startsWith("form.") || type.startsWith("permission.")) this.observedAt = at;
    if (type === "form.created" && id && !this.forms.has(id)) this.forms.set(id, at);
    if (type === "form.replied" || type === "form.cancelled") this.forms.delete(id);
    if (!running || this.ended) return;
    if (type !== "session.step.started" && this.message && data.assistantMessageID && this.message !== data.assistantMessageID) return;
    if (/^session\.(step|tool|text|reasoning)\./.test(type)) this.observedAt = at;
    if (type === "session.step.started") {
      this.tools.clear();
      this.message = data.assistantMessageID;
      this.stepStart = Number.isSafeInteger(data.started) && data.started >= 0 ? data.started : undefined;
      this.firstOutputMs = undefined;
      this.streamEnded = false;
      this.model = { phase: "step_started", since: at };
      return;
    }
    const tool = this.tools.get(id);
    if (type === "session.tool.success" || type === "session.tool.failed") {
      if (this.tools.delete(id) && !this.model && !this.tools.size) this.gap = at;
      return;
    }
    if (type === "session.tool.called" && id && tool?.phase !== "called") {
      this.tools.set(id, { kind: tool?.kind ?? kind, phase: "called", since: at, hosted: data.executed === true });
    }
    if (type === "session.tool.input.started" && id && !tool) this.tools.set(id, { kind, phase: "input", since: at });
    if (type === "session.tool.input.ended" && id && (!tool || tool.phase === "input")) {
      this.tools.set(id, { kind: tool?.kind ?? kind, phase: "prepared", since: at });
    }
    // 2.6.4 publishes Started lazily, often immediately before FirstToken.
    // Only the Agent's two timestamps can recover that earlier interval.
    if (type === "session.step.first-token" && !this.streamEnded && this.message && data.assistantMessageID === this.message
        && this.stepStart !== undefined && created !== undefined && Number.isFinite(created) && created >= this.stepStart) {
      this.firstOutputMs ??= created - this.stepStart;
    }
    // Streamed closes provider output. Ended/Failed follow tool settlement.
    const settled = type === "session.step.ended" || type === "session.step.failed";
    if (type === "session.step.streamed" || settled) {
      const hadEvidence = this.model || this.tools.size;
      if (settled) this.tools.clear();
      if (hadEvidence && !this.tools.size) this.gap = at;
      this.streamEnded = true;
      this.model = undefined;
    } else if (!this.streamEnded && this.model?.phase !== "streaming"
      && (type === "session.step.first-token" || /^session\.(text|reasoning|tool\.input)\.(started|delta)$/.test(type))) {
      this.model = { phase: "streaming", since: at };
    }
  }

  running(id: string) { return this.tools.get(id)?.phase === "called"; }

  snapshot(now: number, running: boolean, permissions: Array<number | undefined>) {
    const seconds = (since?: number) => since === undefined ? null : Math.max(0, Math.floor((now - since) / 1000));
    const tools = [...this.tools.values()].filter(tool => tool.phase === "called");
    const inputs = [...this.tools.values()].filter(tool => tool.phase !== "called");
    const waits = [
      ...permissions.map(since => ({ for: "permission", seconds: seconds(since) })),
      ...Array.from(this.forms.values(), since => ({ for: "elicitation", seconds: seconds(since) })),
    ];
    if (!waits.length && !running) return { state: "idle", seconds: seconds(this.idleSince) };
    if (!waits.length && !this.tools.size && !this.model) return { state: "unknown", seconds: seconds(this.gap) };
    return {
      state: waits.length ? "waiting" : "active",
      ...(waits.length ? { waiting: waits.slice(0, 4), requests: waits.length } : {}),
      ...(inputs.length ? { preparing: inputs.slice(0, 4).map(({kind, phase, since}) => ({kind, phase, seconds:seconds(since)})) } : {}),
      ...(tools.length ? { running: tools.length, tools: tools.slice(0, 4).map(({ kind, since, hosted }) =>
        ({ kind, seconds: seconds(since), ...(hosted ? { provider_hosted: true } : {}) })) } : {}),
      ...(this.model ? { model: this.model.phase, model_seconds: seconds(this.model.since) } : {}),
      ...(this.firstOutputMs !== undefined ? { step_to_first_output_ms: this.firstOutputMs } : {}),
    };
  }
}
