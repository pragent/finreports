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
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${process.env.STATIC_API_KEYS}` } } }));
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
      ["describe_table", "get_company", "get_filing_data", "get_financial_report", "get_financial_summary", "get_report_pdf", "list_filings", "list_tables", "run_sql", "search_companies", "submit_feedback"],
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

  it("search_companies fills КВЕД for full-form filers and filters by region", async () => {
    const out = json(await client.callTool({ name: "search_companies", arguments: { query: "укрнафта", region: "м. Київ", limit: 1 } }));
    expect(out.companies[0]).toMatchObject({ edrpou: "00135390", kved_code: "06.10", region: "м. Київ" });
    const lviv = json(await client.callTool({ name: "search_companies", arguments: { query: "агро", region: "Львів", limit: 5 } }));
    for (const c of lviv.companies) expect(c.region).toBe("Львівська");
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

  it("get_filing_data returns raw figures without nulls", async () => {
    const out = json(await client.callTool({ name: "get_filing_data", arguments: { filing_id: filingId, format: "raw" } }));
    expect(out.table).toMatch(/^lineitems_s01/);
    expect(Object.keys(out.values).length).toBeGreaterThan(5);
    expect(Object.values(out.values)).not.toContain(null);
  });

  it("get_filing_data labels every reported value", async () => {
    const out = json(await client.callTool({ name: "get_filing_data", arguments: { filing_id: filingId } }));
    expect(out.report.sections.length).toBeGreaterThan(0);
    expect(out.report.unlabeled).toEqual({});
    const line = out.report.sections[0].lines[0];
    expect(line).toMatchObject({ code: expect.stringMatching(/^\d{4}$/), name: expect.any(String) });
  });

  // Нова Пошта (31316718), 2025: full Forms 1 and 2.
  it("get_financial_report returns labelled balance and income statement", async () => {
    const out = json(await client.callTool({ name: "get_financial_report", arguments: { edrpou: "31316718", year: "2025" } }));
    const forms = out.reports.map((r: any) => r.form);
    expect(forms).toEqual(expect.arrayContaining(["Форма № 1", "Форма № 2"]));
    const f1 = out.reports.find((r: any) => r.form === "Форма № 1");
    const balance = f1.sections.flatMap((s: any) => s.lines).find((l: any) => l.code === "1300");
    expect(balance).toMatchObject({ name: "Баланс", total: true, values: { "3": "31585793", "4": "33824079" } });
    expect(f1.sections[0].columns).toEqual({ "3": "На початок звітного періоду", "4": "На кінець звітного періоду" });
    for (const r of out.reports) expect(r.unlabeled).toEqual({});
    const lines = out.reports.flatMap((r: any) => r.sections.flatMap((s: any) => s.lines));
    expect(lines.some((l: any) => l.code === "2010")).toBe(false); // all-zero insurance line dropped
    const full = json(await client.callTool({ name: "get_financial_report", arguments: { edrpou: "31316718", year: "2025", include_zero: true } }));
    const fullLines = full.reports.flatMap((r: any) => r.sections.flatMap((s: any) => s.lines));
    expect(fullLines.some((l: any) => l.code === "2010")).toBe(true);
  });

  // ДСГП «Ліси України» (44768034), 2024: Forms 5 and 6 with named segments and custom lines.
  it("get_financial_report labels the notes (forms 5 and 6)", async () => {
    const out = json(await client.callTool({ name: "get_financial_report", arguments: { edrpou: "44768034", year: "2024", forms: "notes" } }));
    const f5 = out.reports.find((r: any) => r.form === "Форма № 5");
    const f6 = out.reports.find((r: any) => r.form === "Форма № 6");
    expect(f5.unlabeled).toEqual({});
    expect(f6.unlabeled).toEqual({});
    const intangibles = f5.sections.find((s: any) => s.title === "I. Нематеріальні активи");
    expect(intangibles.columns["14"]).toBe("Залишок на кінець року: первісна (переоцінена) вартість");
    expect(intangibles.lines.find((l: any) => l.code === "010").values["3"]).toBe("26323");
    const seg = f6.sections[0];
    expect(seg.columns["3"]).toBe("Карпатський лісовий офіс: звітний рік");
    expect(seg.lines.find((l: any) => l.code === "203")?.name).toBe("запаси");
  });

  it("get_financial_summary computes key figures", async () => {
    const out = json(await client.callTool({ name: "get_financial_summary", arguments: { edrpou: "31316718" } }));
    const y = out.years.find((m: any) => m.year === "2025");
    expect(y).toMatchObject({ revenue: 54153003, revenue_prev_year: 44541772, net_profit: 2610370, total_assets_end: 33824079 });
  });

  it("get_financial_summary handles simplified forms (signed net result)", async () => {
    const out = json(await client.callTool({ name: "run_sql", arguments: { query:
      "SELECT f.firm_edrpou FROM filings f JOIN lineitems_s0110014 l USING (filing_id) WHERE f.is_latest AND l.b2350_3 LIKE '-%' AND l.b2000_3 IS NOT NULL LIMIT 1" } }));
    const edrpou = out.rows[0].firm_edrpou;
    const sum = json(await client.callTool({ name: "get_financial_summary", arguments: { edrpou } }));
    expect(sum.years.some((m: any) => m.basis.includes("1-м") && m.net_profit < 0)).toBe(true);
  });

  it("get_report_pdf returns a link and an embedded PDF", async () => {
    const res = (await client.callTool({ name: "get_report_pdf", arguments: { edrpou: "31316718", year: "2025" } })) as any;
    expect(res.isError).toBeFalsy();
    const meta = JSON.parse(res.content[0].text);
    expect(meta.url).toMatch(/\/api\/companies\/31316718\/reports\/pdf\?.*sig=/);
    // the signed link opens without an API key
    const signed = await fetch(meta.url.replace(/^https?:\/\/[^/]+/, base));
    expect(signed.status).toBe(200);
    const blob = res.content[1].resource;
    expect(blob.mimeType).toBe("application/pdf");
    const bytes = Buffer.from(blob.blob, "base64");
    expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
    expect(bytes.length).toBe(meta.size_bytes);
    const linkOnly = (await client.callTool({ name: "get_report_pdf", arguments: { edrpou: "31316718", year: "2025", delivery: "link" } })) as any;
    expect(linkOnly.content).toHaveLength(1);
  });

  it("serves the PDF over HTTP and 404s for missing years", async () => {
    const keyed = { headers: { "x-api-key": String(process.env.STATIC_API_KEYS) } };
    const res = await fetch(`${base}/reports/31316718/2025.pdf?forms=all`, keyed);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString()).toBe("%PDF-");
    expect((await fetch(`${base}/reports/31316718/1999.pdf`, keyed)).status).toBe(404);
    expect((await fetch(`${base}/reports/abc/2025.pdf`, keyed)).status).toBe(400);
    expect((await fetch(`${base}/reports/31316718/2025.pdf`)).status).toBe(401);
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
