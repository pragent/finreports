import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/http/app.js";
import { config } from "../src/config.js";
import { allowFeedback, feedbackPool } from "../src/feedback/store.js";
import { formatFeedbackMessage } from "../src/feedback/telegram.js";

const sample = {
  category: "feature_request",
  severity: "minor",
  title: "TEST <automated> please ignore",
  goal: "e2e test of submit_feedback",
  expected: "row is stored",
  actual: "n/a",
  steps: [{ tool: "search_companies", arguments: { query: "нова пошта" }, result_excerpt: "{...}" }],
  affected: { tools: ["search_companies"], edrpou: ["31316718"] },
  proposed_change: "none",
  example: "none",
  client_app: "vitest",
};

describe("telegram message", () => {
  it("escapes HTML and stays under the Telegram limit", () => {
    const msg = formatFeedbackMessage(7, { ...sample, proposed_change: "x".repeat(10_000) });
    expect(msg).toContain("Feedback #7");
    expect(msg).toContain("TEST &lt;automated&gt;");
    expect(msg.length).toBeLessThan(4096);
  });
});

describe("rate limit", () => {
  it("allows FEEDBACK_PER_HOUR_PER_IP per hour per address", () => {
    const ip = `test-${Math.random()}`;
    const t = 1_000_000_000_000;
    for (let i = 0; i < config.feedbackPerHourPerIp; i++) expect(allowFeedback(ip, t + i)).toBe(true);
    expect(allowFeedback(ip, t + 100)).toBe(false);
    expect(allowFeedback(ip, t + 3_600_001)).toBe(true);
  });
});

const admin = new pg.Client({ connectionString: config.feedbackAdminDatabaseUrl });
const dbUp = await admin.connect().then(() => true, () => false);

describe.skipIf(!dbUp)("submit_feedback over MCP", () => {
  let app: FastifyInstance;
  let client: Client;
  const created: number[] = [];

  beforeAll(async () => {
    app = await buildApp();
    await app.listen({ host: "127.0.0.1", port: 0 });
    const addr = app.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${process.env.STATIC_API_KEYS}` } } }));
  });

  afterAll(async () => {
    if (created.length) await admin.query("DELETE FROM feedback WHERE id = ANY($1)", [created]);
    await admin.end();
    await client?.close();
    await app?.close();
    await feedbackPool.end();
  });

  it("is listed and not marked read-only", async () => {
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === "submit_feedback");
    expect(t?.annotations?.readOnlyHint).toBe(false);
    expect(t?.description).toMatch(/user_consent/);
  });

  it("refuses without user consent", async () => {
    const res = (await client.callTool({ name: "submit_feedback", arguments: { ...sample, user_consent: false } })) as any;
    expect(res.isError).toBe(true);
  });

  it("stores a report and returns its id", async () => {
    const res = (await client.callTool({ name: "submit_feedback", arguments: { ...sample, user_consent: true } })) as any;
    expect(res.isError).toBeFalsy();
    const out = JSON.parse(res.content[0].text);
    created.push(out.id);
    const row = (await admin.query("SELECT * FROM feedback WHERE id = $1", [out.id])).rows[0];
    expect(row).toMatchObject({ status: "new", category: "feature_request", client_app: "vitest", server_version: config.version });
    expect(row.steps[0].tool).toBe("search_companies");
    expect(row.affected.edrpou).toEqual(["31316718"]);
    expect(row.ip_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(row.notified_at).toBeNull();
  });

  it("server role cannot read reports back", async () => {
    await expect(feedbackPool.query("SELECT title FROM feedback LIMIT 1")).rejects.toThrow(/permission denied/);
  });
});
