import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { config } from "../config.js";
import { ping } from "../db.js";
import { feedbackPool } from "../feedback/store.js";
import { createMcpServer } from "../mcp/server.js";
import { companyYearPdf, NotFound } from "../pdf/service.js";
import { apiRoutes } from "./api.js";
import { authHook, rateKey, rateMax } from "../auth.js";

const landingHtml = readFileSync(resolve(import.meta.dirname, "..", "..", "public", "index.html"), "utf8");
const startedAt = Date.now();

async function feedbackDbUp(): Promise<boolean> {
  try {
    await feedbackPool.query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? "info" },
    // Caddy on the same host sets X-Forwarded-For; trust only loopback.
    trustProxy: ["127.0.0.1", "::1"],
    bodyLimit: 1_000_000,
    // Slow or stuck clients must not hold sockets forever.
    connectionTimeout: 60_000,
    requestTimeout: 60_000,
    keepAliveTimeout: 65_000,
    return503OnClosing: true,
    ajv: { customOptions: { coerceTypes: true, removeAdditional: true, useDefaults: true } },
  });

  // Never leak stack traces or SQL to clients; log them instead.
  app.setErrorHandler((error, req, reply) => {
    const err = error as { statusCode?: number; code?: string; message: string };
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, "request failed");
    reply.code(status).send({
      statusCode: status,
      error: status >= 500 ? "Internal Server Error" : (err.code ?? "Bad Request"),
      message: status >= 500 ? "Internal server error" : err.message,
    });
  });
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ statusCode: 404, error: "Not Found", message: `${req.method} ${req.url} not found` }));

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
      },
    },
    // PDFs and API responses may be used from other sites.
    crossOriginResourcePolicy: { policy: "cross-origin" },
    hsts: { maxAge: 31_536_000, includeSubDomains: false },
  });

  await app.register(cors, {
    origin: "*",
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["content-type", "accept", "authorization", "mcp-protocol-version", "mcp-session-id", "last-event-id"],
    exposedHeaders: ["content-disposition", "mcp-session-id", "x-ratelimit-limit", "x-ratelimit-remaining", "retry-after"],
    maxAge: 86_400,
  });

  // Every route is rate-limited unless it opts out (health checks): per API key, using the key's
  // own rate_per_min. Requests without a valid key are answered 401 by authHook first (cheap);
  // floods of those are cut earlier, by Caddy and the pf firewall.
  await app.register(rateLimit, { global: true, max: (req) => rateMax(req), keyGenerator: rateKey, timeWindow: "1 minute" });
  app.addHook("onRequest", authHook);

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "finreports API",
        version: config.version,
        description:
          "Фінансова звітність підприємств України (відкриті дані ДПС, data.gov.ua). Суми в тис. грн, як подано до ДПС. " +
          "Звітність підписана за офіційними бланками НП(С)БО 1 / 25. MCP-сервер з тими ж даними: `/mcp`.\n\n" +
          "**Доступ за API-ключем**: заголовок `Authorization: Bearer <ключ>`, `X-API-Key` або параметр `?key=`. " +
          "Посилання на PDF у відповідях підписані й діють 7 днів без ключа. Кнопка **Authorize** — щоб пробувати запити тут.",
        license: { name: "MIT" },
      },
      servers: [{ url: config.publicBaseUrl }],
      components: {
        securitySchemes: {
          bearer: { type: "http", scheme: "bearer", description: "Authorization: Bearer <API key>" },
          apiKeyHeader: { type: "apiKey", in: "header", name: "X-API-Key" },
          apiKeyQuery: { type: "apiKey", in: "query", name: "key" },
        },
      },
      security: [{ bearer: [] }, { apiKeyHeader: [] }, { apiKeyQuery: [] }],
      tags: [
        { name: "Компанії", description: "Пошук і картка компанії" },
        { name: "Звітність", description: "Звітність у JSON" },
        { name: "Файли", description: "Звітність у PDF" },
        { name: "Довідники", description: "Форми, рядки, графи" },
      ],
    },
  });
  await app.register(swaggerUi, {
    routePrefix: "/api/docs",
    uiConfig: { docExpansion: "list", deepLinking: true, defaultModelsExpandDepth: 0 },
    staticCSP: {
      "default-src": ["'self'"],
      "script-src": ["'self'"],
      "style-src": ["'self'", "'unsafe-inline'"],
      "img-src": ["'self'", "data:"],
      "connect-src": ["'self'"],
      "frame-ancestors": ["'none'"],
      "object-src": ["'none'"],
    },
  });
  app.get("/api/openapi.json", { schema: { hide: true } }, async () => app.swagger());

  await app.register(apiRoutes, { prefix: "/api" });

  app.get("/", { schema: { hide: true } }, async (_req, reply) => {
    reply.type("text/html; charset=utf-8").send(landingHtml.replaceAll("{{BASE_URL}}", config.publicBaseUrl));
  });

  // Liveness: the process answers. Readiness (/health): the databases answer too.
  app.get("/health/live", { schema: { hide: true }, config: { rateLimit: false } }, async () => ({ status: "ok" }));
  app.get("/health", { schema: { hide: true }, config: { rateLimit: false } }, async (_req, reply) => {
    const [db, feedbackDb] = await Promise.all([ping(), feedbackDbUp()]);
    const mem = process.memoryUsage();
    reply.code(db ? 200 : 503).send({
      status: db ? (feedbackDb ? "ok" : "degraded") : "down",
      db,
      feedback_db: feedbackDb,
      version: config.version,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      rss_mb: Math.round(mem.rss / 1e6),
    });
  });

  // Short PDF links: /reports/31316718/2025.pdf?forms=main|notes|all (kept for existing links)
  app.get<{ Params: { edrpou: string; file: string }; Querystring: { forms?: string; download?: string } }>(
    "/reports/:edrpou/:file",
    { schema: { hide: true }, config: { rateLimit: { max: Math.max(10, Math.floor(config.rateLimitPerMin / 4)), timeWindow: "1 minute" } } },
    async (req, reply) => {
      const year = /^(\d{4}|latest|all)\.pdf$/.exec(req.params.file)?.[1];
      const forms = req.query.forms ?? "main";
      if (!/^\d{6,10}$/.test(req.params.edrpou) || !year || (forms !== "main" && forms !== "notes" && forms !== "all")) {
        return reply.code(400).send({ statusCode: 400, error: "Bad Request", message: "Use /reports/<ЄДРПОУ>/<year|latest|all>.pdf?forms=main|notes|all" });
      }
      try {
        const pdf = await companyYearPdf(req.params.edrpou, year, forms);
        return reply
          .type("application/pdf")
          .header("content-disposition", `${req.query.download ? "attachment" : "inline"}; filename="${pdf.filename}"`)
          .header("cache-control", "public, max-age=3600")
          .send(pdf.buffer);
      } catch (err) {
        if (err instanceof NotFound) return reply.code(404).send({ statusCode: 404, error: "Not Found", message: err.message });
        throw err;
      }
    },
  );

  const mcpRoute = { schema: { hide: true }, config: { rateLimit: { max: config.rateLimitPerMin, timeWindow: "1 minute" } } };

  app.post("/mcp", mcpRoute, async (req, reply) => {
    const server = createMcpServer({ ip: req.ip, userAgent: req.headers["user-agent"] });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch (err) {
      req.log.error({ err }, "mcp request failed");
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { "content-type": "application/json" });
        reply.raw.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null }));
      }
    }
  });

  // Stateless server: no server-initiated streams or sessions to resume or delete.
  const notAllowed = { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null };
  app.get("/mcp", mcpRoute, async (_req, reply) => reply.code(405).header("allow", "POST").send(notAllowed));
  app.delete("/mcp", mcpRoute, async (_req, reply) => reply.code(405).header("allow", "POST").send(notAllowed));

  return app;
}
