const MAX_KEYS = 32;
const MAX_KEY = 64;
const MAX_BYTES = 16_384;
const MAX_DEPTH = 16;

export const SCRATCH_TYPES = `
type ScratchValue = null | boolean | number | string | ScratchValue[] | { [key: string]: ScratchValue };
/** Each store: ${MAX_KEYS} nonblank keys up to ${MAX_KEY} characters, ${MAX_BYTES} bytes total. Plain JSON only, up to ${MAX_DEPTH} levels. */
interface ScratchStorage {
  get(key: string): ScratchValue | undefined;
  set(key: string, value: ScratchValue): boolean;
  remove(key: string): boolean; // false if absent
  keys(): string[];
}
declare const sessionStorage: ScratchStorage; // this Voice Call, including reconnects
declare const localStorage: ScratchStorage; // this User, across Voice Calls`;

// Walker marshals arguments before the host sees them. Reject values it would
// silently change (including __proto__ object fields) while still in the VM.
export const SCRATCH_PRELUDE = `
function __scratch(name) {
  function check(v, depth) {
    if (v === null || typeof v === "string" || typeof v === "boolean") return;
    if (Number.isFinite(v)) return; // The JSON bridge normalizes -0 to 0.
    if (typeof v === "number") throw Error("Storage needs finite numbers; check for NaN or Infinity");
    if (typeof v !== "object") throw Error("Expected JSON data, received " + typeof v);
    if (depth >= ${MAX_DEPTH}) throw Error("Storage accepts up to ${MAX_DEPTH} nested levels");
    const array = Array.isArray(v);
    const proto = Object.getPrototypeOf(v);
    if (!array && proto !== Object.prototype && proto !== null) throw Error("Expected plain JSON data");
    const keys = Object.keys(v);
    if (Object.getOwnPropertySymbols(v).length || Object.getOwnPropertyNames(v).length !== keys.length + (array ? 1 : 0)
        || (array && keys.length !== v.length)) throw Error("Expected JSON fields or a dense array");
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === "__proto__" || (array && key !== String(i))) throw Error("Unsupported JSON field: " + key);
      check(Object.getOwnPropertyDescriptor(v, key).value, depth + 1);
    }
  }
  return {
    get: key => __call(name + ".get", key),
    set: (key, value) => { check(value, 0); return __call(name + ".set", key, value); },
    remove: key => __call(name + ".remove", key),
    keys: () => __call(name + ".keys")
  };
}
const sessionStorage = __scratch("sessionStorage");
const localStorage = __scratch("localStorage");`;

export const SESSION_SCRATCH = "scratch:session";
const LOCAL = "scratch:local";
// Entry pairs keep every storage key, including "__proto__", out of property lookup.
interface Store { entries: [string, unknown][] }
export interface SessionScratch extends Store { callSid: string; expiresAt: number }

function validate(value: unknown, depth = 0): void {
  if (value === null || typeof value === "boolean" || typeof value === "string") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value === "number") throw Error("Storage needs finite numbers; check for NaN or Infinity");
  if (typeof value !== "object") throw Error(`Expected JSON data, received ${typeof value}`);
  if (depth >= MAX_DEPTH) throw Error(`Storage accepts up to ${MAX_DEPTH} nested levels`);
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (!array && proto !== Object.prototype && proto !== null) throw Error("Expected a plain JSON object");
  const keys = Object.keys(value);
  if (Reflect.ownKeys(value).length !== keys.length + (array ? 1 : 0) || (array && keys.length !== value.length))
    throw Error("Expected JSON fields or a dense array");
  keys.forEach((key, i) => {
    if (key === "__proto__" || (array && key !== String(i))) throw Error("Unsupported JSON field");
    validate(Object.getOwnPropertyDescriptor(value, key)?.value, depth + 1);
  });
}

export async function scratch(storage: DurableObjectStorage, callSid: string, op: string,
  args: unknown[], checkWrite: () => void, expiresAt: number): Promise<unknown> {
  const match = /^(sessionStorage|localStorage)\.(get|set|remove|keys)$/.exec(op);
  if (!match) throw Error("Unknown storage operation");
  const [, scope, method] = match;
  const session = scope === "sessionStorage";
  if (session && !callSid) throw Error("Session storage requires a Voice Call");
  const slot = session ? SESSION_SCRATCH : LOCAL;
  if (args.length !== (method === "keys" ? 0 : method === "set" ? 2 : 1)) throw Error("Invalid storage arguments");
  const read = (store?: Store) => new Map(!session || (store && "callSid" in store && store.callSid === callSid) ? store?.entries : []);
  if (method === "keys") return [...read(await storage.get<Store>(slot)).keys()];
  const [key, value] = args;
  if (typeof key !== "string" || !key.trim() || key.length > MAX_KEY)
    throw Error(`Expected a nonblank key up to ${MAX_KEY} characters`);
  if (method === "get") return read(await storage.get<Store>(slot)).get(key);
  if (method === "set") validate(value);
  return storage.transaction(async tx => {
    const data = read(await tx.get<Store>(slot));
    if (method === "remove") {
      if (!data.delete(key)) return false;
    } else {
      data.set(key, value);
      if (data.size > MAX_KEYS) throw Error(`Storage full (${MAX_KEYS} keys)`);
    }
    const entries = [...data];
    if (new TextEncoder().encode(JSON.stringify(entries)).length > MAX_BYTES)
      throw Error(`Storage full (${MAX_BYTES} bytes)`);
    // Arm the fallback in the write transaction, before a terminal callback
    // can be lost. Preserve any earlier keepalive or access deadline.
    if (session && data.size) {
      const alarm = await tx.getAlarm();
      if (alarm === null || alarm > expiresAt) await tx.setAlarm(expiresAt);
    }
    checkWrite();
    if (!data.size) await tx.delete(slot);
    else await tx.put(slot, session ? { callSid, expiresAt, entries } : { entries });
    return true;
  });
}

export async function clearSessionStorage(storage: DurableObjectStorage, callSid: string): Promise<void> {
  await storage.transaction(async tx => {
    const saved = await tx.get<SessionScratch>(SESSION_SCRATCH);
    if (saved && saved.callSid === callSid) await tx.delete(SESSION_SCRATCH);
  });
}
