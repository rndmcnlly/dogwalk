export interface Env {
  WALKER?: Service<import("./walker_worker").default>;
  TAVILY_API_KEY?: string;
  DB: D1Database;
  VOICE_SESSIONS: DurableObjectNamespace;
  TWILIO_AUTH_TOKEN: string;
  TWILIO_API_BASE?: string;
  DAYTONA_API_KEY: string;
  DOGWALK_IDENTITY_SECRET: string;
  // One OpenAI key per component (issue #57), so the Platform's per-key usage separates them:
  // OPENAI_API_KEY is dogwalk-voice-frontend (GPT-Live), ORCHESTRATOR_API_KEY is
  // dogwalk-orchestrator (Orchestrator, Memory writer, next-call greeting).
  OPENAI_API_KEY: string;
  // Mirrors the OpenAI Dogwalk project's hard monthly limit, for the spend ledger (spend.ts).
  DOGWALK_MONTHLY_BUDGET_USD?: string;
  // The image Sandboxes boot from and the region holding it.
  DAYTONA_IMAGE: string;
  DAYTONA_REGION: string;
  DAYTONA_AGENT_SECRET?: string;
  DAYTONA_API_BASE?: string;
  // Sandbox reaping (index.ts, reapSandboxes): days without a Voice Call, and dry-run or delete.
  SANDBOX_REAP_AGE_DAYS?: string;
  SANDBOX_REAP_MODE?: string;
  GUEST_AGENT_SECRET?: string;
  OPENAI_PROJECT_ID: string;
  OPENAI_WEBHOOK_SECRET: string;
  OPENAI_LIVE_MODEL?: string;
  ORCHESTRATOR_MODEL?: string;
  AUDITOR_MODEL?: string;
  AUDITOR_GEMINI_API_KEY?: string;
  PLAYTEST_AUDIO?: R2Bucket;
  ROOT_CAPTURE_UNTIL?: string;
  ORCHESTRATOR_PRICE_MODEL?: string;
  ORCHESTRATOR_API_BASE?: string;
  ORCHESTRATOR_API_KEY: string;
  ORCHESTRATOR_REASONING_EFFORT?: string;
  RECORDING_MUTE?: string;
  OPENAI_LIVE_API_BASE?: string;
  OPENAI_LIVE_ATTACH_BASE?: string;
  PUBLIC_ORIGIN?: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  ADMIN_PASSWORD?: string;
  // Producer identity stamped on observations (OTel service.version, deployment.environment.name).
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  DEPLOYMENT_ENVIRONMENT?: string;
}
