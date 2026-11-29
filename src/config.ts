import { randomBytes } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

/** Minimal .env loader: KEY=VALUE lines, no expansion. Real env wins over the file. */
function loadDotEnv(path = resolve(process.cwd(), ".env")): void {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv();

function int(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer, got "${v}"`);
  return n;
}

/** Same server as `url`, different database (and optionally user). */
function sibling(url: string, database: string, user?: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  if (user !== undefined) {
    u.username = user;
    u.password = "";
  }
  return u.toString();
}

const databaseUrl = process.env.DATABASE_URL ?? "postgres://finreports_ro@localhost:5432/fin_report_govua";
const adminDatabaseUrl = process.env.ADMIN_DATABASE_URL ?? "postgres://localhost:5432/fin_report_govua";

export const config = {
  databaseUrl,
  adminDatabaseUrl,
  // Feedback lives in its own database on the same server unless configured otherwise.
  feedbackDatabaseUrl: process.env.FEEDBACK_DATABASE_URL ?? sibling(databaseUrl, "finreports_feedback", "finreports_fb"),
  feedbackAdminDatabaseUrl: process.env.FEEDBACK_ADMIN_DATABASE_URL ?? sibling(adminDatabaseUrl, "finreports_feedback"),
  feedbackIpSalt: process.env.FEEDBACK_IP_SALT ?? "",
  feedbackPerHourPerIp: int("FEEDBACK_PER_HOUR_PER_IP", 10),
  // Access control (src/auth.ts). AUTH_REQUIRED=false only for local experiments.
  authRequired: (process.env.AUTH_REQUIRED ?? "true") !== "false",
  staticApiKeys: (process.env.STATIC_API_KEYS ?? "").split(",").map((k) => k.trim()).filter((k) => k.length >= 16),
  linkSigningSecret: process.env.LINK_SIGNING_SECRET || randomSecret(),
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN ?? "",
  telegramChatId: process.env.TELEGRAM_CHAT_ID ?? "",
  host: process.env.HOST ?? "127.0.0.1",
  port: int("PORT", 3100),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL ?? "http://localhost:3100").replace(/\/$/, ""),
  rateLimitPerMin: int("RATE_LIMIT_PER_MIN", 120),
  dbPoolMax: int("DB_POOL_MAX", 5),
  queryTimeoutMs: int("QUERY_TIMEOUT_MS", 15000),
  version: process.env.npm_package_version ?? readVersion(),
};

function randomSecret(): string {
  if (process.env.NODE_ENV === "production") console.warn("[config] LINK_SIGNING_SECRET not set: signed links stop working after a restart");
  return randomBytes(32).toString("hex");
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8"));
    return String(pkg.version);
  } catch {
    return "0.0.0";
  }
}
