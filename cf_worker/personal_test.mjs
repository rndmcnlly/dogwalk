import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

// Exercise SQLite KV transactions and binary chunks in the same User object.
const bundle = await build({
  stdin: { resolveDir: process.cwd(), contents: `
    import {personal} from "./src/notebook";
    import {PersonalFiles} from "./src/walker_files";
    export class User {
      constructor(state) { this.storage = state.storage }
      async fetch() {
        const call = (op,...args) => personal(this.storage, [], "notes."+op, args, () => {});
        const n = await call("create","Paper","First");
        const edited = await call("edit",n.id,n.revision,"Paper","Second");
        for (const op of ["edit","remove"]) {
          try { await call(op,n.id,n.revision,"Paper","Stale"); }
          catch (e) { if (e.message.includes("changed")) continue; throw e; }
          throw Error("Stale "+op+" succeeded");
        }
        const text = (await call("get",n.id)).text;
        await call("remove",n.id,edited.revision);
        const files = new PersonalFiles(this.storage);
        await this.storage.put("call_transcripts", [{ended_at:"2026-12-19", entries:[
          {role:"caller",text:"İstanbul ".repeat(220)+"Needle.*"}
        ]}]);
        const hits = await personal(this.storage, [], "history.search", ["needle.*",""], () => {});
        if (!hits[0]?.text.endsWith("Needle.*")) throw Error("Wrong Unicode search offset");
        const data = new Uint8Array(600*48000+44);
        data[data.length-1] = 37;
        const file = files.save("sample.wav",data,true);
        let refused = false;
        try { files.checkCapacity(256*1024*1024); } catch { refused = true; }
        if (!refused) throw Error("Recording capacity check failed");
        files.window(file.path,20,30);
        const copy = new Uint8Array(await new Response(files.stream(file)).arrayBuffer());
        files.remove(file.path);
        return Response.json([text,(await call("search","",0)).length,copy.length,copy.at(-1),files.list(false).length]);
      }
    }
    export default { fetch(req,env) { return env.USER.getByName("one").fetch(req) } };
  ` },
  bundle: true, format: "esm", write: false, loader: { ".pcm": "binary" },
});
const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text,
  compatibilityDate: "2026-07-20", durableObjects: { USER: { className: "User", useSQLite: true } } });
try {
  const response = await mf.dispatchFetch("https://local/");
  assert.deepEqual(await response.json(), ["Second",0,28800044,37,0]);
} finally {
  await mf.dispose();
}
