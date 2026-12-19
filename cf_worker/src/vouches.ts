import type { Env } from "./types";
import { DaytonaApiError, deleteSandbox, findSandboxes } from "./daytona";

export const E164 = /^\+[1-9]\d{7,14}$/;

const DIGIT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

// Only the very next handoff may confirm. A correction, mixed answer or
// missing readback requires another exchange, even if the model says yes.
export function vouchQuestion(name: string, phone: string): string {
  return name === "retract_vouch"
    ? `Retract your vouch for ${speakablePhone(phone)}? Anyone who loses access will permanently lose their workspace. Should I proceed?`
    : `Give ${speakablePhone(phone)} a workspace and the power to vouch for others?`;
}

export function confirmsVouch(lines: string[], phone: string, name: string): boolean {
  const reply = lines.at(-1) ?? "";
  if (!/^Caller: (yes|yeah|yep|correct|that's right|yes please|yes,? (that's )?correct)[.! ]*$/i.test(reply) ||
      lines.slice(0, -1).some(line => !line.startsWith("Voice: "))) return false;
  const normalize = (text: string) => text.toLowerCase()
    .replace(/\b(zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/g,
      word => word === "oh" ? "0" : String(DIGIT_WORDS.indexOf(word)))
    .replace(/\bplus\b/g, "+").replace(/[^a-z0-9+]/g, "");
  return normalize(lines.slice(0,-1).map(line => line.slice(7)).join(" ")) === normalize(vouchQuestion(name, phone));
}

// A phone number as the Voice Agent reads it back: digit by digit, in the groups a listener
// expects, so a mishearing is caught one group at a time.
export function speakablePhone(phone: string): string {
  const say = (digits: string) => Array.from(digits, (digit) => DIGIT_WORDS[Number(digit)]).join(" ");
  if (phone.startsWith("+1") && phone.length === 12) {
    return `plus one, ${say(phone.slice(2, 5))}, ${say(phone.slice(5, 8))}, ${say(phone.slice(8))}`;
  }
  const rest = phone.slice(1);
  const groups = rest.match(/\d{1,3}/g) ?? [];
  if (groups.length > 1 && groups.at(-1)!.length === 1) groups.splice(-2, 2, groups.at(-2)! + groups.at(-1)!);
  return `plus ${groups.map(say).join(", ")}`;
}


// A recipient number as heard. Ten digits mean a North American number only for a caller the
// carrier places in the US; anything else without a country code is refused so the Voice
// Agent asks rather than guesses.
export function normalizeRecipient(raw: string, callerInUs: boolean): { phone: string; assumedCountryCode: boolean } {
  const trimmed = raw.trim();
  if (!/^\+?[\d ().-]+$/.test(trimmed)) throw new Error("give one complete number, without an extension");
  const digits = trimmed.replace(/\D/g, "");
  let phone: string;
  let assumedCountryCode = false;
  if (trimmed.startsWith("+")) phone = `+${digits}`;
  else if (digits.length === 11 && digits.startsWith("1")) phone = `+${digits}`;
  else if (digits.length === 10 && callerInUs) {
    phone = `+1${digits}`;
    assumedCountryCode = true;
  } else if (digits.length === 10) {
    throw new Error("ten digits without a country code; ask the caller which country the number is in");
  } else {
    throw new Error(`${digits.length} digits is not a complete number; ask for the country code and the full number`);
  }
  if (!E164.test(phone)) throw new Error("that is not a valid international phone number; ask again");
  // North American numbers: area code and exchange never start with 0 or 1.
  if (phone.startsWith("+1") && (phone.length !== 12 || !/^\+1[2-9]\d{2}[2-9]/.test(phone))) {
    throw new Error("that is not a valid North American number; read it back and ask again");
  }
  return { phone, assumedCountryCode };
}

// Every mutation checks the originating live call inside the same D1 transaction.
// A retried webhook or a delayed tool cannot act for a later occupant of this number.
const sponsor = `SELECT u.id FROM active_users u JOIN voice_calls c ON c.user_id=u.id
  WHERE u.id=?1 AND c.call_sid=?2 AND c.ended_at IS NULL AND c.phone_number=u.home_phone`;

export async function listVouches(db: D1Database, user: number, call: string) {
  const rows = await db.prepare(`SELECT u.home_phone AS phone FROM vouches v
    JOIN active_users u ON u.id=v.recipient_id
    WHERE v.sponsor_id=(${sponsor}) ORDER BY v.created_at, u.id`).bind(user, call).all<{phone:string}>();
  return { ok: true, vouches: rows.results.map(({phone}) => ({ phone, spoken: speakablePhone(phone) })) };
}

export async function vouch(env: Env, user: number, call: string, phone: string) {
  if (!env.GUEST_AGENT_SECRET ||
      env.GUEST_AGENT_SECRET === env.DAYTONA_AGENT_SECRET) throw new Error("New access is disabled.");
  const db = env.DB;
  const [, edge] = await db.batch([
    db.prepare(`INSERT INTO users(identity_hash, registered_at, home_phone)
      SELECT lower(hex(randomblob(32))), unixepoch(), ?3
      WHERE EXISTS (${sponsor})
        AND NOT EXISTS (SELECT 1 FROM users WHERE home_phone=?3)`).bind(user, call, phone),
    db.prepare(`INSERT INTO vouches(sponsor_id, recipient_id)
      SELECT s.id, u.id FROM (${sponsor}) s JOIN users u ON u.home_phone=?3
      WHERE u.id<>s.id AND u.id<>(SELECT user_id FROM access_root)
      ON CONFLICT DO NOTHING RETURNING recipient_id`).bind(user, call, phone),
  ]);
  if (!edge.results.length) throw new Error("No change. Check your existing vouches.");
  return { ok: true, status: "Vouched. They can call from that number now and vouch for others." };
}

export async function retract(env: Env, user: number, call: string, phone: string) {
  const db = env.DB;
  // Losing the last path retires the entire disconnected component, including
  // every outgoing edge. No other writer can insert a new path mid-sweep.
  const [edge, retired] = await db.batch([
    db.prepare(`DELETE FROM vouches WHERE sponsor_id=(${sponsor})
      AND recipient_id=(SELECT id FROM users WHERE home_phone=?3) RETURNING recipient_id`).bind(user, call, phone),
    db.prepare(`UPDATE users SET reaped_at=unixepoch(), home_phone=NULL, home_used_at=NULL
      WHERE reaped_at IS NULL AND id NOT IN (SELECT id FROM active_users)
        AND EXISTS (SELECT 1 FROM access_root) RETURNING id, identity_hash`),
    db.prepare(`DELETE FROM vouches WHERE sponsor_id NOT IN (SELECT id FROM active_users)
      OR recipient_id NOT IN (SELECT id FROM active_users)`),
    db.prepare(`DELETE FROM pairing_codes WHERE identity_hash NOT IN (SELECT identity_hash FROM active_users)`),
    db.prepare(`INSERT OR IGNORE INTO sandbox_deletions(provider_id,user_id,reaped_at,next_attempt_at)
      SELECT provider_id,user_id,unixepoch(),unixepoch() FROM sandbox_assignments
      WHERE provider_id IS NOT NULL AND user_id IN (SELECT id FROM users WHERE reaped_at IS NOT NULL)`),
    db.prepare(`DELETE FROM sandbox_assignments WHERE user_id IN (SELECT id FROM users WHERE reaped_at IS NOT NULL)`),
  ]);
  if (!edge.results.length) throw new Error("No matching vouch from this caller.");
  const [done, deleted] = await Promise.all([
    Promise.allSettled(retired.results.map(row => disconnect(env, (row as {identity_hash:string}).identity_hash))),
    deleteRevokedSandboxes(env),
  ]);
  const pending = done.some(r => r.status === "rejected") || !deleted;
  return { ok: true, status: retired.results.length ? "Access withdrawn." : "Vouch removed. Another path still grants access.",
    numbers_disconnected: retired.results.length, remote_cleanup_pending: pending };
}

export async function disconnect(env: Env, hash: string) {
  const object = env.VOICE_SESSIONS.get(env.VOICE_SESSIONS.idFromName(hash));
  const response = await object.fetch("https://voice-session/revoke", { method: "POST" });
  if (!response.ok) throw new Error("disconnect pending");
}

// Write before the provider request. A timeout says nothing about whether the
// VM exists, and the assignment row itself disappears on withdrawal.
export async function trackCreate(db: D1Database, userId: number, name: string) {
  const rows = await db.prepare(`INSERT INTO pending_sandbox_creates(name,user_id)
    SELECT ?, id FROM active_users WHERE id=? RETURNING name`).bind(name, userId).all();
  if (!rows.results.length) throw new Error("Access withdrawn before provisioning");
}

async function reconcileWithdrawnCreates(env: Env) {
  const pending = await env.DB.prepare(`SELECT p.name,p.user_id,u.identity_hash FROM pending_sandbox_creates p
    JOIN users u ON u.id=p.user_id WHERE u.reaped_at IS NOT NULL AND p.next_check<=unixepoch()
    ORDER BY p.next_check LIMIT 10`).all<{name:string; user_id:number; identity_hash:string}>();
  await Promise.allSettled(pending.results.map(async row => {
    // Never interpret an empty, eventually consistent search as proof of absence.
    await env.DB.prepare(`UPDATE pending_sandbox_creates SET checks=checks+1,
      next_check=unixepoch()+CASE WHEN checks<10 THEN 60 ELSE 3600 END WHERE name=?`).bind(row.name).run();
    const found = (await findSandboxes(env, `identity-v1:${row.identity_hash}`)).find(s => s.name === row.name);
    if (!found) return;
    await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO sandbox_deletions(provider_id,user_id,reaped_at,next_attempt_at)
        SELECT ?,user_id,unixepoch(),unixepoch() FROM pending_sandbox_creates
        WHERE name=? AND NOT EXISTS (SELECT 1 FROM sandbox_assignments WHERE provider_id=?)`)
        .bind(found.id,row.name,found.id),
      env.DB.prepare(`DELETE FROM pending_sandbox_creates WHERE name=? AND EXISTS
        (SELECT 1 FROM sandbox_deletions WHERE provider_id=? AND user_id=?)`).bind(row.name,found.id,row.user_id),
    ]);
  }));
  return !(await env.DB.prepare(`SELECT 1 FROM pending_sandbox_creates p JOIN users u ON u.id=p.user_id
    WHERE u.reaped_at IS NOT NULL LIMIT 1`).all()).results.length;
}

// Unlike inactivity cleanup, retry every minute. Deleting the Sandbox also
// ends outstanding SSH sessions and preview sockets that token rotation misses.
export async function deleteRevokedSandboxes(env: Env) {
  const reconciled = await reconcileWithdrawnCreates(env);
  const rows = await env.DB.prepare(`SELECT provider_id FROM sandbox_deletions d JOIN users u ON u.id=d.user_id
    WHERE d.deleted_at IS NULL AND (u.reaped_at IS NOT NULL OR d.superseded=1)
      AND NOT EXISTS (SELECT 1 FROM sandbox_assignments WHERE provider_id=d.provider_id)
    ORDER BY d.attempts LIMIT 20`).all<{provider_id:string}>();
  const outcomes = await Promise.allSettled(rows.results.map(async ({provider_id}) => {
    try {
      await deleteSandbox(env, provider_id);
    } catch (e) {
      if (!(e instanceof DaytonaApiError && e.status === 404)) {
        await env.DB.prepare("UPDATE sandbox_deletions SET attempts=attempts+1 WHERE provider_id=?").bind(provider_id).run();
        throw e;
      }
    }
    await env.DB.prepare("UPDATE sandbox_deletions SET deleted_at=unixepoch() WHERE provider_id=?").bind(provider_id).run();
  }));
  return reconciled && rows.results.length < 20 && outcomes.every(r => r.status === "fulfilled");
}
