import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import "./build_walker.mjs";

// Exercise the actual RPC boundary and workerd clocks, including in local dev.
const client = await build({
  stdin: { resolveDir: process.cwd(), contents: `
    import {runWalker} from "./src/walker_runtime.ts";
    import {ASSISTANT_TYPES, ASSISTANT_PRELUDE} from "./src/assistant.ts";
    import {localTime} from "./src/notebook.ts";
    export default {
      async fetch(req, env) {
        let calls = 0;
        const result = await runWalker(await req.text(), ASSISTANT_TYPES + "\\ndeclare function add(x: number): number;",
          ASSISTANT_PRELUDE + "\\nfunction add(x) { return __call('add', x); }", async (op, args) => {
            calls++;
            if (op === "clock.local") return localTime(args);
            const [x] = args;
            if (op === "notes.search") return Array.from({length: 4}, () => ({
              id: crypto.randomUUID(), title: "t", revision: 1,
              created: new Date().toISOString(), updated: new Date().toISOString(),
              text: '"'.repeat(15820) + String.fromCharCode(1).repeat(180)
            }));
            if (op === "sessions.list") return [{alias: "fern"}];
            if (op === "sandbox.connect") return;
            if (op === "sandbox.get") return {alias:x};
            if (op === "sandbox.prompt") return {alias:x, note:"sent"};
            if (op !== "add" || x < 0) throw new Error("bad operation");
            return x + 1;
          }, env);
        return Response.json({result, calls});
      }
    }` },
  format: "esm", bundle: true, write: false, loader: { ".pcm": "binary" },
});
const options = { modules: true, compatibilityDate: "2026-07-20" };
const mf = new Miniflare({
  workers: [
    { ...options, name: "client", script: client.outputFiles[0].text, serviceBindings: { WALKER: "walker" } },
    { ...options, name: "walker", scriptPath: ".wrangler/walker/worker.js" },
  ],
});
async function run(body, expectedCalls = 0) {
  const res = await mf.dispatchFetch("https://local/", { method: "POST", body });
  const { result, calls } = await res.json();
  assert.equal(calls, expectedCalls, JSON.stringify(result));
  return result;
}
try {
  const zone = "Europe/Berlin";
  for (const [instant, date, time, offsetMinutes] of [
    ["2026-03-29T00:59:59Z","2026-03-29","01:59:59",60],
    ["2026-03-29T01:00:00Z","2026-03-29","03:00:00",120],
    ["2026-10-25T00:30:00Z","2026-10-25","02:30:00",120],
    ["2026-10-25T01:30:00Z","2026-10-25","02:30:00",60],
    ["2026-12-31T23:00:00Z","2027-01-01","00:00:00",60],
  ]) {
    const epochMs = Date.parse(instant);
    assert.deepEqual(await run(`return localTime("${zone}", ${epochMs})`, 1),
      {ok:true,value:{zone,epochMs,date,time,offsetMinutes}});
  }
  assert.equal((await run('return localTime("Asia/Kathmandu")', 1)).value.offsetMinutes, 345);
  assert.equal((await run('return localTime("Invalid/Place")', 1)).ok, false);
  assert.deepEqual(await run("return notebook.search().map(n => n.text.length)", 1),
    { ok: true, value: [16000,16000,16000,16000] });
  assert.deepEqual(await run(`
    const first = sessions.list()[0];
    if (!first) return null;
    return (await getSandbox()).sessions.get(first.alias).prompt("hello");
  `, 4), { ok: true, value: {alias:"fern", note:"sent"} });
  assert.deepEqual(await run(`
    const values: number[] = [1,2,3];
    return [values.filter(n => n > 1).map(n => add(n)), new Date(0).getUTCFullYear(), await Promise.resolve(1)];
  `, 2), { ok: true, value: [[3,4], 1970, 1] });
  for (const expr of ["add('x')", "fetch('x')", "process", "env", "setTimeout", "document", "eval('1')",
      "globalThis", "Proxy", "Reflect", "Function", "Object.setPrototypeOf", "Intl"]) {
    const failure = await run(`add(1);\nreturn ${expr};`);
    assert.equal(failure.error?.kind, "TypeScript", JSON.stringify(failure));
    assert.equal(failure.error.line, 2);
  }
  for (const expr of ["let x: any", "return 1 as unknown", "return <string>'x'", "return [1][2]!",
      "// @ts-ignore\nfetch('x')", "add(2); /* @ts-expect-error */\nfetch('x')", "enum X { A }", "add([1][2])"]) {
    assert.equal((await run(expr)).error?.kind, "TypeScript", expr);
  }
  assert.equal((await run("return '@ts-ignore';")).value, "@ts-ignore");
  const thrown = await run("type A = string;\n\nthrow new Error('oops');");
  assert.equal(thrown.error?.line, 3, JSON.stringify(thrown));
  const denied = await run("const i = 1;\nreturn add(-i);", 1);
  assert.equal(denied.error?.line, 2, JSON.stringify(denied));
  assert.match(denied.error.message, /bad operation/);
  assert.equal((await run("for(let i=0; i<33; i++) add(i);", 32)).ok, false);
  assert.equal((await run("return 'x'.repeat(40000);")).error.kind, "Limit");
  const infinite = await run("while (true) {}");
  assert.equal(infinite.error.kind, "Limit");
  assert.match(infinite.error.message, /Walker fuel exhausted/, JSON.stringify(infinite));
  console.log("Walker runtime passed.");
} finally {
  await mf.dispose();
}
