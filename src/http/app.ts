import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { config } from "../config.js";
import { ping } from "../db.js";
import { createMcpServer } from "../mcp/server.js";
import { companyYearPdf, NotFound } from "../pdf/service.js";

const landingHtml = readFileSync(resolve(import.meta.dirname, "..", "..", "public", "index.html"), "utf8");

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? "info" },
    // Caddy on the same host sets X-Forwarded-For; trust only loopback.
    trustProxy: ["127.0.0.1", "::1"],
    bodyLimit: 1_000_000,
  });

  await app.register(rateLimit, {
    global: false,
    max: config.rateLimitPerMin,
    timeWindow: "1 minute",
  });

  app.get("/", async (_req, reply) => {
    reply.type("text/html; charset=utf-8").send(landingHtml.replaceAll("{{BASE_URL}}", config.publicBaseUrl));
  });

  app.get("/health", async (_req, reply) => {
    const db = await ping();
    reply.code(db ? 200 : 503).send({ status: db ? "ok" : "degraded", db, version: config.version });
  });

  // PDF of a company's statements: /reports/31316718/2025.pdf?forms=main|all
  app.get<{ Params: { edrpou: string; file: string }; Querystring: { forms?: string; download?: string } }>(
    "/reports/:edrpou/:file",
    { config: { rateLimit: { max: Math.max(10, Math.floor(config.rateLimitPerMin / 4)), timeWindow: "1 minute" } } },
    async (req, reply) => {
      const year = /^(\d{4})\.pdf$/.exec(req.params.file)?.[1];
      const forms = req.query.forms ?? "main";
      if (!/^\d{6,10}$/.test(req.params.edrpou) || !year || (forms !== "main" && forms !== "all")) {
        return reply.code(400).send({ error: "Use /reports/<ЄДРПОУ>/<year>.pdf?forms=main|all" });
      }
      try {
        const pdf = await companyYearPdf(req.params.edrpou, year, forms);
        const disposition = req.query.download ? "attachment" : "inline";
        return reply
          .type("application/pdf")
          .header("content-disposition", `${disposition}; filename="${pdf.filename}"`)
          .header("cache-control", "public, max-age=3600")
          .send(pdf.buffer);
      } catch (err) {
        if (err instanceof NotFound) return reply.code(404).send({ error: err.message });
        throw err;
      }
    },
  );

  const mcpRoute = { config: { rateLimit: { max: config.rateLimitPerMin, timeWindow: "1 minute" } } };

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
