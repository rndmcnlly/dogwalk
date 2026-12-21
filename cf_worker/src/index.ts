/**
 * Dogwalk Cloudflare Worker
 *
 * TwiML registration, Daytona sandbox lifecycle, Durable Object voice/Agent
 * coordination, and the Access-protected read-only Diagnostics surface.
 * See PSTN_CLOUDFLARE.md for the deployed architecture.
 */

import { createRemoteJWKSet, jwtVerify } from "jose";
import rootWebSecrets from "./root_web_secrets.json";
import { ADMIN_HTML } from "./admin";
import { OPERATOR_TIMING_HTML } from "./operator_timing";
import { operatorCallContent } from "./operator_content";
import { formatTraceparent, isTraceContext, newRootContext } from "./trace_context";
import { type ActivityRow, type CallRow, logsRequest, openRecordedSpanIds, producerFields, projectLogs, projectSpans, tracesRequest } from "./otlp";
import { observeTwilio, processTwilioJobs } from "./provider_timing";
import { LANDING_HTML } from "./landing";
import { PAIR_HTML } from "./pair_page";
import {
  PAIRING_MAX_ATTEMPTS, PAIRING_GLOBAL_ATTEMPTS_PER_MINUTE, normalizePairingCode,
  describeBrowser, describePlace, sha256Hex, splitCredential,
} from "./pairing";
import type { Env } from "./types";
import { deleteRevokedSandboxes, disconnect, trackCreate } from "./vouches";
import {
  ASLEEP_STATUSES, BROKEN_STATUSES, createSandbox, DaytonaApiError, type DaytonaSandbox, deleteSandbox, execute,
  FALLING_ASLEEP, findSandboxes, getSandbox, renewRunLimit, restartSandbox, startOnceAsleep, startSandbox, toolboxOf,
} from "./daytona";

import { FRONTEND_INSTRUCTIONS, VOICE, VoiceSession as VoiceSessionBase } from "./voice_session";

import { CALL_LIMIT_SECONDS, GATHER_TIMEOUT_SECONDS, canOfferRecovery, callSpend, spendSummary } from "./spend";

// Inject hosting here so the call implementation need not import the Worker entry point.
export class VoiceSession extends VoiceSessionBase {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env, async (callSid, phone, userId) => {
      const user = await callUser(env, callSid, phone);
      if (!user || user.id !== userId) throw new Error("call access ended");
      return wakeSandbox(env, state, user, phone, callSid);
    });
  }
}

// --- env ----------------------------------------------------------------

// --- Twilio signature validation ----------------------------------------

/**
 * Validate the Twilio signature header against the request body and URL.
 * Twilio signs with HMAC-SHA1 of `url + params` (sorted, concatenated) using
 * the auth token. The signature is base64.
 *
 * Twilio signs the exact public URL you configure on the phone number. To make
 * validation deterministic and independent of which hostname actually served
 * the request (the custom domain dogwalk.tools vs the workers.dev hostname),
 * we reconstruct the signed URL from PUBLIC_ORIGIN + the request path when it
 * is set. Configure the Twilio webhook to match PUBLIC_ORIGIN exactly:
 *   Voice: A call comes in     -> POST https://dogwalk.tools/voice
 *   Voice: Call status changes -> POST https://dogwalk.tools/voice/status
 * When PUBLIC_ORIGIN is unset (pure local dev) we fall back to the request's
 * own origin. A Media Stream's WebSocket upgrade is signed over its wss URL,
 * which the Worker sees as https, so that caller passes the scheme.
 *
 * Reference: https://www.twilio.com/docs/usage/webhooks/webhooks-security
 */
async function twilioSignatureValid(
  req: Request,
  env: Env,
  signedScheme?: string,
): Promise<{ valid: boolean; url: string }> {
  const authToken = env.TWILIO_AUTH_TOKEN;
  const sigHeader = req.headers.get("x-twilio-signature") ?? "";
  if (!sigHeader || !authToken) return { valid: false, url: "" };

  // Prefer the configured public origin's host so the signed URL matches what
  // Twilio was told to call, regardless of the serving hostname. Fall back to
  // the request's own host when PUBLIC_ORIGIN is not configured (pure local
  // dev).
  const url = new URL(req.url);
  const configuredHost = env.PUBLIC_ORIGIN ? new URL(env.PUBLIC_ORIGIN).host : url.host;
  const scheme = signedScheme ?? url.protocol.replace(":", "");
  const signedUrl = `${scheme}://${configuredHost}${url.pathname}${url.search}`;

  // Twilio sends POST as application/x-www-form-urlencoded for /voice.
  // Clone before formData() consumes the body.
  if (req.method === "POST" && req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") return { valid: false, url: signedUrl };
  const params: [string, string][] = [];
  if (req.method === "POST") {
    const form = await req.clone().formData();
    for (const [k, v] of form.entries()) {
      if (typeof v !== "string" || params.some(([name]) => name === k)) return { valid: false, url: signedUrl };
      params.push([k, v]);
    }
  }
  params.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  let s = signedUrl;
  for (const [k, v] of params) s += k + (v ?? "");

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(authToken),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(s)),
  );
  // base64-encode the mac
  let macB64 = "";
  for (const b of mac) macB64 += String.fromCharCode(b);
  macB64 = btoa(macB64);

  // constant-time-ish comparison
  const expected = macB64;
  if (expected.length !== sigHeader.length) {
    return { valid: false, url: signedUrl };
  }
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ sigHeader.charCodeAt(i);
  }
  return { valid: diff === 0, url: signedUrl };
}

// --- TwiML helpers ------------------------------------------------------

const tw = (s: string) => `<Response>${s}</Response>`;

const Say = (text: string, opts: { voice?: string } = {}) =>
  `<Say voice="${opts.voice ?? "Polly.Joanna"}">${escapeXml(text)}</Say>`;
const Pause = (seconds: number) => `<Pause length="${seconds}"/>`;
const Redirect = (path: string) => `<Redirect method="POST">${escapeXml(path)}</Redirect>`;
const Hangup = () => `<Hangup/>`;
const DialSip = (uri: string, seconds: number) =>
  `<Dial action="/voice/after-live" method="POST" timeLimit="${seconds}"><Sip statusCallback="/voice/provider-status" statusCallbackMethod="POST" statusCallbackEvent="initiated ringing answered completed">${escapeXml(uri)}</Sip></Dial>`;
const secondsLeft = (call: { started_at: number }) =>
  Math.min(CALL_LIMIT_SECONDS, call.started_at + CALL_LIMIT_SECONDS - Math.floor(Date.now() / 1000));
const endAtLimit = () => twiml(Say("This call has reached the one-hour limit. Call back to continue. Goodbye.") + Hangup());
const endNearLimit = () => twiml(Say("Too little time remains before the one-hour limit for recovery. Call back to continue. Goodbye.") + Hangup());

const GatherSpeech = (
  promptText: string,
  actionPath: string,
  attempts: number,
  hints: string[],
) => {
  const hintAttribute = hints.length > 0
    ? ` hints="${escapeXml(hints.slice(0, 500).join(","))}"`
    : "";
  return `<Gather input="speech" speechTimeout="auto" actionOnEmptyResult="true" action="${actionPath}?attempts=${attempts}" method="POST"${hintAttribute} language="en-US">${Say(promptText)}</Gather>`;
};

const GatherDtmf = (promptText: string, actionPath: string) =>
  `<Gather input="dtmf" numDigits="1" timeout="${GATHER_TIMEOUT_SECONDS}" action="${escapeXml(actionPath)}" method="POST">${Say(promptText)}</Gather>`;

const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const textEncoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function hmacSha256(secret: Uint8Array | string, content: string): Promise<Uint8Array> {
  const source = typeof secret === "string" ? textEncoder.encode(secret) : secret;
  const material = new Uint8Array(source.byteLength);
  material.set(source);
  const key = await crypto.subtle.importKey(
    "raw",
    material,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, textEncoder.encode(content)));
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
  return difference === 0;
}

async function sipContextCapability(env: Env, callSid: string): Promise<string> {
  const expiresAt = Math.floor(Date.now() / 1000) + 5 * 60;
  const content = `${callSid}.${expiresAt}`;
  return `${content}.${base64Url(await hmacSha256(env.DOGWALK_IDENTITY_SECRET, `sip-context-v1:${content}`))}`;
}

async function verifySipContext(
  env: Env,
  token: string,
): Promise<{ callSid: string } | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [callSid, expiresRaw, signature] = parts;
  const expiresAt = Number(expiresRaw);
  if (!/^CA[A-Za-z0-9_]{2,64}$/.test(callSid)) return null;
  if (!Number.isInteger(expiresAt) || expiresAt < Math.floor(Date.now() / 1000)) return null;
  const content = `${callSid}.${expiresRaw}`;
  const expected = await hmacSha256(env.DOGWALK_IDENTITY_SECRET, `sip-context-v1:${content}`);
  let actual: Uint8Array;
  try {
    actual = decodeBase64(signature);
  } catch {
    return null;
  }
  return equalBytes(expected, actual) ? { callSid } : null;
}

async function openAiWebhookValid(req: Request, env: Env, body: string): Promise<boolean> {
  if (!env.OPENAI_WEBHOOK_SECRET) return false;
  const webhookId = req.headers.get("webhook-id") ?? "";
  const timestampRaw = req.headers.get("webhook-timestamp") ?? "";
  const timestamp = Number(timestampRaw);
  if (!webhookId || !Number.isInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 5 * 60) return false;
  const encodedSecret = env.OPENAI_WEBHOOK_SECRET.replace(/^whsec_/, "");
  let secret: Uint8Array;
  try {
    secret = decodeBase64(encodedSecret);
  } catch {
    return false;
  }
  const expected = await hmacSha256(secret, `${webhookId}.${timestampRaw}.${body}`);
  const signatures = (req.headers.get("webhook-signature") ?? "").split(/\s+/);
  return signatures.some((candidate) => {
    const [version, encoded] = candidate.split(",", 2);
    if (version !== "v1" || !encoded) return false;
    try {
      return equalBytes(expected, decodeBase64(encoded));
    } catch {
      return false;
    }
  });
}



const MAX_ATTEMPTS = 3;
const MENU_HINTS = ["status", "hang up"];


/** Normalize ASR result: lowercase, remove punctuation, and split into tokens. */
function normalizeSpeech(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

const normalizePhone = (raw: FormDataEntryValue | null): string | null => {
  const phone = String(raw ?? "").trim();
  return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
};

const attemptsFromRequest = (req: Request): number => {
  const parsed = Number(new URL(req.url).searchParams.get("attempts") ?? "1");
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
};


/** A User as Access Control resolves one for a call: by active caller ID. */
interface User {
  id: number;
  identity_hash: string;
  root: number;
}

interface SandboxAssignment {
  user_id: number;
  provider_id: string | null;
  state: string;
  error: string | null;
  provisioning_started_at: number;
  last_checked_at: number | null;
}

const USER_COLUMNS = "u.id, u.identity_hash, (u.id=(SELECT user_id FROM access_root)) AS root";

async function callUser(env: Env, callSid: string, phone: string | null = null, ended = false) {
  return env.DB.prepare(`SELECT ${USER_COLUMNS}, c.started_at FROM voice_calls c JOIN active_users u ON u.id=c.user_id
    WHERE c.call_sid=?1 AND c.phone_number=u.home_phone AND (?2 IS NULL OR c.phone_number=?2)
      AND (?3 OR c.ended_at IS NULL)`).bind(callSid, phone, Number(ended)).first<User & { started_at: number }>();
}

async function getAssignment(env: Env, user: User): Promise<SandboxAssignment | null> {
  return env.DB.prepare(
    `SELECT user_id, provider_id, state, error, provisioning_started_at, last_checked_at
       FROM sandbox_assignments WHERE user_id = ?`,
  ).bind(user.id).first<SandboxAssignment>();
}

/**
 * Project the provider's view of a Sandbox onto the assignment, only while the assignment still
 * names `expected` (null when adopting or creating one). False means a concurrent replacement,
 * reap, or provisioning won, and `sandbox` is no longer this User's.
 */
async function updateAssignment(env: Env, user: User, sandbox: DaytonaSandbox, expected: string | null): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE sandbox_assignments
        SET provider_id = ?, state = ?, error = ?, last_checked_at = ?
      WHERE user_id = ? AND provider_id IS ? AND user_id IN (SELECT id FROM active_users)
        AND NOT EXISTS (SELECT 1 FROM sandbox_deletions WHERE provider_id=?)`,
  ).bind(
    sandbox.id,
    sandbox.status,
    sandbox.error ?? null,
    Math.floor(Date.now() / 1000),
    user.id,
    expected,
    sandbox.id,
  ).run();
  return result.meta.changes === 1;
}

async function ensureSandboxAssignment(env: Env, user: User): Promise<SandboxAssignment> {
  const hash = user.identity_hash;
  const now = Math.floor(Date.now() / 1000);
  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO sandbox_assignments (user_id, state, provisioning_started_at)
     SELECT ?1, 'provisioning', ?2 WHERE EXISTS (SELECT 1 FROM active_users WHERE id=?1)`,
  ).bind(user.id, now).run();
  let assignment = await getAssignment(env, user);
  if (!assignment) throw new Error("sandbox assignment insert failed");
  if (assignment.provider_id) return assignment;

  // Never adopt a reaped Sandbox, pending deletion or already deleted: Daytona's label search is
  // eventually consistent and can show a deleted Sandbox as running for a while, so each is also
  // read directly.
  const pending = await env.DB.prepare("SELECT provider_id FROM sandbox_deletions WHERE user_id = ?")
    .bind(user.id).all<{ provider_id: string }>();
  const doomed = new Set(pending.results.map((row) => row.provider_id));
  const discovered: DaytonaSandbox[] = [];
  for (const { id } of (await findSandboxes(env, `identity-v1:${hash}`)).filter((sandbox) => !doomed.has(sandbox.id))) {
    try {
      discovered.push(await getSandbox(env, id));
    } catch (error) {
      if (!(error instanceof DaytonaApiError) || error.status !== 404) throw error;
    }
  }
  if (discovered.length > 1) {
    await env.DB.prepare(
      "UPDATE sandbox_assignments SET state = 'conflict', error = ? WHERE user_id = ?",
    ).bind("multiple matching Daytona sandboxes", user.id).run();
    throw new Error("multiple matching Daytona sandboxes");
  }
  if (discovered.length === 1) {
    const found = discovered[0];
    if (await updateAssignment(env, user, found, null) && found.name) {
      await env.DB.prepare("DELETE FROM pending_sandbox_creates WHERE user_id=? AND name=?")
        .bind(user.id, found.name).run();
    }
    return (await getAssignment(env, user))!;
  }

  let ownsProvisioning = inserted.meta.changes === 1;
  if (!ownsProvisioning && now - assignment.provisioning_started_at >= 30) {
    const claimed = await env.DB.prepare(
      `UPDATE sandbox_assignments SET provisioning_started_at = ?, state = 'provisioning', error = NULL
        WHERE user_id = ? AND provider_id IS NULL AND provisioning_started_at = ?`,
    ).bind(now, user.id, assignment.provisioning_started_at).run();
    ownsProvisioning = claimed.meta.changes === 1;
  }
  if (!ownsProvisioning) return assignment;

  if (!env.DAYTONA_IMAGE) throw new Error("Daytona image is not configured");
  const name = `dogwalk-${hash.slice(0, 12)}-${crypto.randomUUID().slice(0, 8)}`;
  const secret = user.root ? env.DAYTONA_AGENT_SECRET : env.GUEST_AGENT_SECRET;
  if (!user.root && (!secret || secret === env.DAYTONA_AGENT_SECRET || Object.hasOwn(rootWebSecrets, secret))) throw new Error("Guest provisioning is disabled");
  const secrets = secret ? [secret, ...(user.root ? Object.keys(rootWebSecrets) : [])] : [];
  await trackCreate(env.DB, user.id, name);
  const sandbox = await createSandbox(env, name, `identity-v1:${hash}`, secrets);
  if (!await updateAssignment(env, user, sandbox, null)) {
    // A concurrent discovery may already have adopted this exact Sandbox.
    if ((await getAssignment(env, user))?.provider_id !== sandbox.id) {
      await env.DB.batch([
        env.DB.prepare(`INSERT OR IGNORE INTO sandbox_deletions(provider_id,user_id,reaped_at,next_attempt_at,noticed_at,superseded)
          SELECT ?,?,unixepoch(),unixepoch(),unixepoch(),1
          WHERE NOT EXISTS (SELECT 1 FROM sandbox_assignments WHERE provider_id=?)`).bind(sandbox.id, user.id, sandbox.id),
        env.DB.prepare("DELETE FROM pending_sandbox_creates WHERE name=? AND user_id=?").bind(name,user.id),
      ]);
      await deleteRevokedSandboxes(env);
      throw new Error("Provisioning superseded");
    }
  }
  await env.DB.prepare("DELETE FROM pending_sandbox_creates WHERE name=?").bind(name).run();
  return (await getAssignment(env, user))!;
}

async function resolveSandbox(
  env: Env,
  user: User,
  replaceMissing = true,
  attempt = 0,
): Promise<{ assignment: SandboxAssignment; sandbox?: DaytonaSandbox }> {
  if (attempt > 3) throw new Error("sandbox assignment kept changing");
  const assignment = await ensureSandboxAssignment(env, user);
  if (!assignment.provider_id) return { assignment };
  const now = Math.floor(Date.now() / 1000);
  if (
    assignment.last_checked_at &&
    now - assignment.last_checked_at < 3 &&
    ["queued", "pending", "assigned", "booting"].includes(assignment.state)
  ) {
    return { assignment };
  }
  let sandbox: DaytonaSandbox;
  try {
    sandbox = await getSandbox(env, assignment.provider_id);
  } catch (error) {
    if (!(error instanceof DaytonaApiError) || error.status !== 404 || !replaceMissing) throw error;
    const cleared = await env.DB.prepare(
      `UPDATE sandbox_assignments
          SET provider_id = NULL, state = 'missing', error = NULL, work_until = 0,
              provisioning_started_at = 0, last_checked_at = ?
        WHERE user_id = ? AND provider_id = ?`,
    ).bind(now, user.id, assignment.provider_id).run();
    if (cleared.meta.changes === 1) {
      await audit(env, "sandbox.missing", null, null, { user_id: user.id, provider_id: assignment.provider_id });
    }
    return resolveSandbox(env, user, false, attempt + 1);
  }
  // A reap or replacement that won meanwhile makes this Sandbox someone else's past: look again.
  if (!(await updateAssignment(env, user, sandbox, assignment.provider_id))) {
    return resolveSandbox(env, user, replaceMissing, attempt + 1);
  }
  return { assignment: (await getAssignment(env, user))!, sandbox };
}

// --- Sandbox reaping ----------------------------------------------------

// Identity and Hosting Lifecycle (DOMAIN.md): a Sandbox is reaped once its User has made no
// Voice Call for SANDBOX_REAP_AGE_DAYS. Anything but SANDBOX_REAP_MODE=delete is a dry run that
// only audits sandbox.reap.candidate.
//
// The daily pass is the only party that ever deletes a Sandbox. Reaping takes it out of service
// at once: one transaction, which rechecks idleness, records it in sandbox_deletions and clears
// the assignment, so the User's next call provisions a fresh Sandbox by the ordinary path and
// discovery never adopts the old one. Deleting it at the provider is then cleanup the pass works
// through, this pass and later ones, retrying failures with backoff. The row stays afterwards as
// a tombstone (Daytona's label listing can still show a deleted Sandbox) and as the notice the
// User's next Opening consumes (VoiceSession.sinceLastCall).
const REAP_CRON = "17 10 * * *";
const SANDBOX_REAP_BATCH = 10;
const SANDBOX_DELETE_BATCH = 20;
// Failed deletions are retried after 1, 2, 4, 8, then 16 days; at this many failures the
// operator is told (sandbox.reap.stuck), and retries go on.
const REAP_STUCK_ATTEMPTS = 3;
// A call row without an end is in progress only while it is younger than this; an older one
// lost its status report (Twilio ends any call within four hours).
const CALL_IN_PROGRESS_SECONDS = 86400;

interface ReapCandidate {
  user_id: number;
  provider_id: string;
  last_call_at: number;
}

// No Voice Call by this User started at or after the cutoff (?1), and none is in progress. A call
// from the User's Home counts before /voice has linked it to the User.
const userIdleSince = (user: string) => `NOT EXISTS (
  SELECT 1 FROM voice_calls c
   WHERE (c.user_id = ${user} OR (c.user_id IS NULL AND c.phone_number = (SELECT home_phone FROM users WHERE id = ${user})))
     AND (c.started_at >= ?1 OR (c.ended_at IS NULL AND c.started_at >= unixepoch() - ${CALL_IN_PROGRESS_SECONDS})))`;

async function reapSandboxes(env: Env): Promise<void> {
  const days = Number(env.SANDBOX_REAP_AGE_DAYS ?? "30");
  if (!Number.isFinite(days) || days < 1) {
    console.error(`SANDBOX_REAP_AGE_DAYS must be at least 1; reaping skipped (${env.SANDBOX_REAP_AGE_DAYS})`);
    return;
  }
  const mode = env.SANDBOX_REAP_MODE === "delete" ? "delete" : "dry-run";
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - Math.round(days * 86400);
  const { results } = await env.DB.prepare(
    `SELECT s.user_id, s.provider_id,
            COALESCE((SELECT MAX(c.started_at) FROM voice_calls c WHERE c.user_id = s.user_id), s.created_at) AS last_call_at
       FROM sandbox_assignments s
      WHERE s.user_id <> (SELECT user_id FROM access_root) AND s.provider_id IS NOT NULL AND s.created_at < ?1
        AND s.work_until = 0 AND ${userIdleSince("s.user_id")}
      ORDER BY last_call_at LIMIT ?2`,
  ).bind(cutoff, SANDBOX_REAP_BATCH).all<ReapCandidate>();
  for (const candidate of results) {
    const detail = {
      user_id: candidate.user_id, provider_id: candidate.provider_id, mode,
      last_call_at: candidate.last_call_at, idle_days: Math.floor((now - candidate.last_call_at) / 86400),
    };
    if (mode === "dry-run") {
      await audit(env, "sandbox.reap.candidate", null, null, detail);
      continue;
    }
    // Both statements see the same idleness: a call arriving now either blocks the reap or finds
    // the assignment already cleared and provisions fresh.
    const reap = `user_id = ?2 AND provider_id = ?3 AND work_until = 0 AND ${userIdleSince("?2")}`;
    const [, cleared] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO sandbox_deletions (provider_id, user_id, reaped_at, next_attempt_at)
         SELECT ?3, ?2, unixepoch(), unixepoch() WHERE EXISTS (SELECT 1 FROM sandbox_assignments WHERE ${reap})`,
      ).bind(cutoff, candidate.user_id, candidate.provider_id),
      env.DB.prepare(
        `UPDATE sandbox_assignments
            SET provider_id = NULL, state = 'reaped', error = NULL, work_until = 0, provisioning_started_at = 0, last_checked_at = unixepoch()
          WHERE ${reap}`,
      ).bind(cutoff, candidate.user_id, candidate.provider_id),
    ]);
    if (cleared.meta.changes === 1) await audit(env, "sandbox.reap.started", null, null, detail);
  }
  if (mode === "delete") await deleteReapedSandboxes(env);
}

interface SandboxDeletion {
  provider_id: string;
  user_id: number;
  attempts: number;
}

// Delete reaped Sandboxes at the provider, oldest due first. Nothing here affects any User: the
// Sandboxes are already out of service, so a failure only delays cleanup.
async function deleteReapedSandboxes(env: Env): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT provider_id, user_id, attempts FROM sandbox_deletions
      WHERE deleted_at IS NULL AND superseded=0 AND next_attempt_at <= unixepoch() ORDER BY next_attempt_at LIMIT ?`,
  ).bind(SANDBOX_DELETE_BATCH).all<SandboxDeletion>();
  for (const row of results) {
    const detail = { user_id: row.user_id, provider_id: row.provider_id };
    let alreadyGone = false;
    try {
      await deleteSandbox(env, row.provider_id);
    } catch (error) {
      if (error instanceof DaytonaApiError && error.status === 404) {
        alreadyGone = true;
      } else {
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 200);
        const attempts = row.attempts + 1;
        // Due at the daily pass 1, 2, 4, 8, then 16 days on (an hour early, so the pass finds it due).
        const delay = 86400 * (1 << Math.min(attempts - 1, 4)) - 3600;
        await env.DB.prepare(
          `UPDATE sandbox_deletions SET attempts = ?, last_error = ?, next_attempt_at = unixepoch() + ?
            WHERE provider_id = ? AND deleted_at IS NULL`,
        ).bind(attempts, message, delay, row.provider_id).run();
        await audit(env, "sandbox.reap.failed", null, null, { ...detail, attempts, message });
        if (attempts === REAP_STUCK_ATTEMPTS) await audit(env, "sandbox.reap.stuck", null, null, { ...detail, attempts, message });
        continue;
      }
    }
    const done = await env.DB.prepare(
      "UPDATE sandbox_deletions SET deleted_at = unixepoch(), last_error = NULL WHERE provider_id = ? AND deleted_at IS NULL",
    ).bind(row.provider_id).run();
    if (done.meta.changes === 1) {
      await audit(env, "sandbox.reaped", null, null, { ...detail, attempts: row.attempts, already_gone: alreadyGone });
    }
  }
}

// A disconnected User is inaccessible immediately. Retry teardown and erasure until both finish.
const USER_FORGET_BATCH = 10;
// Free text a diagnostic row can carry (speech, Agent text, session names, directories, provider
// messages and bodies, a pairing's place and device); forgetting a User removes these keys from
// their calls' rows and keeps the rest.
const FORGOTTEN_TEXT_PATHS = ["content_text", "text", "alias", "previous", "directory", "message", "error", "detail", "said",
  "command", "place", "device", "display", "thoughts.tail"]
  .map((key) => `'$.${key}'`).join(", ");


async function forgetReapedUsers(env: Env): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT id, identity_hash FROM users WHERE reaped_at IS NOT NULL AND forgotten_at IS NULL
      AND id NOT IN (SELECT id FROM archived_users) ORDER BY reaped_at LIMIT ?`,
  ).bind(USER_FORGET_BATCH).all<{ id: number; identity_hash: string }>();
  for (const user of results) {
    try {
      await disconnect(env, user.identity_hash);
      const object = env.VOICE_SESSIONS.get(env.VOICE_SESSIONS.idFromName(user.identity_hash));
      const response = await object.fetch("https://voice-session/forget", { method: "POST" });
      if (!response.ok) throw new Error(`voice session ${response.status}: ${(await response.text()).slice(0, 200)}`);
      // Never scrub a previous occupant's records by matching on phone number.
      const calls = `call_sid IN (SELECT call_sid FROM voice_calls WHERE user_id = ?1
        UNION SELECT registered_call_sid FROM users WHERE id = ?1 AND registered_call_sid IS NOT NULL)`;
      const [activity, audits] = await env.DB.batch([
        env.DB.prepare(`UPDATE call_activity SET detail = json_remove(detail, ${FORGOTTEN_TEXT_PATHS})
                         WHERE ${calls} AND json_valid(detail)`).bind(user.id),
        env.DB.prepare(`UPDATE audit_log SET detail = json_remove(detail, ${FORGOTTEN_TEXT_PATHS})
                         WHERE ${calls} AND json_valid(detail)`).bind(user.id),
        env.DB.prepare("UPDATE users SET forgotten_at = unixepoch() WHERE id = ? AND forgotten_at IS NULL").bind(user.id),
      ]);
      await audit(env, "user.forgotten", null, null, {
        user_id: user.id, activity_rows: activity.meta.changes, audit_rows: audits.meta.changes,
      });
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 200);
      await audit(env, "user.forget.failed", null, null, { user_id: user.id, message });
    }
  }
}

// --- Diagnostics --------------------------------------------------------

const accessKeySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

async function adminAuthorized(req: Request, env: Env): Promise<boolean> {
  const authorization = req.headers.get("authorization");
  if (env.ADMIN_PASSWORD && authorization?.startsWith("Basic ")) {
    try {
      const decoded = atob(authorization.slice(6));
      const separator = decoded.indexOf(":");
      const username = decoded.slice(0, separator);
      const password = decoded.slice(separator + 1);
      if (username === "adam" && constantTimeEqual(password, env.ADMIN_PASSWORD)) return true;
    } catch {
      // Fall through to Access JWT validation.
    }
  }

  const teamDomain = env.ACCESS_TEAM_DOMAIN?.replace(/\/$/, "");
  if (!teamDomain || !env.ACCESS_AUD) return false;
  const token = req.headers.get("cf-access-jwt-assertion");
  if (!token) return false;
  try {
    let keySet = accessKeySets.get(teamDomain);
    if (!keySet) {
      keySet = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));
      accessKeySets.set(teamDomain, keySet);
    }
    await jwtVerify(token, keySet, { issuer: teamDomain, audience: env.ACCESS_AUD });
    return true;
  } catch {
    return false;
  }
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

const jsonResponse = (value: unknown, status = 200, extra: Record<string, string> = {}) => new Response(JSON.stringify(value), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
});



async function diagnosticsSnapshot(env: Env, verbose: boolean): Promise<Record<string, unknown>> {

  const [registrationResult, edges] = await env.DB.batch<Record<string, unknown>>([env.DB.prepare(
    `SELECT 'user-' || u.id AS diagnostic_id, u.id AS user_id, u.home_phone AS phone_number,
            u.home_used_at, u.registered_at, u.last_seen_at, u.reaped_at, u.identity_hash,
            s.provider_id, s.state, s.error, s.created_at AS sandbox_created_at, s.last_checked_at,
            (u.id = (SELECT user_id FROM access_root)) AS root
       FROM users u
       LEFT JOIN sandbox_assignments s ON s.user_id = u.id
      WHERE u.id NOT IN (SELECT id FROM archived_users)
      ORDER BY u.registered_at DESC`,
  ), env.DB.prepare(`SELECT 'user-' || sponsor_id AS sponsor,
    'user-' || recipient_id AS recipient, created_at FROM vouches ORDER BY created_at`)]);
  const registrations = registrationResult.results ?? [];
  const vouches = edges.results;
  await Promise.all(registrations.map(async (row) => {
    const providerId = row.provider_id;
    if (typeof providerId !== "string") return;
    try {
      const sandbox = await getSandbox(env, providerId);
      // Only while the assignment still names this Sandbox: a reap or replacement during the
      // read wins, and the snapshot keeps the row as it was read rather than a stale refresh.
      const user = { id: Number(row.user_id), identity_hash: String(row.identity_hash), root: Number(row.root) };
      if (!(await updateAssignment(env, user, sandbox, providerId))) return;
      row.state = sandbox.status;
      row.error = sandbox.error ?? null;
    } catch (error) {
      row.error = error instanceof Error ? error.message : String(error);
    }
  }));


  const auditResult = await env.DB.prepare(
    `SELECT id, ts, event, phone_number, call_sid, detail
       FROM audit_log l WHERE NOT EXISTS (SELECT 1 FROM archived_users a
         WHERE a.registered_call_sid=l.call_sid OR (a.home_phone=l.phone_number AND NOT EXISTS
           (SELECT 1 FROM voice_calls c WHERE c.call_sid=l.call_sid AND c.user_id IS NOT NULL))
            OR a.id=(SELECT user_id FROM voice_calls WHERE call_sid=l.call_sid))
       ORDER BY id DESC LIMIT 100`,
  ).all<Record<string, unknown>>();
  const callResult = await env.DB.prepare(
    `SELECT call_sid, phone_number, status, started_at, last_activity_at,
            ended_at, duration_seconds
       FROM diagnostic_calls
      WHERE ended_at IS NULL AND last_activity_at > unixepoch() - 300
      ORDER BY started_at ASC LIMIT 10`,
  ).all<Record<string, unknown>>();
  const liveCalls = callResult.results ?? [];
  await Promise.all(liveCalls.map(async (call) => {
    const activity = await env.DB.prepare(
      `SELECT id, ts, source, direction, event, detail
         FROM call_activity WHERE call_sid = ? AND event != 'voice.timing'
        ORDER BY id DESC LIMIT 30`,
    ).bind(String(call.call_sid)).all<Record<string, unknown>>();
    call.activity = (activity.results ?? []).reverse();
  }));

  const snapshot = {
    generated_at: Math.floor(Date.now() / 1000),
    verbose,
    registrations,
    vouches,
    live_calls: liveCalls,
    // Totals only, no identifiers, so the redacted lens shows them too.
    spend: await spendSummary(env, 7).catch(() => null),
    audit: auditResult.results ?? [],
  };
  if (verbose) return snapshot;
  return {
    ...snapshot,
    registrations: registrations.map((row) => ({
      ...row,
      phone_number: row.phone_number ? maskPhone(String(row.phone_number)) : null,
      provider_id: row.provider_id ? "assigned" : null,
      identity_hash: undefined,
      error: row.error ? "operator attention required" : null,
    })),

    live_calls: liveCalls.map((call, index) => ({
      ...call,
      phone_number: maskPhone(String(call.phone_number)),
      call_sid: `call-${index + 1}`,
      activity: (call.activity as Record<string, unknown>[]).map(({ detail: _detail, ...activity }) => activity),
    })),
    audit: (auditResult.results ?? []).map((row) => ({
      ...row,
      phone_number: row.phone_number ? maskPhone(String(row.phone_number)) : null,
      call_sid: row.call_sid ? "hidden" : null,
      detail: undefined,
    })),
  };
}

const maskPhone = (phone: string): string => phone.replace(/\d(?=\d{4})/g, "*");

async function diagnosticsState(env: Env, verbose: boolean): Promise<Response> {
  return jsonResponse(await diagnosticsSnapshot(env, verbose));
}

function diagnosticsEvents(env: Env, verbose: boolean): Response {
  const encoder = new TextEncoder();
  let active = true;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const pump = async () => {
        const deadline = Date.now() + 5 * 60 * 1000;
        try {
          while (active && Date.now() < deadline) {
            const snapshot = await diagnosticsSnapshot(env, verbose);
            controller.enqueue(encoder.encode(`event: state\ndata: ${JSON.stringify(snapshot)}\n\n`));
            await new Promise((resolve) => setTimeout(resolve, 10_000));
          }
        } catch (error) {
          if (active) {
            const message = error instanceof Error ? error.message : String(error);
            controller.enqueue(encoder.encode(`event: stream-error\ndata: ${JSON.stringify({ message })}\n\n`));
          }
        } finally {
          if (active) controller.close();
        }
      };
      void pump();
    },
    cancel() {
      active = false;
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-content-type-options": "nosniff",
    },
  });
}

// Bounds for the operator OTLP export. Logs are row-local, so a page reads only its own
// rows. Spans are matched across the whole call, up to the cap.
const OTLP_MAX_ROWS = 20_000;
const OTLP_LOG_PAGE = 500;
// Cross-call span lookups: 90 IDs per query (D1 allows 100 bound parameters), at most 10
// queries and 1,000 rows each. Exceeding either bound is reported as truncation.
const OTLP_CROSS_CALL_BATCH = 90;
const OTLP_CROSS_CALL_BATCHES = 10;
const OTLP_CROSS_CALL_ROWS = 1_000;

/**
 * Metadata-only OTLP/JSON bodies, ready to POST unchanged to a receiver's /v1/logs or
 * /v1/traces. Paging and truncation travel in headers so the body stays pure OTLP.
 */
async function otlpExport(env: Env, params: URLSearchParams, signal: "logs" | "traces"): Promise<Response> {
  const callSid = params.get("call_sid") ?? "";
  const rawAfter = params.get("after") ?? "0";
  const after = Number(rawAfter);
  if (!/^CA[\w-]{1,78}$/.test(callSid) || !/^\d+$/.test(rawAfter) || !Number.isSafeInteger(after)) {
    return jsonResponse({ error: "valid call_sid and nonnegative integer after are required" }, 400);
  }
  const call = await env.DB.prepare("SELECT call_sid, status, started_at, ended_at, trace_id, span_id FROM diagnostic_calls WHERE call_sid = ?")
    .bind(callSid).first<CallRow>();
  if (!call) return jsonResponse({ error: "unknown call" }, 404);
  if (signal === "logs") {
    const rows = await env.DB.prepare(
      "SELECT id, ts, source, event, detail FROM call_activity WHERE call_sid = ? AND id > ? ORDER BY id LIMIT ?",
    ).bind(callSid, after, OTLP_LOG_PAGE + 1).all<ActivityRow>();
    const page = rows.results.slice(0, OTLP_LOG_PAGE);
    return jsonResponse(logsRequest(await projectLogs(call, page)), 200, {
      "x-dogwalk-cursor": String(page.at(-1)?.id ?? after),
      "x-dogwalk-has-more": String(rows.results.length > OTLP_LOG_PAGE),
    });
  }
  const rows = await env.DB.prepare(
    "SELECT id, ts, source, event, detail FROM call_activity WHERE call_sid = ? ORDER BY id LIMIT ?",
  ).bind(callSid, OTLP_MAX_ROWS + 1).all<ActivityRow>();
  let truncated = rows.results.length > OTLP_MAX_ROWS;
  const own = rows.results.slice(0, OTLP_MAX_ROWS);
  // Work started here may have ended under a later call. Its end rows stay where they were
  // observed; fetch them by span ID (indexed) so the interval can complete.
  const open = openRecordedSpanIds(own);
  if (open.length > OTLP_CROSS_CALL_BATCH * OTLP_CROSS_CALL_BATCHES) truncated = true;
  const later: ActivityRow[] = [];
  for (let i = 0; i < Math.min(open.length, OTLP_CROSS_CALL_BATCH * OTLP_CROSS_CALL_BATCHES); i += OTLP_CROSS_CALL_BATCH) {
    const batch = open.slice(i, i + OTLP_CROSS_CALL_BATCH);
    const found = await env.DB.prepare(
      `SELECT id, ts, source, event, detail FROM call_activity
        WHERE json_extract(detail, '$.span_id') IN (${batch.map(() => "?").join(", ")}) AND call_sid != ?
        ORDER BY id LIMIT ?`,
    ).bind(...batch, callSid, OTLP_CROSS_CALL_ROWS + 1).all<ActivityRow>();
    if (found.results.length > OTLP_CROSS_CALL_ROWS) truncated = true;
    later.push(...found.results.slice(0, OTLP_CROSS_CALL_ROWS));
  }
  return jsonResponse(tracesRequest(await projectSpans(call, [...own, ...later])), 200,
    { "x-dogwalk-truncated": String(truncated) });
}

async function handleAdmin(req: Request, env: Env, pathname: string): Promise<Response> {
  if (!(await adminAuthorized(req, env))) {
    const headers: Record<string, string> = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
    if (env.ADMIN_PASSWORD) headers["www-authenticate"] = 'Basic realm="Dogwalk Diagnostics"';
    return new Response("unauthorized", { status: env.ADMIN_PASSWORD ? 401 : 403, headers });
  }

  if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
  if (pathname === "/admin/api/active-assignments") {
    const rows = await env.DB.prepare(`SELECT s.provider_id FROM sandbox_assignments s
      JOIN active_users u ON u.id=s.user_id WHERE s.provider_id IS NOT NULL
      AND s.work_until = 0
      AND NOT EXISTS (SELECT 1 FROM voice_calls c WHERE c.user_id=s.user_id
        AND c.ended_at IS NULL AND c.started_at >= unixepoch() - ${CALL_IN_PROGRESS_SECONDS})
      AND NOT EXISTS (SELECT 1 FROM sandbox_deletions d WHERE d.provider_id=s.provider_id)`)
      .all<{provider_id:string}>();
    return Response.json(rows.results.map(r => r.provider_id), { headers: { "cache-control": "no-store" } });
  }
  if (pathname === "/admin/timing" || pathname === "/admin/timing/") {
    return new Response(OPERATOR_TIMING_HTML, { headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
      "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY",
    } });
  }
  if (pathname === "/admin/api/timing/calls") {
    const calls = await env.DB.prepare(
      "SELECT call_sid, phone_number, status, started_at, ended_at, duration_seconds FROM diagnostic_calls ORDER BY started_at DESC, call_sid LIMIT 50",
    ).all<{ call_sid: string; phone_number: string; status: string; started_at: number; ended_at: number | null; duration_seconds: number | null }>();
    return jsonResponse({ calls: calls.results.map(({ phone_number, ...call }) => ({ ...call, caller: maskPhone(phone_number) })), server_ms: Date.now() });
  }
  if (pathname === "/admin/api/timing/content") {
    const callSid = new URL(req.url).searchParams.get("call_sid") ?? "";
    if (!/^CA[\w-]{1,78}$/.test(callSid)) return jsonResponse({ error: "valid call_sid is required" }, 400);
    try {
      const content = await operatorCallContent(env, callSid);
      return content ? jsonResponse(content) : jsonResponse({ error: "unknown call" }, 404);
    } catch {
      return jsonResponse({ error: "saved content is temporarily unavailable" }, 503);
    }
  }
  if (pathname === "/admin/api/otlp/v1/logs" || pathname === "/admin/api/otlp/v1/traces") {
    return otlpExport(env, new URL(req.url).searchParams, pathname.endsWith("/logs") ? "logs" : "traces");
  }
  if (pathname === "/admin/api/timing") {
    const params = new URL(req.url).searchParams;
    const callSid = params.get("call_sid") ?? "";
    const rawAfter = params.get("after") ?? "0";
    const after = Number(rawAfter);
    if (!/^CA[\w-]{1,78}$/.test(callSid) || !/^\d+$/.test(rawAfter) || !Number.isSafeInteger(after)) {
      return jsonResponse({ error: "valid call_sid and nonnegative integer after are required" }, 400);
    }
    const call = await env.DB.prepare(
      "SELECT call_sid, phone_number, status, started_at, ended_at, duration_seconds FROM diagnostic_calls WHERE call_sid = ?",
    ).bind(callSid).first<{ call_sid: string; phone_number: string; status: string; started_at: number; ended_at: number | null; duration_seconds: number | null }>();
    if (!call) return jsonResponse({ error: "unknown call" }, 404);
    // Cursor is insertion order, not event time: late-flushed observations can have
    // earlier ts_ms. Clients merge by id and sort by observation time when drawing.
    const rows = await env.DB.prepare(
      "SELECT id, ts, source, event, detail FROM call_activity WHERE call_sid = ? AND id > ? ORDER BY id LIMIT 501",
    ).bind(callSid, after).all<{ id: number; ts: number; source: string; event: string; detail: string | null }>();
    const events = rows.results.slice(0, 500).map(({ detail, ...row }) => {
      let parsed: unknown = {};
      try {
        parsed = JSON.parse(detail ?? "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) parsed = { malformed_detail: true };
      } catch { parsed = { malformed_detail: true }; }
      return { ...row, detail: parsed };
    });
    const { phone_number, ...metadata } = call;
    return jsonResponse({ call: { ...metadata, caller: maskPhone(phone_number) }, events,
      cursor: events.at(-1)?.id ?? after, has_more: rows.results.length > 500, server_ms: Date.now() });
  }
  if (pathname === "/admin" || pathname === "/admin/") {
    return new Response(ADMIN_HTML, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const verbose = new URL(req.url).searchParams.get("verbose") === "1";
  if (pathname === "/admin/api/state") return diagnosticsState(env, verbose);
  if (pathname === "/admin/api/events") return diagnosticsEvents(env, verbose);
  if (pathname === "/admin/api/calls") {
    if (!verbose) return new Response("calls require verbose=1", { status: 400 });
    const limit = Math.min(20, Math.max(1, Number(new URL(req.url).searchParams.get("limit") ?? "5") || 5));
    const timing = new URL(req.url).searchParams.get("timing") === "1";
    const calls = await env.DB.prepare(
      `SELECT call_sid, status, started_at, ended_at, duration_seconds FROM diagnostic_calls ORDER BY started_at DESC LIMIT ?`,
    ).bind(limit).all<Record<string, unknown>>();
    const withActivity = await Promise.all(calls.results.map(async (call) => ({
      ...call,
      activity: (await env.DB.prepare(
        "SELECT ts, source, event, detail FROM call_activity WHERE call_sid = ? AND (? OR event != 'voice.timing') ORDER BY id",
      ).bind(call.call_sid, timing ? 1 : 0).all()).results,
      spend: await callSpend(env, String(call.call_sid)),
    })));
    return jsonResponse(withActivity);
  }
  if (pathname === "/admin/api/spend") {
    const days = Math.min(31, Math.max(1, Number(new URL(req.url).searchParams.get("days") ?? "7") || 7));
    return jsonResponse(await spendSummary(env, days));
  }
  if (pathname === "/admin/api/conversations") {
    // Conversation content is never part of the redacted default lens.
    if (!verbose) return new Response("conversations require verbose=1", { status: 400 });
    const assignments = await env.DB.prepare(
      // A forgotten User's Voice Session is wiped; reading it would only recreate empty keys.
      "SELECT u.identity_hash FROM sandbox_assignments s JOIN active_users u ON u.id = s.user_id WHERE u.forgotten_at IS NULL",
    ).all<{ identity_hash: string }>();
    const conversations = await Promise.all(assignments.results.map(async ({ identity_hash }) => {
      const object = env.VOICE_SESSIONS.get(env.VOICE_SESSIONS.idFromName(identity_hash));
      return (await object.fetch("https://voice-session/conversation")).json();
    }));
    return jsonResponse(conversations);
  }
  return new Response("not found", { status: 404 });
}

// --- Paired Browser -----------------------------------------------------
//
// A browser claims a Pairing Code it heard in a call, waits for the caller to accept, then
// holds a credential `<identity>.<secret>`: the identity half routes to the sandbox-keyed
// VoiceSession, which alone checks the secret. No secret travels in a URL.

async function handlePair(req: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname === "/pair" && req.method === "GET") {
    return new Response(PAIR_HTML, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (url.pathname === "/pair/claim" && req.method === "POST") {
    // Shared D1 counters, not isolate-local memory or per-IP limits. Distributing
    // guesses across browsers/addresses cannot bypass either budget.
    const budget = await env.DB.batch([
      env.DB.prepare("DELETE FROM pairing_claim_budget WHERE minute < unixepoch() / 60"),
      env.DB.prepare(`INSERT INTO pairing_claim_budget (minute, attempts) VALUES (unixepoch() / 60, 1)
        ON CONFLICT(minute) DO UPDATE SET attempts = attempts + 1 RETURNING attempts`),
    ]);
    const budgetRow = budget[1].results[0] as { attempts: number } | undefined;
    if (Number(budgetRow?.attempts ?? Infinity) > PAIRING_GLOBAL_ATTEMPTS_PER_MINUTE) {
      return jsonResponse({ error: "too many pairing attempts; try again in a minute" }, 429);
    }
    const body = await req.json<{ code?: unknown }>().catch(() => ({ code: null }));
    const code = typeof body?.code === "string" && body.code.length <= 100 ? normalizePairingCode(body.code) : null;
    if (!code) return jsonResponse({ error: "enter the number and two words, such as 123-adroitness-aardvark" }, 400);
    const codeHash = await sha256Hex(code.code);
    // A D1 batch is transactional: concurrent claims cannot overrun the five
    // guesses or redeem a code twice. A successful claim spends the row too.
    const claims = await env.DB.batch([
      env.DB.prepare("UPDATE pairing_codes SET attempts = attempts + 1 WHERE nameplate = ? AND expires_at > unixepoch()")
        .bind(code.nameplate),
      env.DB.prepare("DELETE FROM pairing_codes WHERE nameplate = ? AND code_hash = ? AND attempts <= ? AND expires_at > unixepoch() RETURNING identity_hash")
        .bind(code.nameplate, codeHash, PAIRING_MAX_ATTEMPTS),
      env.DB.prepare("DELETE FROM pairing_codes WHERE attempts >= ? OR expires_at <= unixepoch()")
        .bind(PAIRING_MAX_ATTEMPTS),
    ]);
    const row = claims[1].results[0] as { identity_hash: string } | undefined;
    if (!row || !await knownIdentity(env, row.identity_hash)) return jsonResponse({ error: "unknown or expired pairing code" }, 404);
    const cf = (req as Request & { cf?: { city?: unknown; region?: unknown; country?: unknown } }).cf;
    return voiceSessionFor(env, row.identity_hash).fetch("https://voice-session/pair/claim", {
      method: "POST",
      headers: {
        "x-dogwalk-code-hash": codeHash,
        "x-dogwalk-browser": describeBrowser(req.headers.get("user-agent") ?? ""),
        "x-dogwalk-place": describePlace(cf),
      },
    });
  }
  if (url.pathname === "/pair/claim/status" && req.method === "GET") {
    const ticket = splitCredential(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null);
    if (!ticket || !(await knownIdentity(env, ticket.identity))) return jsonResponse({ state: "expired" });
    return voiceSessionFor(env, ticket.identity).fetch("https://voice-session/pair/claim/status", {
      headers: { "x-dogwalk-secret": ticket.secret },
    });
  }
  // Files a board on the browser's Display names, read from the Sandbox only while it runs.
  if (url.pathname === "/pair/file" && req.method === "GET") {
    const credential = splitCredential(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null);
    if (!credential || !(await knownIdentity(env, credential.identity))) return jsonResponse({ error: "this pairing has expired" }, 401);
    return voiceSessionFor(env, credential.identity).fetch(`https://voice-session${url.pathname}${url.search}`, {
      headers: { "x-dogwalk-secret": credential.secret },
    });
  }
  // Upload: a file's bytes streamed into the folder a board's live Upload grant names.
  if (url.pathname === "/pair/upload" && req.method === "POST") {
    const credential = splitCredential(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null);
    if (!credential || !(await knownIdentity(env, credential.identity))) return jsonResponse({ error: "this pairing has expired" }, 401);
    const forwarded = new Headers({ "x-dogwalk-secret": credential.secret });
    for (const name of ["x-dogwalk-file-name", "x-dogwalk-file-size", "x-dogwalk-file-type", "x-dogwalk-upload-last"]) {
      const value = req.headers.get(name);
      if (value !== null) forwarded.set(name, value);
    }
    return voiceSessionFor(env, credential.identity).fetch(`https://voice-session${url.pathname}${url.search}`, {
      method: "POST", headers: forwarded, body: req.body,
    });
  }
  if (url.pathname === "/pair/ws") {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("expected a WebSocket", { status: 426 });
    const identity = url.searchParams.get("for") ?? "";
    if (!/^[0-9a-f]{16,128}$/.test(identity) || !(await knownIdentity(env, identity))) {
      return new Response("unknown pairing", { status: 404 });
    }
    return voiceSessionFor(env, identity).fetch("https://voice-session/pair/ws", { headers: req.headers });
  }
  return new Response("not found", { status: 404 });
}

// Only identities with a Sandbox Assignment get a VoiceSession; random ones never create objects.
async function knownIdentity(env: Env, identity: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS ok FROM active_users u JOIN sandbox_assignments s ON s.user_id = u.id WHERE u.identity_hash = ? AND u.reaped_at IS NULL",
  ).bind(identity).first();
  return Boolean(row);
}

function voiceSessionFor(env: Env, identity: string): DurableObjectStub {
  return env.VOICE_SESSIONS.get(env.VOICE_SESSIONS.idFromName(identity));
}

// --- /voice routing -----------------------------------------------------

export default {
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (event.cron === REAP_CRON) {
      ctx.waitUntil(reapSandboxes(env));
      return;
    }
    ctx.waitUntil(deleteRevokedSandboxes(env));
    ctx.waitUntil(retryLiveHangups(env));
    ctx.waitUntil(forgetReapedUsers(env));
    ctx.waitUntil(processTwilioJobs(env));
  },
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/" && req.method === "GET") {
      return new Response(LANDING_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" },
      });
    }

    // GET /healthz: does not require Twilio validation.
    if (url.pathname === "/healthz") {
      return new Response("ok\n", { headers: { "content-type": "text/plain" } });
    }

    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      return handleAdmin(req, env, url.pathname);
    }

    if (url.pathname === "/pair" || url.pathname.startsWith("/pair/")) {
      return handlePair(req, env, url);
    }

    if (url.pathname === "/voice" && req.method === "POST") {
      return handleVoice(req, env, ctx);
    }
    if (url.pathname === "/openai/live" && req.method === "POST") {
      return handleOpenAiLiveWebhook(req, env);
    }
    if (url.pathname === "/voice/after-live" && req.method === "POST") {
      return handleAfterLive(req, env, ctx);
    }
    if (url.pathname === "/voice/recovery" && req.method === "POST") {
      return handleRecovery(req, env);
    }
    if (url.pathname === "/voice/recovery/confirm" && req.method === "POST") {
      return handleRecoveryConfirm(req, env);
    }

    if (url.pathname === "/voice/menu" && req.method === "POST") {
      return handleMenu(req, env, ctx);
    }

    if (url.pathname === "/voice/status" && req.method === "POST") {
      return handleCallStatus(req, env, ctx);
    }
    if (url.pathname === "/voice/provider-status" && req.method === "POST") {
      return handleProviderStatus(req, env, ctx);
    }
    return new Response("not found", { status: 404 });
  },
};

// --- main /voice entrypoint --------------------------------------------

async function handleVoice(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const receivedMs = Date.now();
  // Twilio signature check. We clone the body because formData() consumes it.
  const sig = await twilioSignatureValid(req, env);
  if (!sig.valid) {
    return new Response("forbidden", { status: 403 });
  }
  const form = await req.clone().formData();
  const from = normalizePhone(form.get("From"));
  const callSid = String(form.get("CallSid") ?? "");
  if (!from || !callSid) {
    return twiml(Say("Dogwalk could not verify this phone number. Goodbye.") + Hangup());
  }

  await recordCallStarted(env, from, callSid);
  deferTwilioObservation(env, ctx, form, callSid, receivedMs);
  await audit(env, "call.entered", from, callSid, { signedUrl: sig.url });
  // Caller-ID attestation (STIR/SHAKEN) is the only evidence that From is genuine, since
  // the Twilio signature proves only that Twilio sent this request. Record it once per call
  // with which parameters the carrier supplied (keys only, plus non-identifying values).
  // Re-entering /voice in the same call (after the in-call menu) omits StirVerstat, so only
  // the first entry is evidence.
  const attested = callSid ? await env.DB.prepare(
    "SELECT 1 FROM call_activity WHERE call_sid = ? AND event = 'call.attestation' LIMIT 1",
  ).bind(callSid).first() : null;
  if (!attested) {
    const keys = Array.from(new Set(Array.from(form.keys()))).sort();
    await audit(env, "call.attestation", from, callSid, {
      stir_verstat: form.get("StirVerstat") ? String(form.get("StirVerstat")) : null,
      caller_name_present: Boolean(form.get("CallerName")),
      from_country: form.get("FromCountry") ? String(form.get("FromCountry")) : null,
      parameters: keys,
    });
  }

  const user = await callUser(env, callSid, from);
  if (user) {
    await env.DB.prepare("UPDATE users SET last_seen_at=unixepoch(), home_used_at=unixepoch() WHERE id=?").bind(user.id).run();
    await audit(env, "caller.admitted", from, callSid, { user_id: user.id });
    // Pairing and diagnostics use the assignment even before the first Workspace request.
    // Leave provisioning unclaimed so the first tool can claim it immediately.
    try {
      await env.DB.prepare(`INSERT OR IGNORE INTO sandbox_assignments (user_id, state, provisioning_started_at)
        SELECT id, 'unassigned', 0 FROM active_users WHERE id=?`).bind(user.id).run();
      if (!env.OPENAI_PROJECT_ID) throw new Error("OPENAI_PROJECT_ID is not configured");
      const context = await sipContextCapability(env, callSid);
      const sipUri = `sip:${env.OPENAI_PROJECT_ID}@sip.api.openai.com;transport=tls;secure=true?x-dogwalk-context=${encodeURIComponent(context)}`;
      const remaining = secondsLeft(user);
      return remaining > 0 ? twiml(DialSip(sipUri, remaining)) : endAtLimit();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await audit(env, "sandbox.error", from, callSid, { message: message.slice(0, 200) });
      return twiml(Say("Dogwalk could not reach your workspace. Try again later. Goodbye.") + Hangup());
    }
  }

  await audit(env, "caller.denied", from, callSid, {});
  return twiml(Say("This number has no Dogwalk access. Ask someone with access to vouch for this number, then call again.") + Hangup());
}

// Request a start on demand. The Agent Connection handles the wait for the service.
async function wakeSandbox(env: Env, ctx: Pick<ExecutionContext, "waitUntil">, user: User, from: string, callSid: string): Promise<string> {
  const { assignment, sandbox } = await resolveSandbox(env, user);
  if (!assignment.provider_id) throw new Error("Sandbox provisioning is pending; try again shortly");
  if (sandbox && BROKEN_STATUSES.includes(sandbox.status)) {
    await audit(env, "sandbox.unavailable", from, callSid, { state: sandbox.status });
    throw new Error("Workspace unavailable. Offer open_recovery_menu.");
  }
  if (sandbox && ASLEEP_STATUSES.includes(sandbox.status)) {
    const started = await startSandbox(env, sandbox.id);
    await updateAssignment(env, user, started, sandbox.id);
    await audit(env, "sandbox.start.requested", from, callSid, { state: sandbox.status });
  } else if (sandbox && sandbox.status in FALLING_ASLEEP) {
    await audit(env, "sandbox.start.requested", from, callSid, { state: sandbox.status });
    ctx.waitUntil(startOnceAsleep(env, sandbox.id, FALLING_ASLEEP[sandbox.status])
      .catch((error) => audit(env, "sandbox.start.failed", from, callSid, { message: (error instanceof Error ? error.message : String(error)).slice(0, 200) })));
  } else {
    const state = sandbox?.status ?? assignment.state;
    await audit(env, state === "running" ? "sandbox.ready" : "sandbox.waking", from, callSid, { state });
    if (sandbox?.status === "running") ctx.waitUntil(renewRunLimit(env, sandbox.id).catch((error) => console.error("run limit renewal failed", error)));
  }
  return assignment.provider_id;
}

async function handleAfterLive(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const receivedMs = Date.now();
  const signature = await twilioSignatureValid(req, env);
  if (!signature.valid) return new Response("forbidden", { status: 403 });
  const form = await req.clone().formData();
  const from = normalizePhone(form.get("From"));
  const callSid = String(form.get("CallSid") ?? "");
  const user = from && callSid ? await callUser(env, callSid, from) : null;
  if (!from || !user) return twiml(Hangup());
  // Dial's result supplies an explicit parent/child relationship even if an
  // asynchronous SIP progress callback was lost. No SIP URI/capability is saved.
  if (form.get("DialCallSid")) {
    const child = new FormData();
    child.set("AccountSid", String(form.get("AccountSid") ?? ""));
    child.set("CallSid", String(form.get("DialCallSid")));
    child.set("ParentCallSid", callSid);
    child.set("CallStatus", String(form.get("DialCallStatus") ?? "unknown"));
    deferTwilioObservation(env, ctx, child, callSid, receivedMs);
  }
  const handoff = await env.DB.prepare(
    "SELECT action FROM call_handoffs WHERE call_sid = ? AND phone_number = ?",
  ).bind(callSid, from).first<{ action: string }>();
  await env.DB.prepare("DELETE FROM call_handoffs WHERE call_sid = ?").bind(callSid).run();
  if (handoff?.action === "hangup") return twiml(Hangup());
  // Leave time to hear and answer the recovery prompt when the SIP leg ends.
  if (secondsLeft(user) <= 0) return endAtLimit();
  const prefix = handoff?.action === "recovery" ? "Recovery options. " : await voiceRefusal(env, callSid) ?? "Voice dropped. ";
  return canOfferRecovery(secondsLeft(user)) ? recoveryMenu(prefix) : endNearLimit();
}

// Why GPT-Live refused this call in the last few minutes, said plainly, or null when it did not
// (a drop after voice connected). Restarting the sandbox will not help a refusal; the menu says so.
async function voiceRefusal(env: Env, callSid: string): Promise<string | null> {
  const row = await env.DB.prepare(
    "SELECT detail FROM audit_log WHERE call_sid = ? AND event = 'voice.live.accept.failed' AND ts >= ? ORDER BY id DESC LIMIT 1",
  ).bind(callSid, Math.floor(Date.now() / 1000) - 300).first<{ detail: string }>().catch(() => null);
  if (!row) return null;
  const detail = JSON.parse(row.detail) as { status?: number; code?: string | null };
  if (detail.code === "credit_balance_exhausted") {
    return "The voice service refused the call: the account is out of credit. Restarting the sandbox will not fix that. ";
  }
  if (detail.code === "insufficient_quota" || detail.code === "billing_hard_limit_reached") {
    // Two stops look alike from here: the account's prepaid credit, and the Dogwalk project's
    // hard monthly budget. Only an estimate at or past the budget names the budget alone.
    const spend = await spendSummary(env, 1).catch(() => null);
    const budget = spend?.budget_usd ? `its ${spend.budget_usd} dollar monthly budget` : "its monthly budget";
    const reason = spend?.budget_usd && spend.month_usd >= spend.budget_usd ? `Dogwalk has most likely reached ${budget}`
      : `the account is out of credit or Dogwalk has reached ${budget}`;
    return `The voice service refused the call: ${reason}. Restarting the sandbox will not fix that. `;
  }
  if (detail.status === 429) {
    // A rate limit, not billing: it passes on its own.
    return "The voice service is busy and refused the call for now. Try again in a minute. ";
  }
  return `The voice service refused the call${detail.status ? `, error ${detail.status}` : ""}. `;
}

function recoveryMenu(prefix = ""): Response {
  return twiml(
    // Ordered by consequence: the first option is the harmless one.
    GatherDtmf(`${prefix}Press 1 to reconnect. 2 to restart the sandbox, which stops running work. 3 to replace it. 9 to hang up.`, "/voice/recovery") +
    Hangup(),
  );
}

async function handleRecovery(req: Request, env: Env): Promise<Response> {
  const signature = await twilioSignatureValid(req, env);
  if (!signature.valid) return new Response("forbidden", { status: 403 });
  const form = await req.clone().formData();
  const from = normalizePhone(form.get("From"));
  const callSid = String(form.get("CallSid") ?? "");
  const digit = String(form.get("Digits") ?? "");
  const user = from && callSid ? await callUser(env, callSid, from) : null;
  if (!from || !user) return twiml(Hangup());
  if (secondsLeft(user) <= 0) return endAtLimit();
  if (digit === "9") return twiml(Hangup());
  if (digit === "1" || digit === "0") return twiml(Redirect("/voice"));
  if (!canOfferRecovery(secondsLeft(user))) return endNearLimit();
  if (digit === "3") {
    return twiml(
      GatherDtmf(
        "Replacement destroys all workspace files and session history. Press 3 again to confirm.",
        "/voice/recovery/confirm",
      ) + Hangup(),
    );
  }
  if (digit === "2") {
    const assignment = await getAssignment(env, user);
    if (!assignment?.provider_id) return twiml(Redirect("/voice"));
    try {
      await restartSandbox(env, assignment.provider_id);
      await audit(env, "sandbox.restart.requested", from, callSid, {});
      return twiml(Say("Restarting.") + Pause(5) + Redirect("/voice"));
    } catch {
      return canOfferRecovery(secondsLeft(user)) ? recoveryMenu("Restart failed. ") : endNearLimit();
    }
  }
  return recoveryMenu();
}

async function handleRecoveryConfirm(req: Request, env: Env): Promise<Response> {
  const signature = await twilioSignatureValid(req, env);
  if (!signature.valid) return new Response("forbidden", { status: 403 });
  const form = await req.clone().formData();
  const from = normalizePhone(form.get("From"));
  const callSid = String(form.get("CallSid") ?? "");
  const user = from && callSid ? await callUser(env, callSid, from) : null;
  if (user && secondsLeft(user) <= 0) return endAtLimit();
  if (user && !canOfferRecovery(secondsLeft(user))) return endNearLimit();
  if (!from || String(form.get("Digits") ?? "") !== "3" || !user) {
    return recoveryMenu("Cancelled. ");
  }
  const assignment = await getAssignment(env, user);
  if (assignment?.provider_id) {
    try {
      await deleteSandbox(env, assignment.provider_id);
    } catch (error) {
      if (!(error instanceof DaytonaApiError) || error.status !== 404)
        return canOfferRecovery(secondsLeft(user)) ? recoveryMenu("Replacement failed. ") : endNearLimit();
    }
    await env.DB.prepare(
      `UPDATE sandbox_assignments SET provider_id = NULL, state = 'missing', error = NULL, work_until = 0,
         provisioning_started_at = 0, last_checked_at = unixepoch() WHERE user_id = ?`,
    ).bind(user.id).run();
    await audit(env, "sandbox.replacement.confirmed", from, callSid, {});
  }
  return twiml(Say("Replacing.") + Pause(5) + Redirect("/voice"));
}

async function handleOpenAiLiveWebhook(req: Request, env: Env): Promise<Response> {
  const body = await req.text();
  if (!(await openAiWebhookValid(req, env, body))) return new Response("invalid webhook signature", { status: 400 });

  let event: Record<string, any>;
  try {
    event = JSON.parse(body);
  } catch {
    return new Response("invalid webhook payload", { status: 400 });
  }
  if (!["live.transport.incoming", "live.call.incoming"].includes(String(event.type))) {
    return new Response(null, { status: 204 });
  }
  if (event.type === "live.transport.incoming" && event.data?.type !== "sip") {
    return new Response(null, { status: 204 });
  }

  const liveSessionId = String(event.data?.session_id ?? "");
  const sipHeaders = Array.isArray(event.data?.sip_headers) ? event.data.sip_headers : [];
  const contextHeader = sipHeaders.find((header: any) =>
    String(header?.name ?? "").toLowerCase() === "x-dogwalk-context"
  );
  const context = liveSessionId && contextHeader
    ? await verifySipContext(env, String(contextHeader.value ?? ""))
    : null;
  if (!context) {
    if (liveSessionId) await decideLiveCall(env, liveSessionId, "reject", { status_code: 403 });
    return new Response(null, { status: 204 });
  }

  // Voice admission is independent of Daytona availability.
  const user = await callUser(env, context.callSid);
  const caller = await env.DB.prepare("SELECT phone_number FROM voice_calls WHERE call_sid=?")
    .bind(context.callSid).first<{ phone_number: string }>();
  const assignment = user ? await getAssignment(env, user) : null;
  if (!user || !caller || !assignment || secondsLeft(user) <= 0) {
    await decideLiveCall(env, liveSessionId, "reject", { status_code: 486 });
    return new Response(null, { status: 204 });
  }

  const object = env.VOICE_SESSIONS.get(env.VOICE_SESSIONS.idFromName(user.identity_hash));
  const headers = new Headers({
    "x-dogwalk-phone": caller.phone_number,
    ...(user.root === 1 ? {"x-dogwalk-root-capture": "1"} : {}),
    "x-dogwalk-user": String(user.id),
    ...(assignment.provider_id ? { "x-dogwalk-sandbox-id": assignment.provider_id } : {}),
    "x-dogwalk-call-sid": context.callSid,
    "x-dogwalk-started-at": String(user.started_at),
    "x-dogwalk-live-session-id": liveSessionId,
    "x-dogwalk-identity": user.identity_hash,
  });
  const traceparent = await callTraceparent(env, context.callSid);
  if (traceparent) headers.set("traceparent", traceparent);
  const prepare = await object.fetch("https://voice-session/prepare", { method: "POST", headers });
  if (!prepare.ok) {
    await decideLiveCall(env, liveSessionId, "reject", { status_code: prepare.status === 409 ? 486 : 500 });
    return new Response(null, { status: 204 });
  }
  // Client delegation: GPT-Live only converses. The VoiceSession Durable Object runs the
  // Orchestrator and answers each delegation through the sideband.
  const accepted = await decideLiveCall(env, liveSessionId, "accept", {
    session: {
      type: "live",
      model: env.OPENAI_LIVE_MODEL ?? "gpt-live-1.2",
      instructions: FRONTEND_INSTRUCTIONS,
      audio: { output: { voice: VOICE } },
      delegation: { type: "client", acknowledgement_delay_ms: 400 },
    },
  });
  if (!accepted.ok) {
    // Recorded so the call's own activity says why voice never arrived (playtest.py shows it),
    // and so the fallback menu can tell the caller (handleAfterLive).
    await audit(env, "voice.live.accept.failed", caller.phone_number, context.callSid, {
      live_session_id: liveSessionId, status: accepted.status, code: accepted.code,
    });
    return new Response(null, { status: 204 });
  }

  let attached: Response;
  try {
    if (!await callUser(env, context.callSid, caller.phone_number)) {
      await queueLiveHangup(env, liveSessionId);
      return new Response(null, { status: 204 });
    }
    attached = await object.fetch("https://voice-session/attach", { method: "POST", headers });
  } catch (error) {
    await queueLiveHangup(env, liveSessionId);
    throw error;
  }
  if (!attached.ok) {
    await queueLiveHangup(env, liveSessionId);
    await audit(env, "voice.live.attach.failed", caller.phone_number, context.callSid, {
      status: attached.status,
      detail: (await attached.text()).slice(0, 200),
    });
    return new Response("sideband attach failed", { status: 500 });
  }
  await clearLiveHangup(env, liveSessionId);
  await audit(env, "voice.live.accepted", caller.phone_number, context.callSid, { live_session_id: liveSessionId });
  return new Response(null, { status: 204 });
}

// ok, or the provider's refusal: its HTTP status and error code (insufficient_quota when the
// account is out of credit).
interface LiveDecision { ok: boolean; status: number; code: string | null }

async function queueLiveHangup(env: Env, id: string): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO pending_live_hangups(session_id) VALUES (?)").bind(id).run();
  await attemptLiveHangup(env, id);
}

async function clearLiveHangup(env: Env, id: string): Promise<void> {
  await env.DB.prepare("DELETE FROM pending_live_hangups WHERE session_id=?").bind(id).run();
}

async function attemptLiveHangup(env: Env, id: string): Promise<void> {
  // A redelivery can recover between cron listing the row and claiming it.
  const claim = await env.DB.prepare(`UPDATE pending_live_hangups SET retry_at=unixepoch()+60
    WHERE session_id=? AND retry_at<=unixepoch() RETURNING session_id`).bind(id).all();
  if (!claim.results.length) return;
  const result = await decideLiveCall(env, id, "hangup").catch(() => null);
  if (result && (result.ok || result.status === 404 || result.status === 410))
    await clearLiveHangup(env, id);
}

async function retryLiveHangups(env: Env): Promise<void> {
  const rows = await env.DB.prepare(`SELECT session_id FROM pending_live_hangups
    WHERE retry_at<=unixepoch() ORDER BY retry_at LIMIT 20`).all<{session_id:string}>();
  await Promise.all(rows.results.map(row => attemptLiveHangup(env, row.session_id)));
}

async function decideLiveCall(
  env: Env,
  sessionId: string,
  action: "accept" | "reject" | "hangup",
  payload?: unknown,
): Promise<LiveDecision> {
  const base = (env.OPENAI_LIVE_API_BASE ?? "https://api.openai.com/v1/live").replace(/\/$/, "");
  const response = await fetch(`${base}/sessions/${encodeURIComponent(sessionId)}/${action}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      ...(payload ? { "content-type": "application/json" } : {}),
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  if (response.ok) return { ok: true, status: response.status, code: null };
  const detail = await response.text();
  if (response.status === 409 && detail.includes("decision_already_made")) return { ok: action === "accept", status: 409, code: "decision_already_made" };
  console.error(`GPT-Live ${action} failed`, response.status, detail.slice(0, 300));
  let code: string | null = null;
  try {
    const error = (JSON.parse(detail) as { error?: { type?: string; code?: string } }).error;
    code = error?.code ?? error?.type ?? null;
  } catch {
    // not JSON
  }
  return { ok: false, status: response.status, code };
}

async function recordCallStarted(env: Env, phone: string, callSid: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  // The Voice Call's trace context is minted only when its row is created, here where the call
  // begins. A repeated start keeps it, and a row created without one never gains one later.
  const context = newRootContext();
  await env.DB.prepare(
    `INSERT INTO voice_calls
       (call_sid, phone_number, status, started_at, last_activity_at, trace_id, span_id, user_id)
     VALUES (?1, ?2, 'in-progress', ?3, ?3, ?4, ?5, (SELECT id FROM active_users WHERE home_phone=?2))
     ON CONFLICT(call_sid) DO NOTHING`,
  ).bind(callSid, phone, now, context.traceId, context.spanId).run();
}

/** The Voice Call's recorded trace context as a `traceparent`, or none for older calls. */
async function callTraceparent(env: Env, callSid: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT trace_id, span_id FROM voice_calls WHERE call_sid = ?")
    .bind(callSid).first<{ trace_id: string | null; span_id: string | null }>();
  const context = { traceId: row?.trace_id ?? undefined, spanId: row?.span_id ?? undefined };
  return isTraceContext(context) ? formatTraceparent(context) : null;
}

// Diagnostics are a separate projection. They never dispatch harness events or
// change call/session state, and provider network requests run off the voice path.
function deferTwilioObservation(env: Env, ctx: ExecutionContext, form: FormData, rootCallSid: string, receivedMs: number): void {
  ctx.waitUntil((async () => {
    const known = await env.DB.prepare("SELECT 1 FROM voice_calls WHERE call_sid = ?").bind(rootCallSid).first();
    if (!known) return;
    await observeTwilio(env, form, rootCallSid, receivedMs);
    await processTwilioJobs(env);
  })().catch(() => console.error("provider timing observation failed")));
}

async function handleProviderStatus(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const receivedMs = Date.now();
  if (!(await twilioSignatureValid(req, env)).valid) return new Response("forbidden", { status: 403 });
  const form = await req.formData();
  const rootCallSid = String(form.get("ParentCallSid") ?? form.get("CallSid") ?? "");
  deferTwilioObservation(env, ctx, form, rootCallSid, receivedMs);
  return new Response(null, { status: 204 });
}

async function handleCallStatus(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const receivedMs = Date.now();
  const sig = await twilioSignatureValid(req, env);
  if (!sig.valid) return new Response("forbidden", { status: 403 });
  const form = await req.clone().formData();
  const from = normalizePhone(form.get("From"));
  const callSid = String(form.get("CallSid") ?? "");
  const status = String(form.get("CallStatus") ?? "unknown").toLowerCase();
  const duration = Number(form.get("CallDuration") ?? "0");
  if (!from || !callSid) return new Response("bad request", { status: 400 });
  const now = Math.floor(Date.now() / 1000);
  const terminal = ["completed", "busy", "failed", "no-answer", "canceled"].includes(status);
  if (!terminal) {
    deferTwilioObservation(env, ctx, form, callSid, receivedMs);
    return new Response(null, { status: 204 });
  }
  await env.DB.prepare(
    `INSERT INTO voice_calls
       (call_sid, phone_number, status, started_at, last_activity_at, ended_at, duration_seconds)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(call_sid) DO UPDATE SET
       status = excluded.status,
       last_activity_at = excluded.last_activity_at,
       ended_at = excluded.ended_at,
        duration_seconds = excluded.duration_seconds
      WHERE voice_calls.ended_at IS NULL`,
  ).bind(callSid, from, status, now, now, terminal ? now : null, duration || null).run();
  await audit(env, `call.${status}`, from, callSid, duration ? { duration } : {});
  deferTwilioObservation(env, ctx, form, callSid, receivedMs);
  if (terminal) {

    // The telephone call is over: make sure the VoiceSession has noticed, even if the
    // GPT-Live sideband ended without telling it.
    try {
      const user = await callUser(env, callSid, from, true);
      if (user) {
        const object = env.VOICE_SESSIONS.get(env.VOICE_SESSIONS.idFromName(user.identity_hash));
        await object.fetch("https://voice-session/telephone-ended", {
          method: "POST", headers: { "x-dogwalk-call-sid": callSid },
        });
      }
    } catch (error) {
      console.error("telephone-ended notification failed", error);
    }
  }
  return new Response(null, { status: 204 });
}



// --- /voice/menu: warm sandbox commands --------------------------------

const STATUS_COMMAND = [
  `awk 'NR==1 {printf "uptime_seconds=%d\\n", $1}' /proc/uptime`,
  `awk '/MemTotal/ {t=$2} /MemAvailable/ {a=$2} END {printf "memory_percent=%.0f\\n", 100*(t-a)/t}' /proc/meminfo`,
  `df -P / | awk 'NR==2 {gsub("%", "", $5); print "disk_percent=" $5}'`,
].join("; ");

const formatDuration = (seconds: number): string => {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days} day${days === 1 ? "" : "s"}, ${hours} hour${hours === 1 ? "" : "s"}`;
  if (hours > 0) return `${hours} hour${hours === 1 ? "" : "s"}, ${minutes} minute${minutes === 1 ? "" : "s"}`;
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
};

function statusSummary(output: string): string {
  const values = new Map<string, number>();
  for (const line of output.split("\n")) {
    const [key, raw] = line.trim().split("=", 2);
    const value = Number(raw);
    if (key && Number.isFinite(value)) values.set(key, value);
  }
  const uptime = values.get("uptime_seconds");
  const memory = values.get("memory_percent");
  const disk = values.get("disk_percent");
  if (uptime === undefined || memory === undefined || disk === undefined) {
    throw new Error("unrecognized status output");
  }
  return `Your workspace has been up ${formatDuration(uptime)}. Memory is ${memory} percent used. Disk is ${disk} percent used.`;
}

async function handleMenu(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const sig = await twilioSignatureValid(req, env);
  if (!sig.valid) return new Response("forbidden", { status: 403 });
  const form = await req.clone().formData();
  const from = normalizePhone(form.get("From"));
  const callSid = String(form.get("CallSid") ?? "");
  const user = from && callSid ? await callUser(env, callSid, from) : null;
  if (!from || !user) {
    return twiml(Say("Dogwalk could not verify this registration. Goodbye.") + Hangup());
  }
  if (secondsLeft(user) <= 0) return endAtLimit();
  const attempts = attemptsFromRequest(req);
  const command = normalizeSpeech(String(form.get("SpeechResult") ?? "")).join(" ");
  await audit(env, "menu.speech", from, callSid, { attempts, command });

  if (["hang up", "hangup", "goodbye", "bye"].includes(command)) {
    return twiml(Say("Goodbye.") + Hangup());
  }
  if (command === "status") {
    try {
      const id = await wakeSandbox(env, ctx, user, from, callSid);
      const sandbox = await getSandbox(env, id);
      if (sandbox.status !== "running") return twiml(Say("Your workspace is starting.") + Redirect("/voice"));
      const result = await execute(toolboxOf(env, sandbox), STATUS_COMMAND, 10);
      if (result.exitCode !== 0) throw new Error(`status command exited ${result.exitCode}`);
      const summary = statusSummary(result.result);
      await audit(env, "menu.status", from, callSid, {});
      return twiml(Say(summary) + GatherSpeech("Say status or hang up.", "/voice/menu", 1, MENU_HINTS));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await audit(env, "menu.status.error", from, callSid, { message: message.slice(0, 200) });
      return twiml(Say("I could not read workspace status. Say status to retry, or hang up.") +
        GatherSpeech("Say status or hang up.", "/voice/menu", 1, MENU_HINTS));
    }
  }

  if (attempts >= MAX_ATTEMPTS) {
    return twiml(Say("Too many attempts. Goodbye.") + Hangup());
  }
  return twiml(GatherSpeech("Say status or hang up.", "/voice/menu", attempts + 1, MENU_HINTS));
}


async function audit(
  env: Env,
  event: string,
  phone: string | null,
  callSid: string | null,
  detail: Record<string, unknown>,
): Promise<void> {
  try {
    const tsMs = Date.now();
    const now = Math.floor(tsMs / 1000);
    detail = { ...detail, ts_ms: tsMs, ...producerFields(env) };
    const statements = [env.DB.prepare(
      "INSERT INTO audit_log (ts, event, phone_number, call_sid, detail) VALUES (?, ?, ?, ?, ?)",
    ).bind(now, event, phone, callSid, JSON.stringify(detail))];
    if (callSid) {
      const activity = activityMetadata(event);
      statements.push(
        env.DB.prepare(
          `INSERT INTO call_activity (call_sid, ts, source, direction, event, detail)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).bind(callSid, now, activity.source, activity.direction, event, JSON.stringify(detail)),
        env.DB.prepare(
          "UPDATE voice_calls SET last_activity_at = ? WHERE call_sid = ?",
        ).bind(now, callSid),
      );
    }
    await env.DB.batch(statements);
  } catch (e) {
    // Audit is best-effort; never fail a request because of it.
    console.error("audit failed", e);
  }
}

function activityMetadata(event: string): {
  source: "voice" | "access" | "hosting" | "menu" | "agent";
  direction: "inbound" | "outbound" | "internal";
} {
  const source = event.startsWith("sandbox.") ? "hosting"
    : event.startsWith("menu.") ? "menu"
    : event.startsWith("caller.") ? "access"
    : event.startsWith("agent.") ? "agent"
    : "voice";
  const direction = event.endsWith(".speech") || event === "call.entered" || event.startsWith("call.")
    ? "inbound"
    : "internal";
  return { source, direction };
}

// --- response helper ----------------------------------------------------

const twiml = (body: string) =>
  new Response(tw(body), {
    headers: { "content-type": "text/xml; charset=utf-8" },
  });
