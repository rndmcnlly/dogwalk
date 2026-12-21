// One sequential Responses stream per Voice Call. The Durable Object owns the
// canonical history. This connection is an expendable copy, never a tool runner.
export interface ModelResponse {
  id?: string;
  model?: string;
  status?: string;
  output?: unknown[];
  usage?: Record<string, unknown>;
  prompt_cache_diagnostics?: unknown;
}

export class ResponsesSocket {
  private socket?: WebSocket;
  private closed = false;
  private cursor?: { id: string; prefix: unknown[]; activityChars: number };
  private abort?: () => void;
  busy = false;
  private lastResponseAt?: number;
  private closeCode?: number;
  private stage = "connect";

  diagnostics() {
    return { stage: this.stage, close_code: this.closeCode, ready_state: this.socket?.readyState,
      idle_ms: this.lastResponseAt === undefined ? undefined : Date.now() - this.lastResponseAt };
  }

  get disconnected() {
    return this.closed || (!!this.socket && this.socket.readyState !== WebSocket.OPEN);
  }

  // Ephemeral streams send only the new window and discard both input and
  // output after each turn. A lost cursor requires a fresh listening context.
  private url: string;
  private key: string;
  private ephemeral: boolean;
  constructor(url: string, key: string, ephemeral = false) {
    this.url = url;
    this.key = key;
    this.ephemeral = ephemeral;
  }

  close(): void {
    this.closed = true;
    this.cursor = undefined;
    this.abort?.();
    try { this.socket?.close(1000, "finished"); } catch { /* already closed */ }
  }

  async request(body: Record<string, unknown>, history: unknown[], memory: unknown,
    activity?: string, warm = false) {
    if (this.busy || this.closed) throw new Error("Responses stream unavailable");
    this.busy = true;
    const signal = AbortSignal.timeout(warm ? 10_000 : 60_000);
    try {
      // The builder decorates a moving set of breakpoints. Compare canonical
      // immutable items instead. A trim, new Memory or discarded output breaks
      // the chain. Periodically shed old snapshots even on a healthy socket.
      const prefix = warm ? [] : [...(memory ? [memory] : []), ...history];
      const cursor = this.cursor;
      const rebuild = !cursor || warm ? "initial"
        : cursor.activityChars >= 16_000 ? "activity_limit"
        : cursor.activityChars && !activity ? "activity_removed"
        : !cursor.prefix.every((item, i) => prefix[i] === item) ? "prefix_changed" : undefined;
      const continued = !!cursor && !rebuild;
      const input = (body.input as unknown[]).slice(continued ? 1 + cursor.prefix.length : 0);
      const frame = JSON.stringify({ ...body, type: "response.create", stream_id: "main", input,
        ...(continued ? { previous_response_id: cursor.id } : {}) });
      if (this.socket && this.socket.readyState !== WebSocket.OPEN) throw new Error("Responses socket closed");
      if (!this.socket) {
        // workerd keeps the fetch signal attached to the upgraded socket.
        // Bound the handshake, then let exchange own the request deadline.
        const upgrade = new AbortController();
        const abortUpgrade = () => upgrade.abort(signal.reason);
        signal.throwIfAborted();
        signal.addEventListener("abort", abortUpgrade);
        let res: Response;
        try {
          res = await fetch(this.url, { signal: upgrade.signal, headers: {
            Upgrade: "websocket", Authorization: `Bearer ${this.key}`,
          } });
        } finally {
          signal.removeEventListener("abort", abortUpgrade);
        }
        if (!res.webSocket) {
          await res.body?.cancel();
          throw Object.assign(new Error("Responses upgrade rejected"), { status: res.status });
        }
        this.socket = res.webSocket;
        this.socket.accept();
        this.socket.addEventListener("close", event => { this.closeCode = event.code; });
      }
      if (this.closed || signal.aborted) throw new Error("Responses stream expired");
      this.stage = "send";
      const result = await this.exchange(this.socket, frame, signal);
      this.lastResponseAt = Date.now();
      this.stage = "idle";
      if (!result.id || !Array.isArray(result.output) || (warm && result.output.length))
        throw new Error("Invalid Responses completion");
      this.cursor = { id: result.id, prefix: this.ephemeral ? [] : prefix.concat(result.output),
        activityChars: (continued ? cursor.activityChars : 0) + (activity?.length ?? 0) };
      return { result, continued, sent: input.length, rebuild, afterPrewarm: continued && !cursor.prefix.length };
    } catch (error) {
      this.close();
      throw error;
    } finally {
      this.busy = false;
    }
  }

  private exchange(ws: WebSocket, frame: string, signal: AbortSignal): Promise<ModelResponse> {
    return new Promise((resolve, reject) => {
      const finish = (result?: ModelResponse, error?: unknown) => {
        this.abort = undefined;
        ws.removeEventListener("message", message);
        ws.removeEventListener("error", fail);
        ws.removeEventListener("close", fail);
        signal.removeEventListener("abort", fail);
        if (result) resolve(result);
        else reject(error ?? new Error("Responses stream interrupted"));
      };
      const fail = () => finish(undefined, signal.reason);
      const message = (event: MessageEvent) => {
        if (typeof event.data !== "string") return fail();
        try {
          const data = JSON.parse(event.data);
          this.stage = "receiving";
          if (data.type === "response.completed") finish(data.response);
          else if (["error", "response.failed", "response.incomplete", "response.cancelled"].includes(data.type)) {
            const code = data.error?.code ?? data.response?.error?.code;
            const error = new Error("Responses request failed");
            if (this.ephemeral && data.response?.usage) Object.assign(error, {usage:data.response.usage});
            if (typeof code === "string" && /^[a-z_]{1,64}$/.test(code)) error.name = code;
            finish(undefined, error);
          }
        } catch { fail(); }
      };
      this.abort = fail;
      ws.addEventListener("message", message);
      ws.addEventListener("error", fail);
      ws.addEventListener("close", fail);
      signal.addEventListener("abort", fail, { once: true });
      try { this.stage = "awaiting_response"; ws.send(frame); } catch { fail(); }
    });
  }
}
