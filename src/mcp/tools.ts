import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { readOnly, type Row } from "../db.js";
import { guardSql, HARD_MAX_ROWS } from "../sql-guard.js";
import { FORM_FAMILIES, familyOf, isoDate, PUBLIC_TABLES } from "../forms.js";

function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

/** Wrap a handler so DB errors come back as tool errors instead of protocol errors. */
function safe<A>(fn: (args: A) => Promise<CallToolResult>): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (err) {
      const e = err as { message?: string; code?: string };
      if (e.code === "57014") return fail("Query cancelled: it ran longer than the server time limit. Narrow it down (filter by edrpou/year, add LIMIT).");
      return fail(`Database error: ${e.message ?? String(err)}`);
    }
  };
}

const edrpouSchema = z
  .string()
  .trim()
  .regex(/^\d{6,10}$/, "ЄДРПОУ is 8 digits (6–10 accepted)")
  .describe("Company code ЄДРПОУ, usually 8 digits, e.g. \"00032112\"");

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function filingOut(r: Row): Row {
  const fam = familyOf(String(r.form_code ?? ""));
  return { ...r, d_fill: isoDate(r.d_fill), form_name: fam?.name ?? null };
}

const READ_ONLY_HINTS = { readOnlyHint: true, openWorldHint: false, idempotentHint: true } as const;

export function registerTools(server: McpServer): void {
  server.registerTool(
    "search_companies",
    {
      title: "Search companies",
      description:
        "Find Ukrainian companies that filed financial statements to the tax service (ДПС), by name fragment " +
        "(case-insensitive, tolerant to small typos) or by ЄДРПОУ prefix. Optional filters: КВЕД code prefix and " +
        "reporting year. Returns one row per company with its latest name, org form, КВЕД, address and the years/forms " +
        "available. Use get_company next for its filings.",
      inputSchema: {
        query: z.string().trim().min(2).max(200).describe("Name fragment (e.g. \"нова пошта\") or ЄДРПОУ / its prefix"),
        kved_code: z.string().trim().max(10).optional().describe("КВЕД code or prefix, e.g. \"62\" or \"62.01\""),
        year: z.string().trim().regex(/^\d{4}$/).optional().describe("Only companies with filings for this reporting year"),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: READ_ONLY_HINTS,
    },
    safe(async ({ query, kved_code, year, limit }) => {
      const params: unknown[] = [];
      const where: string[] = [];
      let order: string;
      if (/^\d+$/.test(query)) {
        params.push(`${query}%`);
        where.push(`edrpou LIKE $${params.length}`);
        order = "edrpou";
      } else {
        params.push(query, `%${escapeLike(query)}%`);
        where.push(`(name ILIKE $2 OR $1 <% name)`);
        // 1) the quoted core name equals the query (АТ "УКРНАФТА" for "укрнафта"), 2) companies
        // filing the full Form 1 balance (large entities) before small/micro filers such as a
        // trade union named after the company, 3) substring hits, 4) closeness, shorter names.
        order =
          "(lower(coalesce(substring(name from '[«\"]([^»\"]+)[»\"]'), name)) = lower($1)) DESC, " +
          "EXISTS (SELECT 1 FROM unnest(forms) AS f WHERE f LIKE 'S01001%') DESC, " +
          "(name ILIKE $2) DESC, word_similarity($1, name) DESC, similarity($1, name) DESC, length(name), name";
      }
      if (kved_code) {
        params.push(`${escapeLike(kved_code)}%`);
        where.push(`kved_code LIKE $${params.length}`);
      }
      if (year) {
        params.push(year);
        where.push(`$${params.length} = ANY(years)`);
      }
      params.push(limit);
      const res = await readOnly(
        `SELECT edrpou, name, opf_name, kved_code, kved_name, address, last_year, years, forms, has_funds
           FROM companies
          WHERE ${where.join(" AND ")}
          ORDER BY ${order}
          LIMIT $${params.length}`,
        params,
      );
      return ok({ count: res.row_count, companies: res.rows });
    }),
  );

  server.registerTool(
    "get_company",
    {
      title: "Company card",
      description:
        "Company card by ЄДРПОУ: latest name, org form, КВЕД, address, and the list of its authoritative filings " +
        "(one per form + period + fund) with filing_id, form, period and filing date. The figures themselves are " +
        "returned by get_filing_data(filing_id). Asset-management companies (КУА) file one report per fund under the " +
        "same ЄДРПОУ: fund_code/fund_name distinguish them.",
      inputSchema: { edrpou: edrpouSchema },
      annotations: READ_ONLY_HINTS,
    },
    safe(async ({ edrpou }) => {
      const company = await readOnly(
        `SELECT edrpou, name, opf_code, opf_name, kved_code, kved_name, address, katottg, last_year, years, forms,
                filings_count, has_funds
           FROM companies WHERE edrpou = $1`,
        [edrpou],
      );
      if (company.row_count === 0) return fail(`No filings found for ЄДРПОУ ${edrpou}`);
      const filings = await readOnly(
        `SELECT filing_id, form_code, period_year, period_month, period_type, d_fill, fund_code, fund_name
           FROM filings
          WHERE firm_edrpou = $1 AND is_latest
          ORDER BY period_year DESC, form_code, fund_code NULLS FIRST`,
        [edrpou],
      );
      return ok({ company: company.rows[0], filings: filings.rows.map(filingOut) });
    }),
  );

  server.registerTool(
    "list_filings",
    {
      title: "Filings of a company",
      description:
        "Filings of a company by ЄДРПОУ, optionally for one reporting year. By default only authoritative filings " +
        "(is_latest); set include_history to also see superseded resubmissions.",
      inputSchema: {
        edrpou: edrpouSchema,
        year: z.string().trim().regex(/^\d{4}$/).optional(),
        include_history: z.boolean().default(false),
      },
      annotations: READ_ONLY_HINTS,
    },
    safe(async ({ edrpou, year, include_history }) => {
      const params: unknown[] = [edrpou];
      const where = ["firm_edrpou = $1"];
      if (year) {
        params.push(year);
        where.push(`period_year = $${params.length}`);
      }
      if (!include_history) where.push("is_latest");
      const res = await readOnly(
        `SELECT filing_id, form_code, period_year, period_month, period_type, d_fill, firm_name, fund_code, fund_name,
                is_latest, source_filename
           FROM filings WHERE ${where.join(" AND ")}
          ORDER BY period_year DESC, form_code, filing_id DESC
          LIMIT ${HARD_MAX_ROWS}`,
        params,
      );
      return ok({ count: res.row_count, filings: res.rows.map(filingOut) });
    }),
  );

  server.registerTool(
    "get_filing_data",
    {
      title: "Figures of one filing",
      description:
        "All reported figures of one filing (from get_company / list_filings) as {line_code: value}, in thousands of UAH. " +
        "Codes mirror the source XML tags, lowercased. Full Forms 1/2/4: a<line> = column 3, b<line> = column 4 (Form 1: " +
        "a1300/b1300 = total assets at start/end; Form 2: a2000/b2000 = revenue reporting/previous period). Other forms: " +
        "<prefix><line>_<column>, e.g. a1300_3/a1300_4. Empty (not reported) lines are omitted; zero is reported as \"0\".",
      inputSchema: { filing_id: z.number().int().positive() },
      annotations: READ_ONLY_HINTS,
    },
    safe(async ({ filing_id }) => {
      const head = await readOnly(
        `SELECT filing_id, form_code, firm_edrpou, firm_name, firm_opfnm, firm_kvedcd, firm_kvednm, firm_adr,
                period_year, period_month, period_type, d_fill, fund_code, fund_name, is_latest, firm_ruk, firm_buh
           FROM filings WHERE filing_id = $1`,
        [filing_id],
      );
      const filing = head.rows[0];
      if (!filing) return fail(`Filing ${filing_id} not found`);
      const fam = familyOf(String(filing.form_code));
      if (!fam) return fail(`Unknown form family for ${String(filing.form_code)}`);

      const values: Record<string, unknown> = {};
      if (fam.storage === "eav") {
        const res = await readOnly(
          `SELECT tag, value_text, value_num FROM ${fam.table} WHERE filing_id = $1 ORDER BY tag`,
          [filing_id],
        );
        for (const r of res.rows) values[String(r.tag).toLowerCase()] = r.value_num ?? r.value_text;
      } else {
        const res = await readOnly(`SELECT * FROM ${fam.table} WHERE filing_id = $1`, [filing_id]);
        const row = res.rows[0] ?? {};
        for (const [k, v] of Object.entries(row)) {
          if (k === "id" || k === "filing_id" || v === null) continue;
          if (k === "extra_fields" && typeof v === "object") {
            for (const [ek, ev] of Object.entries(v as Record<string, unknown>)) {
              if (ev !== null) values[ek.toLowerCase()] = ev;
            }
            continue;
          }
          values[k] = v;
        }
      }
      return ok({ filing: filingOut(filing), form_name: fam.name, table: fam.table, values });
    }),
  );

  server.registerTool(
    "list_tables",
    {
      title: "Database tables",
      description:
        "Tables available to run_sql, with row counts and purpose: companies (one row per ЄДРПОУ), filings (one row " +
        "per submitted report), and lineitems_<form> (report figures, joined to filings by filing_id). Note: " +
        "filings.form_code is upper-case with version (S0100115, S0100114, ...); every version of a form family is " +
        "stored in the one lineitems table listed here.",
      annotations: READ_ONLY_HINTS,
    },
    safe(async () => {
      const res = await readOnly(
        `SELECT c.relname AS table_name, c.reltuples::bigint AS approx_rows
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = ANY($1) ORDER BY c.relname`,
        [PUBLIC_TABLES],
      );
      const purpose: Record<string, string> = {
        companies: "one row per company (ЄДРПОУ): latest details, years[] and forms[] available",
        filings: "one row per filing: company, form_code, period, d_fill (DDMMYYYY), is_latest",
        source_resources: "which data.gov.ua files have been imported",
      };
      for (const f of FORM_FAMILIES) {
        purpose[f.table] = `${f.name}; ${f.storage === "eav" ? "EAV rows (filing_id, tag, value_text, value_num)" : "one row per filing, one column per line code"}; form codes S01${f.sub}xx`;
      }
      return ok(res.rows.map((r) => ({ ...r, purpose: purpose[String(r.table_name)] ?? null })));
    }),
  );

  server.registerTool(
    "describe_table",
    {
      title: "Table columns",
      description: "Columns and types of one table from list_tables.",
      inputSchema: { table: z.string().trim().toLowerCase() },
      annotations: READ_ONLY_HINTS,
    },
    safe(async ({ table }) => {
      if (!PUBLIC_TABLES.includes(table)) return fail(`Unknown table "${table}". Use list_tables.`);
      const res = await readOnly(
        `SELECT a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS data_type
           FROM pg_attribute a
          WHERE a.attrelid = ('public.' || quote_ident($1))::regclass AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`,
        [table],
      );
      return ok({ table, columns: res.rows });
    }),
  );

  server.registerTool(
    "run_sql",
    {
      title: "Read-only SQL",
      description:
        "Run one read-only SQL query (SELECT / WITH / EXPLAIN) against the PostgreSQL database. Results are capped " +
        `(max_rows, hard limit ${HARD_MAX_ROWS}) and each query has a time limit. Typical pattern: ` +
        "JOIN filings f ON f.filing_id = l.filing_id with a lineitems table, filter f.is_latest AND f.firm_edrpou = '...'. " +
        "Prefer search_companies / get_company / get_filing_data when they answer the question.",
      inputSchema: {
        query: z.string().min(1).max(20_000),
        max_rows: z.number().int().min(1).max(HARD_MAX_ROWS).default(500),
      },
      annotations: READ_ONLY_HINTS,
    },
    safe(async ({ query, max_rows }) => {
      const g = guardSql(query, max_rows);
      if (!g.ok) return fail(g.error);
      const res = await readOnly(g.sql);
      return ok({ columns: res.columns, rows: res.rows, row_count: res.row_count, truncated: g.wrapped && res.row_count >= g.limit });
    }),
  );
}
