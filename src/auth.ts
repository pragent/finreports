/**
 * Access control: every data request (REST, MCP, PDF) needs an API key, or a signed file link.
 *
 * Key sources, first found wins: `Authorization: Bearer <key>`, `X-API-Key: <key>`, `?key=<key>`
 * (query form works in clients that only take a URL, e.g. MCP connectors).
 * Keys live in api_keys (feedback DB) as sha256 hashes; the set is cached and refreshed every
 * 60 s, or sooner (at most every 5 s) when an unknown key shows up, so a new key works at once.
 * STATIC_API_KEYS (comma-separated raw keys) is for development and tests only.
 *
 * Signed links (`?exp=<unix>&sig=<hmac>`) open one exact URL until it expires, so PDF links
 * handed to people or returned by MCP tools never contain an API key.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "./config.js";
import { feedbackPool } from "./feedback/store.js";

export interface ApiKey {
  id: number;
  name: string;
  prefix: string;
  ratePerMin: number;
}

declare module "fastify" {
  interface FastifyRequest {
    apiKey?: ApiKey;
  }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

let keys = new Map<string, ApiKey>();
let loadedAt = 0;
let loading: Promise<void> | null = null;

function staticKeys(): Map<string, ApiKey> {
  const m = new Map<string, ApiKey>();
  for (const [i, k] of config.staticApiKeys.entries()) m.set(sha256(k), { id: -1 - i, name: "static", prefix: k.slice(0, 6), ratePerMin: config.rateLimitPerMin });
  return m;
}

async function reload(): Promise<void> {
  const res = await feedbackPool.query<{ id: number; name: string; key_hash: string; key_prefix: string; rate_per_min: number }>(
    "SELECT id, name, key_hash, key_prefix, rate_per_min FROM api_keys WHERE revoked_at IS NULL",
  );
  const next = staticKeys();
  for (const r of res.rows) next.set(r.key_hash, { id: r.id, name: r.name, prefix: r.key_prefix, ratePerMin: r.rate_per_min });
  keys = next;
  loadedAt = Date.now();
}

async function refresh(force: boolean): Promise<void> {
  const age = Date.now() - loadedAt;
  if (!(age > 60_000 || (force && age > 5_000))) return;
  loading ??= reload()
    .catch((err) => {
      // DB down: keep serving with the keys we already know (and static ones).
      console.error("[auth] cannot load api keys", (err as Error).message);
      if (!loadedAt) keys = staticKeys();
      loadedAt = Date.now() - 50_000; // retry in ~10 s
    })
    .finally(() => (loading = null));
  await loading;
}

export function extractKey(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim() || null;
  const x = req.headers["x-api-key"];
  if (typeof x === "string" && x.trim()) return x.trim();
  const q = (req.query as Record<string, unknown> | undefined)?.key;
  return typeof q === "string" && q.trim() ? q.trim() : null;
}

export async function findKey(raw: string): Promise<ApiKey | null> {
  await refresh(false);
  const h = sha256(raw);
  if (!keys.has(h)) await refresh(true);
  return keys.get(h) ?? null;
}

// ---- signed links ---------------------------------------------------------------------------

function canonical(path: string, params: URLSearchParams): string {
  const p = new URLSearchParams([...params].filter(([k]) => k !== "sig" && k !== "key").sort(([a], [b]) => a.localeCompare(b)));
  return `${path}?${p.toString()}`;
}

function hmac(data: string): string {
  return createHmac("sha256", config.linkSigningSecret).update(data).digest("base64url");
}

/** Absolute URL for `pathAndQuery` (e.g. "/api/filings/1/pdf?download=true") valid for ttlSec. */
export function signedUrl(pathAndQuery: string, ttlSec = 7 * 24 * 3600): string {
  const u = new URL(pathAndQuery, "http://x");
  u.searchParams.delete("key");
  u.searchParams.set("exp", String(Math.floor(Date.now() / 1000) + ttlSec));
  u.searchParams.set("sig", hmac(canonical(u.pathname, u.searchParams)));
  return `${config.publicBaseUrl}${u.pathname}?${u.searchParams.toString()}`;
}

export function validSignature(url: string): boolean {
  const u = new URL(url, "http://x");
  const sig = u.searchParams.get("sig");
  const exp = Number(u.searchParams.get("exp"));
  if (!sig || !Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  const want = Buffer.from(hmac(canonical(u.pathname, u.searchParams)));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

// ---- hook -----------------------------------------------------------------------------------

const PUBLIC = [/^\/$/, /^\/favicon\.ico$/, /^\/api\/docs(\/|$)/, /^\/api\/openapi\.json$/];
const LOCAL_ONLY_PUBLIC = [/^\/health(\/live)?$/];
const SIGNABLE = [/^\/api\/companies\/\d+\/reports\/pdf$/, /^\/api\/filings\/\d+\/pdf$/, /^\/reports\/\d+\/[^/]+\.pdf$/];

const isLoopback = (ip: string) => ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";

function deny(reply: FastifyReply, message: string) {
  return reply
    .code(401)
    .header("www-authenticate", 'Bearer realm="finreports"')
    .send({ statusCode: 401, error: "Unauthorized", message });
}

export async function authHook(req: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  if (req.method === "OPTIONS" || !config.authRequired) return;
  const path = req.url.split("?")[0]!;
  if (PUBLIC.some((r) => r.test(path))) return;
  if (LOCAL_ONLY_PUBLIC.some((r) => r.test(path)) && isLoopback(req.ip)) return;
  if (SIGNABLE.some((r) => r.test(path)) && validSignature(req.url)) return;
  const raw = extractKey(req);
  if (!raw) return deny(reply, "API key required: Authorization: Bearer <key>, X-API-Key header or ?key=");
  const key = await findKey(raw);
  if (!key) {
    req.log.warn({ prefix: raw.slice(0, 6) }, "invalid api key");
    return deny(reply, "Invalid or revoked API key");
  }
  req.apiKey = key;
}

/** Rate-limit bucket: the API key when present, else the client IP. */
export function rateKey(req: FastifyRequest): string {
  const raw = extractKey(req);
  return raw ? `k:${sha256(raw).slice(0, 16)}` : `ip:${req.ip}`;
}

/** Requests per minute for this request's key (falls back to the global default). */
export async function rateMax(req: FastifyRequest): Promise<number> {
  const raw = extractKey(req);
  if (!raw) return config.rateLimitPerMin;
  return (await findKey(raw))?.ratePerMin ?? 30;
}

export { sha256 };
