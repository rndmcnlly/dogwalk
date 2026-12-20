import { WorkerEntrypoint } from "cloudflare:workers";
import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";
import { Host, Runtime } from "psychoscript";
import ts from "typescript-walker";
import type { WalkerResult } from "./walker_runtime";

declare const __WALKER_LIB__: string;
type Bridge = (request: string) => Promise<string>;

function compile(source: string, declarations: string) {
  const options: ts.CompilerOptions = {
    noLib: true, noResolve: true, types: [], strict: true, skipLibCheck: true,
    noUncheckedIndexedAccess: true, erasableSyntaxOnly: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, sourceMap: true,
  };
  const body = ts.createSourceFile("script.ts", `async function __walker() {\n${source}\n}`, ts.ScriptTarget.ES2022);
  const reject = (start: number, message: string) => {
    const pos = body.getLineAndCharacterOfPosition(start);
    return { error: { kind: "TypeScript", message, line: Math.max(1, pos.line), column: pos.character + 1 } };
  };
  // Only inspect comments, so a note can contain literal TypeScript examples.
  function checkComment(start: number, end: number) {
    if (/@ts-(?:ignore|expect-error|nocheck)/i.test(body.text.slice(start, end))) {
      return reject(start, "TypeScript suppressions are disabled.");
    }
  }
  function restriction(node: ts.Node): ReturnType<typeof reject> | undefined {
    const suppression = ts.forEachLeadingCommentRange(body.text, node.pos, checkComment) ??
      ts.forEachTrailingCommentRange(body.text, node.pos, checkComment);
    if (suppression) return suppression;
    if (ts.isIdentifier(node) && node.text === "globalThis") {
      return reject(node.getStart(body), "The global object is unavailable.");
    }
    if (node.kind === ts.SyntaxKind.AnyKeyword || ts.isAsExpression(node) ||
        ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) {
      return reject(node.getStart(body), "Explicit any and type assertions are disabled.");
    }
    return ts.forEachChild(node, restriction);
  }
  const invalid = restriction(body);
  if (invalid) return invalid;
  const files = new Map([
    [body.fileName, body],
    ["api.d.ts", ts.createSourceFile("api.d.ts", declarations, ts.ScriptTarget.ES2022)],
    ["vm.d.ts", ts.createSourceFile("vm.d.ts", __WALKER_LIB__, ts.ScriptTarget.ES2022)],
  ]);
  let code = "", map = "";
  const program = ts.createProgram([...files.keys()], options, {
    getSourceFile: name => files.get(name),
    fileExists: name => files.has(name),
    readFile: name => files.get(name)?.text,
    getCurrentDirectory: () => "",
    getDefaultLibFileName: () => "vm.d.ts",
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    writeFile(name, text) {
      if (name.endsWith(".js")) code = text;
      if (name.endsWith(".js.map")) map = text;
    },
  });
  const diagnostic = program.getSyntacticDiagnostics()[0] ?? program.getGlobalDiagnostics()[0] ??
    program.getSemanticDiagnostics(body)[0];
  if (diagnostic) {
    const pos = diagnostic.file === body && diagnostic.start !== undefined
      ? body.getLineAndCharacterOfPosition(diagnostic.start) : undefined;
    return { error: {
      kind: "TypeScript",
      message: `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`.slice(0, 2048),
      ...(pos && { line: Math.max(1, pos.line), column: pos.character + 1 }),
    } };
  }
  if (body.statements.length !== 1 || body.statements[0].end !== body.text.length) {
    return { error: { kind: "TypeScript", message: "Expected an async function body." } };
  }
  program.emit(body);
  return { code, map: new TraceMap(map) };
}

async function execute(source: string, declarations: string, prelude: string, invoke: Bridge): Promise<WalkerResult> {
  const compiled = compile(source, declarations);
  if (compiled.error) return { ok: false, error: compiled.error };
  const prefix = `function __call(op, ...args) { return __host(op, ...args).value; }\n${prelude}\n`;
  const offset = prefix.split(/\r\n?|\n|\u2028|\u2029/).length - 1;
  const runtime = Runtime.make({
    // Host waits include up to 30 seconds of playback and its acknowledgement.
    limits: { timeoutMs: 45_000, maxOutputBytes: 32_768, maxValueDepth: 32 },
    globals: () => ({
      __host: Host.fn(([op, ...args]) => ({
        value: Host.getter(async () => {
          try {
            const request = JSON.stringify([op, args]);
            if (request.length > 32_768) throw new Error("Walker arguments too large.");
            return JSON.parse(await invoke(request)).value;
          } catch (error) {
            throw Host.fail("Operation", error instanceof Error ? error.message.slice(0, 512) : "Operation failed.");
          }
        }),
      })),
    }),
  });
  const result = await runtime.execute(`${prefix}${compiled.code}\nreturn await __walker();`);
  if (result.truncated) return { ok: false, error: { kind: "Limit", message: "Walker output too large." } };
  if (result.ok) return { ok: true, value: result.value };
  // A host exception may originate in the prelude. Find the first caller
  // frame in the emitted function and undo both the prelude and TS wrapper.
  const message = result.error.message.slice(0, 4096);
  if (result.error.kind === "ExecutionFailure" && message.includes("Walker fuel exhausted"))
    return { ok: false, error: { kind: "Limit", message: "Walker fuel exhausted" } };
  const frames = [...message.matchAll(/<program>:(\d+):(\d+)/g)].map(m => ({ line: +m[1], column: +m[2] }));
  if (result.error.location) frames.unshift(result.error.location);
  for (const frame of frames) {
    if (frame.line <= offset) continue;
    const pos = originalPositionFor(compiled.map, { line: frame.line - offset, column: Math.max(0, frame.column - 1) });
    if (pos.line !== null && pos.line > 1) {
      return { ok: false, error: { kind: result.error.kind, message: message.split("\n")[0],
        line: pos.line - 1, column: pos.column + 1 } };
    }
  }
  return { ok: false, error: { kind: result.error.kind, message: message.split("\n")[0] } };
}

export default class WalkerWorker extends WorkerEntrypoint {
  // Cloudflare requires a registered event handler on upload (10068).
  // Only the service binding's run() method accepts programs.
  fetch(): Response {
    return new Response(null, { status: 404 });
  }

  async run(source: string, declarations: string, prelude: string, invoke: Bridge): Promise<string> {
    try {
      return JSON.stringify(await execute(source, declarations, prelude, invoke));
    } catch (error) {
      if (error instanceof RangeError && error.message === "Walker fuel exhausted") {
        return JSON.stringify({ ok: false, error: { kind: "Limit", message: error.message } });
      }
      return JSON.stringify({ ok: false, error: { kind: "Runtime", message: "Walker could not process this script." } });
    }
  }
}
