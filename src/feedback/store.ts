import { createHash } from "node:crypto";
import pg from "pg";
import { config } from "../config.js";

/** Connection as finreports_fb: INSERT + mark notified only. */
export const feedbackPool = new pg.Pool({
  connectionString: config.feedbackDatabaseUrl,
  max: 2,
  idleTimeoutMillis: 30_000,
  application_name: "finreports-feedback",
});
feedbackPool.on("error", (err) => console.error("[feedback-db] idle client error", err));

export interface FeedbackStep {
  tool: string;
  arguments?: unknown;
  result_excerpt?: string;
}

export interface FeedbackInput {
  category: string;
  severity: string;
  title: string;
  goal: string;
  expected: string;
  actual: string;
  steps: FeedbackStep[];
  affected: {
    tools?: string[];
    edrpou?: string[];
    filing_ids?: number[];
    form_codes?: string[];
    years?: string[];
  };
  proposed_change: string;
  example: string;
  user_quote?: string;
  language?: string;
  contact?: string;
  client_app?: string;
}

export interface RequestMeta {
  ip?: string;
  userAgent?: string;
}

export function hashIp(ip: string | undefined): string | null {
  if (!ip) return null;
  return createHash("sha256").update(`${config.feedbackIpSalt}:${ip}`).digest("hex").slice(0, 32);
}

export async function insertFeedback(input: FeedbackInput, meta: RequestMeta): Promise<number> {
  const res = await feedbackPool.query<{ id: string | number }>(
    `INSERT INTO feedback (category, severity, title, goal, expected, actual, steps, affected, proposed_change,
                           example, user_quote, language, contact, client_app, user_agent, ip_hash, server_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
     RETURNING id`,
    [
      input.category,
      input.severity,
      input.title,
      input.goal,
      input.expected,
      input.actual,
      JSON.stringify(input.steps),
      JSON.stringify(input.affected),
      input.proposed_change,
      input.example,
      input.user_quote ?? null,
      input.language ?? null,
      input.contact ?? null,
      input.client_app ?? null,
      meta.userAgent?.slice(0, 300) ?? null,
      hashIp(meta.ip),
      config.version,
    ],
  );
  return Number(res.rows[0]!.id);
}

export async function markNotified(id: number, error: string | null): Promise<void> {
  await feedbackPool.query(
    error === null
      ? "UPDATE feedback SET notified_at = now(), notify_error = NULL WHERE id = $1"
      : "UPDATE feedback SET notify_error = $2 WHERE id = $1",
    error === null ? [id] : [id, error.slice(0, 500)],
  );
}

/** In-process limiter: feedback submissions per IP per hour (the HTTP limiter is per minute). */
const recent = new Map<string, number[]>();

export function allowFeedback(ip: string | undefined, now = Date.now()): boolean {
  const key = hashIp(ip) ?? "unknown";
  const hourAgo = now - 3_600_000;
  const hits = (recent.get(key) ?? []).filter((t) => t > hourAgo);
  if (hits.length >= config.feedbackPerHourPerIp) {
    recent.set(key, hits);
    return false;
  }
  hits.push(now);
  recent.set(key, hits);
  if (recent.size > 10_000) {
    for (const [k, v] of recent) if (!v.some((t) => t > hourAgo)) recent.delete(k);
  }
  return true;
}
