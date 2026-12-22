// Spend accounting (issue #57): an estimate of what each architectural component costs, kept
// in D1 so playtest.py and the Diagnostics Surface can total it without the OpenAI Platform,
// and so the Opening can warn about usage. The estimate never gates service.
// Provider limits apply independently; direct use outside the Worker can escape the ledger.

import type { Env } from "./types";
import { HELIUM } from "./gemini_auditor.ts";
import { orchestratorEndpoint } from "./orchestrator_adapter.ts";
import catalog from "./orchestrator_models.json" with {type:"json"};

export type SpendComponent = "voice_frontend" | "orchestrator" | "sandbox_agents" | "baseline";

// Standard USD per million tokens, checked against each model card 2026-12-19.
const TOKEN_PRICES = catalog.openai.models;
// GPT-Live bills SIP calls per second of session, without rounding to a minute.
const LIVE_USD_PER_SECOND = 0.05 / 60;

// The Opening mentions the budget once the month's estimate passes this share of it.
export const BUDGET_NOTICE_RATIO = 0.75;

const count = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0);

// The Responses API usage, numbers only: the token counts and their details, never content.
export function responseUsage(usage: unknown): Record<string, unknown> | null {
  if (!usage || typeof usage !== "object") return null;
  const raw = usage as Record<string, any>;
  const input = raw.input_tokens_details ?? {};
  const writes = input.cache_write_tokens_details ?? {};
  const kept = {
    input_tokens: count(raw.input_tokens),
    output_tokens: count(raw.output_tokens),
    input_tokens_details: {
      cached_tokens: count(input.cached_tokens),
      cache_write_tokens: count(input.cache_write_tokens),
      ...(input.cache_write_tokens_details ? { cache_write_tokens_details: {
        ttl_30m_tokens: count(writes.ttl_30m_tokens), ttl_12h_tokens: count(writes.ttl_12h_tokens) } } : {}),
    },
    output_tokens_details: { reasoning_tokens: count(raw.output_tokens_details?.reasoning_tokens) },
  };
  return kept.input_tokens || kept.output_tokens ? kept : null;
}

// What one inference request cost, or null for a model with no known price.
export function tokenCost(model: string | undefined, usage: Record<string, any> | null): number | null {
  if (!usage || !model) return null;
  if (model === HELIUM) {
    // Gemini Developer API standard rates, 2026-12-21. No explicit cache writes.
    const input = count(usage.input_tokens);
    const cached = Math.min(input, count(usage.input_tokens_details?.cached_tokens));
    return ((input - cached) * 1.5 + cached * .075 + count(usage.output_tokens) * 7.5) / 1_000_000;
  }
  // Long-context pricing applies to the entire request, including cache reads and writes.
  if (!Object.hasOwn(TOKEN_PRICES, model)) return null;
  const price = TOKEN_PRICES[model as keyof typeof TOKEN_PRICES];
  const long = count(usage.input_tokens) > catalog.openai.longContextAbove;
  const details = usage.input_tokens_details ?? {};
  const cached = count(details.cached_tokens), writes = count(details.cache_write_tokens);
  const ttl = details.cache_write_tokens_details;
  // Without the lifetime split every write is priced as 30-minute, the default lifetime.
  const writeWeight = ttl ? 1.25 * count(ttl.ttl_30m_tokens) + 2.5 * count(ttl.ttl_12h_tokens) : 1.25 * writes;
  const ordinary = Math.max(0, count(usage.input_tokens) - cached - writes);
  return ((ordinary * price.input + cached * price.cached + writeWeight * price.input) * (long ? 2 : 1)
    + count(usage.output_tokens) * price.output * (long ? 1.5 : 1)) / 1_000_000;
}

export function liveCost(seconds: number): number {
  return Math.max(0, seconds) * LIVE_USD_PER_SECOND;
}

export async function recordSpend(env: Env, entry: {
  component: SpendComponent; usd: number; sandboxId: string | null; callSid: string | null;
  detail?: Record<string, unknown>;
}): Promise<void> {
  if (!(entry.usd > 0)) return;
  try {
    await env.DB.prepare(
      "INSERT INTO spend (ts, component, usd, sandbox_id, call_sid, detail) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(Math.floor(Date.now() / 1000), entry.component, entry.usd, entry.sandboxId, entry.callSid,
      entry.detail ? JSON.stringify(entry.detail) : null).run();
  } catch (error) {
    // Accounting is best effort: a lost row must never stall a call.
    console.error("spend record failed", error instanceof Error ? error.message : String(error));
  }
}

export function monthlyBudget(env: Env): number | null {
  const budget = Number(env.DOGWALK_MONTHLY_BUDGET_USD);
  return Number.isFinite(budget) && budget > 0 ? budget : null;
}

// The provider's limit resets at the start of each UTC calendar month.
export function monthStart(now = new Date()): number {
  return Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000);
}

export interface SpendSummary {
  budget_usd: number | null;
  month_usd: number;
  days: { day: string; total_usd: number; by_component: Record<string, number> }[];
}

// This month's estimate and the last few UTC days, each split by component.
export async function spendSummary(env: Env, days = 7): Promise<SpendSummary> {
  const since = Math.min(monthStart(), Math.floor(Date.now() / 1000 / 86400 - (days - 1)) * 86400);
  const rows = await env.DB.prepare(
    `SELECT date(ts, 'unixepoch') AS day, component, SUM(usd) AS usd, MIN(ts) AS first_ts
     FROM spend WHERE ts >= ? GROUP BY day, component ORDER BY day DESC`,
  ).bind(since).all<{ day: string; component: string; usd: number; first_ts: number }>();
  const start = monthStart();
  const recent = new Set(Array.from({ length: days }, (_, i) =>
    new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10)));
  const byDay = new Map<string, Record<string, number>>();
  let month = 0;
  for (const row of rows.results) {
    if (row.first_ts >= start) month += row.usd;
    if (!recent.has(row.day)) continue;
    byDay.set(row.day, { ...byDay.get(row.day), [row.component]: round(row.usd) });
  }
  return {
    budget_usd: monthlyBudget(env),
    month_usd: round(month),
    days: [...byDay].map(([day, by]) => ({ day, total_usd: round(Object.values(by).reduce((a, b) => a + b, 0)), by_component: by })),
  };
}

// One call's spend by component, for playtest.py.
export async function callSpend(env: Env, callSid: string): Promise<Record<string, number>> {
  const rows = await env.DB.prepare("SELECT component, SUM(usd) AS usd FROM spend WHERE call_sid = ? GROUP BY component")
    .bind(callSid).all<{ component: string; usd: number }>();
  return Object.fromEntries(rows.results.map((row) => [row.component, round(row.usd)]));
}

const round = (usd: number): number => Math.round(usd * 10_000) / 10_000;

// US Programmable Voice pay-as-you-go, checked 2026-12-19. Assume a local inbound
// number (voice_calls.phone_number is the caller). index.ts uses <Dial><Sip> to
// OpenAI, with secure media included. No number rental, taxes or other services.
// https://www.twilio.com/en-us/voice/pricing/us
// https://help.twilio.com/articles/223132307 (round each connected leg up separately)
const PSTN_USD_PER_MINUTE = 0.0085;
const SIP_USD_PER_MINUTE = 0.004;
const billedMinutes = (seconds: number) => Math.max(1, Math.ceil(seconds / 60));

export const CALL_LIMIT_SECONDS = 60 * 60;
export const GATHER_TIMEOUT_SECONDS = 8;
// Twilio starts the input timeout after speech. Allow 30s for the longest
// refusal explanation and recovery choices (roughly 50 words).
export const canOfferRecovery = (secondsLeft: number) => secondsLeft > 30 + GATHER_TIMEOUT_SECONDS;
export const CALL_NOTICE_MINUTES = [15, 30, 45, CALL_LIMIT_SECONDS / 60 - 5];

export function callNotice(elapsed: number, total: number | null, agents: number | null): string {
  const cost = total === null ? "The call cost estimate is unavailable."
    : `The estimated cost for the call alone so far is $${total.toFixed(2)}.`;
  const extra = agents !== null && agents > 0
    ? ` Agent inference reported during this call: ${agents < 0.01 ? "less than a cent" : `about $${agents.toFixed(2)}`}.` : "";
  const left = Math.ceil((CALL_LIMIT_SECONDS - elapsed) / 60);
  const ending = left <= 5 ? ` ${left <= 1 ? "Less than a minute" : `About ${left} minutes`} left before the one-hour limit. You can call back to continue.` : "";
  return `We're ${Math.floor(elapsed / 60)} minutes into this call. ${cost}${extra}${ending}`;
}

// Read-only snapshot for the active caller. The webhook and Live attach/detach
// times approximate answer and hangup, so minute boundaries can differ from
// Twilio's invoice. Recovery keeps the PSTN leg but dials a fresh SIP leg.
export async function currentCallCost(env: Env, callSid: string) {
  const rows = await env.DB.prepare(`
    WITH sessions AS (
      SELECT json_extract(detail, '$.live_session_id') AS session_id,
             MIN(CASE WHEN event = 'voice.live.attached' THEN ts END) AS attached,
             MAX(CASE WHEN event = 'voice.live.detached' THEN ts END) AS detached,
             0 AS usd
      FROM call_activity WHERE call_sid = ?1 AND event IN ('voice.live.attached', 'voice.live.detached')
      GROUP BY session_id
      UNION ALL
      SELECT json_extract(detail, '$.live_session_id'), NULL, NULL, usd
      FROM spend WHERE call_sid = ?1 AND component = 'voice_frontend'
    ), reasoning AS (
      SELECT usd, json_extract(detail, '$.purpose') AS purpose, json_extract(detail, '$.model') AS model
      FROM spend WHERE call_sid = ?1 AND component = 'orchestrator'
    )
    SELECT started_at, MIN(attached) AS attached, MAX(detached) AS detached,
           COALESCE(SUM(usd), 0) AS recorded_live,
           (SELECT COALESCE(SUM(usd), 0) FROM reasoning WHERE purpose IS NOT 'auditor') AS orchestrator,
           (SELECT COALESCE(SUM(usd), 0) FROM reasoning WHERE purpose = 'auditor') AS auditor,
           (SELECT json_group_array(DISTINCT model) FROM reasoning WHERE purpose = 'auditor' AND model IS NOT NULL) AS auditor_models,
           (SELECT COALESCE(SUM(usd), 0) FROM spend WHERE call_sid = ?1
             AND component = 'sandbox_agents') AS agents
    FROM voice_calls LEFT JOIN sessions ON 1
    WHERE call_sid = ?1 AND ended_at IS NULL
    GROUP BY started_at, session_id ORDER BY attached DESC
  `).bind(callSid).all<{
    started_at: number; attached: number | null; detached: number | null; recorded_live: number; orchestrator: number; agents: number;
    auditor: number; auditor_models: string;
  }>();
  const call = rows.results[0];
  if (!call) throw new Error("Active call cost unavailable");
  const now = Math.floor(Date.now() / 1000);
  const elapsed = Math.max(0, now - call.started_at);
  let twilio = billedMinutes(elapsed) * PSTN_USD_PER_MINUTE;
  // If the best-effort attach event was lost, the active call itself is our
  // only clock for a single session. This can include a little setup time.
  const fallback = rows.results.length === 1 && call.attached === null && call.detached === null;
  let live = 0;
  let end = now;
  for (const session of rows.results) {
    // billLiveSeconds records deltas for this same interval. Use them as a
    // floor, never add them to wall time. Bound a lost detach by the next attach.
    const start = fallback ? call.started_at : session.attached;
    const seconds = start === null ? Math.round(session.recorded_live / LIVE_USD_PER_SECOND)
      : Math.min(end, session.detached ?? now) - start;
    const usd = Math.max(session.recorded_live, liveCost(seconds));
    live += usd;
    if (start !== null) end = start;
    if (start !== null || usd > 0) twilio += billedMinutes(seconds) * SIP_USD_PER_MINUTE;
  }
  const {model, priceModel} = orchestratorEndpoint(env);
  const priced = priceModel && Object.hasOwn(TOKEN_PRICES,priceModel);
  // Auditor usage is metered by model name. Unpriced usage leaves no ledger row.
  const auditorPriced = !env.AUDITOR_MODEL || env.AUDITOR_MODEL === HELIUM || Object.hasOwn(TOKEN_PRICES, env.AUDITOR_MODEL);
  const conversation = call.orchestrator + call.auditor + live + twilio;
  return {
    elapsed_seconds: elapsed, orchestrator_model: model, orchestrator_usd: priced ? round(call.orchestrator) : null,
    auditor_usd: auditorPriced ? round(call.auditor) : null, auditor_models: JSON.parse(call.auditor_models) as string[],
    voice_frontend_usd: round(live), twilio_usd: round(twilio),
    total_usd: priced && auditorPriced ? round(conversation) : null,
    agent_inference_usd: round(call.agents),
    combined_usd: priced && auditorPriced ? round(conversation + call.agents) : null,
  };
}

// Spoken at the Opening once the month's estimate nears the budget, or null.
export function budgetClause(summary: Pick<SpendSummary, "budget_usd" | "month_usd">): string | null {
  const { budget_usd: budget, month_usd: spent } = summary;
  if (!budget || spent < budget * BUDGET_NOTICE_RATIO) return null;
  if (spent >= budget) return `Dogwalk has used its ${budget} dollar budget for this month, so calls may stop working until it resets or is raised.`;
  return `Dogwalk has used about ${Math.round(spent)} of its ${budget} dollar budget this month.`;
}
