import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { build } from "esbuild";

// Bundle only ECMAScript declarations, without a host filesystem at runtime.
const require = createRequire(import.meta.url);
const libraries = new Map();
function include(name) {
  if (libraries.has(name) || /intl|proxy|reflect|decorators/.test(name)) return;
  const text = readFileSync(require.resolve(`typescript-walker/lib/lib.${name}.d.ts`), "utf8");
  libraries.set(name, text.replace(
    /^(?:\/\/\/| +setPrototypeOf\(|declare (?:var Function:|function (?:eval|escape|unescape)\()).*$/gm, "",
  ).replace(/^declare namespace Intl \{[^]*?^\}/gm, "").replace(/^ +\w+\(.*Intl\..*$/gm, ""));
  for (const [, dependency] of text.matchAll(/<reference lib="([^"]+)"/g)) include(dependency);
}
include("es2022");

await build({
  entryPoints: ["src/walker_worker.ts"],
  outfile: ".wrangler/walker/worker.js",
  format: "esm", platform: "browser", target: "es2022", bundle: true, minify: true,
  external: ["cloudflare:workers"],
  define: { __WALKER_LIB__: JSON.stringify([...libraries.values()].join("\n")), process: "undefined" },
  plugins: [{
    name: "workerd",
    setup(builder) {
      // TypeScript's Node-only sys implementation is unreachable in the browser build.
      builder.onResolve({ filter: /^(fs|path|os|crypto|inspector|perf_hooks)$/ }, ({ path }) =>
        ({ path, namespace: "disabled" }));
      builder.onLoad({ filter: /.*/, namespace: "disabled" }, () => ({ contents: "export default undefined" }));
      // Workers freeze performance.now() between I/O events. Cap the VM's own
      // 10k-fuel slices independently of time. Throw outside guest exception
      // handling. Fail the build if the pinned scheduler implementation changes.
      builder.onLoad({ filter: /psychoscript\/dist\/vm\.js$/ }, ({ path }) => {
        const vm = readFileSync(path, "utf8");
        const check = "this.tripEvery > 0 || performance.now() - this.sliceStart >= SLICE_MS";
        if (vm.split(check).length !== 4 || !vm.includes("const INITIAL_FUEL = 10_000;"))
          throw new Error("Review Walker fuel limits for this psychoscript release.");
        return { contents: `
          const slices = new WeakMap();
          function yieldSlice(vm) {
            const count = (slices.get(vm) ?? 0) + 1;
            if (count > 100) throw new RangeError("Walker fuel exhausted");
            slices.set(vm, count);
            return true;
          }
          ${vm.replaceAll(check, "yieldSlice(this)")}` };
      });
    },
  }],
});
