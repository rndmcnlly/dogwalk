// node --experimental-strip-types walker_web_test.ts
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { Host, Runtime } from "psychoscript";
import { WalkerWeb, WEB_PRELUDE } from "./src/walker_web.ts";

const web = new WalkerWeb();
const key = "mock-provider-key";
const signal = new AbortController().signal;
const invoke = (op: string, ...args: unknown[]) => web.invoke(`web.${op}`, args, key, signal);
async function script(source: string) {
  const runtime = Runtime.make({
    globals: () => ({
      __host: Host.fn(([op, ...args]) => ({
        value: Host.getter(() => web.invoke(String(op), args, key, signal)),
      })),
    }),
  });
  const result = await runtime.execute(
    "function __call(op, ...args) { return __host(op, ...args).value; }\n" + WEB_PRELUDE + source,
  );
  if (!result.ok) throw Error(result.error.message);
  return result.value;
}

const first = "https://example.org/a";
const next = "https://example.org/b";
const text = "# Intro\nİ [Next](/b) ![Photo](/pic) [bad](javascript:x)\n## Fees\nCost: $5.00";
const requests: unknown[] = [];
const realFetch = globalThis.fetch;
try {
  globalThis.fetch = async (url, options) => {
    assert.equal(options?.method, "POST");
    assert.equal(options.redirect, "manual");
    assert.equal(new Headers(options.headers).get("Authorization"), `Bearer ${key}`);
    assert.ok(options.signal);
    const body = JSON.parse(String(options.body));
    requests.push([url, body]);
    if (url === "https://api.tavily.com/search") {
      return Response.json({ results: [{ url: first, title: "One", content: "a".repeat(900), ignored: key }] });
    }
    assert.equal(url, "https://api.tavily.com/extract");
    return Response.json({ results: [{ raw_content: body.urls[0] === first ? text : "x".repeat(100_001) }] });
  };
  assert.equal(await script("return web.current()"), null);
  assert.deepEqual(await script(`
    const [result] = await web.search("fees", 1);
    const page = await web.open(result.url);
    return [result, page.title, page.read(2, 5), page.section(1, 3, 4), page.links()];
  `), [{ title: "One", snippet: "a".repeat(600), url: first }, "Intro", "Intro", "Fees", [{ title: "Next", url: next }]]);
  assert.deepEqual(await script(`
    const p = web.current();
    const [hit] = p.find("cost: $5.00");
    const q = await web.open(p.links()[0].url);
    return [p.read(hit.offset), p.find("$5.00", p.length), q.length, q.truncated, q.read(99999)];
  `), ["Cost: $5.00", [], 100000, true, "x"]);
  assert.deepEqual(await script(`
    const before = web.current().url;
    const p = web.back();
    return [before, p.url, p.section(0), web.back(), (await web.open(p.url + "#Intro")).length];
  `), [next, first, text.slice(0, text.indexOf("##")), null, text.length]);
  assert.deepEqual(requests, [
    ["https://api.tavily.com/search", { query: "fees", max_results: 1, search_depth: "basic" }],
    ...[first, next].map(url => ["https://api.tavily.com/extract", { urls: [url], format: "markdown", extract_depth: "basic" }]),
  ]);
  for (const url of ["file:///a", "https://a:b@example.org/", "x".repeat(1025), null]) {
    await assert.rejects(invoke("open", url), /URL/);
  }
  await assert.rejects(invoke("search", "a".repeat(401)), /query/);
  await assert.rejects(invoke("search", "short", 6), /integer/);
  await assert.rejects(invoke("read", 0, 0, 4001), /integer/);
  await assert.rejects(invoke("section", 0, 2), /section/);
  await assert.rejects(invoke("find", 0, ""), /search text/);
  await assert.rejects(web.invoke("web.search", ["q"], "", signal), /unavailable/);
  await assert.rejects(web.invoke("web.search", ["q"], key, AbortSignal.abort()), /cancelled/);
  assert.equal(requests.length, 3);
  for (let i = 3; i < 16; i++) await invoke("search", "fees");
  await assert.rejects(invoke("open", first + "2"), /limit reached/);
  await invoke("open", next);
  assert.equal(requests.length, 16);
  web.clear();
  assert.equal(await invoke("current"), null);
  await assert.rejects(invoke("read", 0), /Unknown web page/);

  for (const status of [401, 429, 503]) {
    globalThis.fetch = async () => new Response(key, { status, statusText: key });
    await assert.rejects(invoke("search", "q"), { message: `Tavily search failed: HTTP ${status}` });
  }
  globalThis.fetch = async () => new Response(key);
  await assert.rejects(invoke("search", "q"), { message: "Tavily search failed: invalid JSON" });
  globalThis.fetch = async () => Response.json({ detail: key });
  await assert.rejects(invoke("search", "q"), { message: "Tavily search failed: invalid results" });
  globalThis.fetch = async () => { throw Error(key); };
  await assert.rejects(invoke("open", first), { message: "Tavily extract failed: network error" });
  globalThis.fetch = async () => Response.json({ results: [{ raw_content: "x".repeat(1_048_576) }] });
  await assert.rejects(invoke("open", first), { message: "Tavily extract failed: response too large" });
  for (const hangup of [false, true]) {
    const turn = new AbortController();
    let requestSignal: AbortSignal | undefined;
    globalThis.fetch = async (_, options) => {
      requestSignal = options!.signal!;
      return Response.json({ results: [{ raw_content: "late content" }] });
    };
    const pending = web.invoke("web.open", [first], key, turn.signal);
    if (hangup) web.clear();
    else turn.abort();
    assert.ok(requestSignal?.aborted);
    await assert.rejects(pending, /cancelled/);
    assert.equal(await invoke("current"), null);
  }
} finally {
  globalThis.fetch = realFetch;
}

// Exercise workerd's actual fetch options and redirect handling. Intercept all
// outbound traffic, including any accidental replay of the authenticated POST.
const worker = await build({
  bundle: true, write: false, format: "esm",
  stdin: { resolveDir: import.meta.dirname, contents: `
    import { WalkerWeb } from "./src/walker_web.ts";
    export default { async fetch(request) {
      const search = new URL(request.url).pathname === "/search";
      try {
        return Response.json(await new WalkerWeb().invoke(
          search ? "web.search" : "web.open", [search ? "fees" : "${first}"],
          "${key}", new AbortController().signal));
      } catch (error) { return Response.json(error.message); }
    } };
  ` },
});
const outbound: string[] = [];
const mf = new Miniflare({
  modules: true, compatibilityDate: "2026-07-20", script: worker.outputFiles[0].text,
  outboundService: async request => {
    outbound.push(request.url);
    if (request.url === "https://api.tavily.com/extract") {
      return new Response(key, { status: 307, headers: { Location: `https://other.invalid/${key}` } });
    }
    return Response.json({ results: [{ url: first, title: "One", content: "Fees" }] });
  },
});
try {
  assert.deepEqual(await (await mf.dispatchFetch("https://test.invalid/search")).json(),
    [{ url: first, title: "One", snippet: "Fees" }]);
  assert.equal(await (await mf.dispatchFetch("https://test.invalid/open")).json(),
    "Tavily extract failed: HTTP 307 redirect refused");
  assert.deepEqual(outbound, ["https://api.tavily.com/search", "https://api.tavily.com/extract"]);
} finally {
  await mf.dispose();
}
console.log("Walker web tests passed");
