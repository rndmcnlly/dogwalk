import assert from "node:assert/strict";
import test from "node:test";
import { Host, Runtime } from "psychoscript";
import { clearSessionStorage, scratch, SCRATCH_PRELUDE } from "./src/scratch.ts";

function fixture() {
  const rows = new Map<string, unknown>();
  let alarm: number | null = null;
  const tx = {
    getAlarm: async () => alarm,
    setAlarm: async (time: number) => { alarm = time; },
    get: async (key: string) => structuredClone(rows.get(key)),
    put: async (key: string, value: unknown) => rows.set(key, structuredClone(value)),
    delete: async (key: string) => rows.delete(key),
  };
  const storage = {
    get: tx.get,
    transaction: async (run: (t: typeof tx) => Promise<unknown>) => run(tx),
  } as unknown as DurableObjectStorage;
  const call = (sid: string, op: string, ...args: unknown[]) => scratch(storage, sid, op, args, () => {}, 500);
  return { storage, rows, call, tx };
}

test("session writes arm fallback cleanup without postponing an earlier alarm", async () => {
  const { call, tx } = fixture();
  await call("a", "localStorage.set", "data", 1);
  assert.equal(await tx.getAlarm(), null);
  await call("a", "sessionStorage.set", "data", 1);
  assert.equal(await tx.getAlarm(), 500);
  await tx.setAlarm(100);
  await call("a", "sessionStorage.set", "data", 2);
  assert.equal(await tx.getAlarm(), 100);
});

test("reconnect, new call, late hangup and final hangup", async () => {
  const { storage, rows, call } = fixture();
  await call("a", "localStorage.set", "__proto__", null);
  await call("a", "sessionStorage.set", "__proto__", { constructor: [false, 0] });
  assert.deepEqual(await call("a", "sessionStorage.get", "__proto__"), { constructor: [false, 0] });
  assert.equal(await call("b", "sessionStorage.get", "__proto__"), undefined);
  assert.deepEqual(await call("b", "sessionStorage.keys"), []);
  assert.equal(await call("b", "sessionStorage.remove", "__proto__"), false);
  await call("b", "sessionStorage.set", "toString", 2);
  await clearSessionStorage(storage, "a");
  assert.deepEqual(await call("b", "sessionStorage.keys"), ["toString"]);
  await clearSessionStorage(storage, "b");
  assert.deepEqual([...rows.keys()], ["scratch:local"]);
  assert.equal(await call("b", "localStorage.get", "__proto__"), null);
  assert.equal(await call("b", "localStorage.remove", "__proto__"), true);
  assert.equal(await call("b", "localStorage.get", "__proto__"), undefined);
});

test("host enforces validation, quotas and revoked writes", async () => {
  const { storage, call } = fixture();
  const local = (method: string, ...args: unknown[]) => call("a", `localStorage.${method}`, ...args);
  await assert.rejects(local("clear"));
  await assert.rejects(local("set", "key"));
  await assert.rejects(local("keys", "extra"));
  for (const key of [" ", 1, null, "a".repeat(65)]) await assert.rejects(local("set", key, 1));
  const cycle: unknown[] = [];
  cycle.push(cycle);
  for (const value of [cycle, new Date(), [undefined], { n: NaN }, 1n, Array(2), "界".repeat(5500)])
    await assert.rejects(local("set", "x", value));
  for (let i = 0; i < 32; i++) assert.equal(await local("set", String(i), i), true);
  await assert.rejects(local("set", "extra", true), /32 keys/);
  await local("set", "0", 42);
  for (const [op, args] of [["set", ["0", 1]], ["remove", ["0"]]] as const) {
    await assert.rejects(scratch(storage, "a", `localStorage.${op}`, [...args], () => { throw Error("revoked"); }, 500), /revoked/);
    assert.equal(await local("get", "0"), 42);
  }
});

test("prelude preserves missing vs null and rejects lossy values before dispatch", async () => {
  const { call } = fixture();
  let calls = 0;
  const vm = Runtime.make({ globals: () => ({
    __host: Host.fn(([op, ...args]) => ({
      value: Host.getter(async () => {
        calls++;
        const value = await call("a", String(op), ...JSON.parse(JSON.stringify(args)));
        return JSON.parse(JSON.stringify({ value })).value;
      }),
    })),
  }) });
  const run = (code: string) => vm.execute(`function __call(op, ...args) { return __host(op, ...args).value; }
    ${SCRATCH_PRELUDE}
    ${code}`);
  const result = await run(`
    localStorage.set("x", null);
    sessionStorage.set("x", { items: [1, "ok", false] });
    return [localStorage.get("missing") === undefined, localStorage.get("x") === null,
      sessionStorage.get("x"), sessionStorage.keys(), sessionStorage.remove("x")];`);
  assert.deepEqual(result.ok && result.value, [true, true, { items: [1, "ok", false] }, ["x"], true], JSON.stringify(result));
  const rounded = await run(`localStorage.set("rounded", Math.round(-0.2)); return localStorage.get("rounded");`);
  assert.equal(rounded.ok && rounded.value, 0);
  const before = calls;
  for (const expr of ["{a: undefined}", "[NaN]", "Infinity", "new Date()", "Array(2)", `JSON.parse('{"__proto__":1}')`])
    assert.equal((await run(`return localStorage.set("x", ${expr});`)).ok, false, expr);
  assert.equal(calls, before);
});
