/**
 * End-to-end: a real MCP client talks to the Fastify app over HTTP, against the database
 * from DATABASE_URL. Skipped when the database is not reachable.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/http/app.js";
import { ping, pool } from "../src/db.js";

const dbUp = await ping();

type ToolOut = { isError?: boolean; content: Array<{ type: string; text?: string }> };

function json(res: unknown): any {
  const r = res as ToolOut;
  const text = r.content.find((c) => c.type === "text")?.text ?? "";
  if (r.isError) throw new Error(`tool error: ${text}`);
  return JSON.parse(text);
}

describe.skipIf(!dbUp)("MCP over HTTP", () => {
  let app: FastifyInstance;
  let client: Client;
  let base: string;

  beforeAll(async () => {
    app = await buildApp();
    await app.listen({ host: "127.0.0.1", port: 0 });
    const addr = app.server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  });

  afterAll(async () => {
    await client?.close();
    await app?.close();
    await pool.end();
  });

  it("serves health and landing", async () => {
    const health = await fetch(`${base}/health`).then((r) => r.json());
    expect(health).toMatchObject({ status: "ok", db: true });
    const html = await fetch(`${base}/`).then((r) => r.text());
    expect(html).toContain("/mcp");
  });

  it("lists all tools; every data tool is read-only", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["describe_table", "get_company", "get_filing_data", "list_filings", "list_tables", "run_sql", "search_companies", "submit_feedback"],
    );
    for (const t of tools.filter((x) => x.name !== "submit_feedback")) expect(t.annotations?.readOnlyHint).toBe(true);
  });

  let edrpou = "";
  let filingId = 0;

  it("search_companies finds by name, tolerating case", async () => {
    const out = json(await client.callTool({ name: "search_companies", arguments: { query: "нова пошта", limit: 5 } }));
    expect(out.count).toBeGreaterThan(0);
    const first = out.companies[0];
    expect(first.name.toLowerCase()).toContain("нова пошта");
    edrpou = first.edrpou;
  });

  it("search_companies ranks the company itself above organisations named after it", async () => {
    const out = json(await client.callTool({ name: "search_companies", arguments: { query: "укрнафта", limit: 3 } }));
    // АТ "УКРНАФТА" (00135390), not the trade unions "ППО ... ПАТ \"Укрнафта\"".
    expect(out.companies[0].edrpou).toBe("00135390");
  });

  it("search_companies finds by ЄДРПОУ prefix", async () => {
    const out = json(await client.callTool({ name: "search_companies", arguments: { query: edrpou.slice(0, 6) } }));
    expect(out.companies.some((c: any) => c.edrpou === edrpou)).toBe(true);
  });

  it("get_company returns card and filings", async () => {
    const out = json(await client.callTool({ name: "get_company", arguments: { edrpou } }));
    expect(out.company.edrpou).toBe(edrpou);
    expect(out.filings.length).toBeGreaterThan(0);
    const filing = out.filings.find((f: any) => !/^S010[56]/.test(f.form_code));
    expect(filing?.d_fill).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(filing.form_name).toBeTruthy();
    filingId = filing.filing_id;
  });

  it("get_filing_data returns figures without nulls", async () => {
    const out = json(await client.callTool({ name: "get_filing_data", arguments: { filing_id: filingId } }));
    expect(out.table).toMatch(/^lineitems_s01/);
    expect(Object.keys(out.values).length).toBeGreaterThan(5);
    expect(Object.values(out.values)).not.toContain(null);
  });

  it("list_filings filters by year", async () => {
    const out = json(await client.callTool({ name: "list_filings", arguments: { edrpou, year: "2025" } }));
    for (const f of out.filings) expect(f.period_year).toBe("2025");
  });

  it("list_tables and describe_table", async () => {
    const tables = json(await client.callTool({ name: "list_tables", arguments: {} }));
    expect(tables.map((t: any) => t.table_name)).toContain("lineitems_s0100115");
    const cols = json(await client.callTool({ name: "describe_table", arguments: { table: "filings" } }));
    expect(cols.columns.map((c: any) => c.column_name)).toContain("firm_edrpou");
    const bad = (await client.callTool({ name: "describe_table", arguments: { table: "pg_authid" } })) as ToolOut;
    expect(bad.isError).toBe(true);
  });

  it("run_sql caps rows and refuses writes", async () => {
    const out = json(await client.callTool({ name: "run_sql", arguments: { query: "SELECT filing_id FROM filings", max_rows: 3 } }));
    expect(out.row_count).toBe(3);
    expect(out.truncated).toBe(true);
    const write = (await client.callTool({ name: "run_sql", arguments: { query: "DELETE FROM filings" } })) as ToolOut;
    expect(write.isError).toBe(true);
    const cte = (await client.callTool({
      name: "run_sql",
      arguments: { query: "WITH d AS (DELETE FROM sync_runs RETURNING 1) SELECT * FROM d" },
    })) as ToolOut;
    expect(cte.isError).toBe(true);
    // EXPLAIN is not wrapped and EXPLAIN ANALYZE executes the statement: only the
    // read-only transaction / role stands in the way here.
    const sneaky = (await client.callTool({
      name: "run_sql",
      arguments: { query: "EXPLAIN ANALYZE DELETE FROM sync_runs" },
    })) as ToolOut;
    expect(sneaky.isError).toBe(true);
    expect(sneaky.content[0]?.text).toMatch(/read-only/i);
  });

  it("run_sql reports timeouts as tool errors", async () => {
    const out = (await client.callTool({ name: "run_sql", arguments: { query: "SELECT pg_sleep(30)" } })) as ToolOut;
    expect(out.isError).toBe(true);
  }, 30_000);
});
