import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { config } from "../config.js";
import { registerTools } from "./tools.js";
import { registerFeedbackTool } from "../feedback/tool.js";
import type { RequestMeta } from "../feedback/store.js";

const INSTRUCTIONS = `Financial statements of Ukrainian companies as filed to the State Tax Service (ДПС) and published on data.gov.ua (reporting years 2021+).
Workflow: search_companies (name or ЄДРПОУ) → get_financial_summary (key figures by year) or get_financial_report (full statements for a year, labelled as on the official forms). get_company / get_filing_data go down to individual filings.
For cross-company questions use run_sql (read-only) after list_tables / describe_table; the line codes below are what you need there.
Line codes follow the official forms (НП(С)БО 1 and 25); figures are in thousands of UAH. Column naming depends on the form:
- Full forms 1, 2, 4 (lineitems_s0100115/s0100215/s0104010): a<line> = column 3, b<line> = column 4. Form 1 Balance: a1300 / b1300 = total assets at start / end of period. Form 2: a2000 / b2000 = net revenue for the reporting / previous period, a2350 = net profit.
- Other forms: <prefix><line>_<column>, e.g. Form 3 a3195_3 / a3195_4 (reporting / previous period); small-company forms 1-м/2-м and 1-мс/2-мс: a<line>_3 / a<line>_4 = balance at start / end, b<line>_3 / b<line>_4 = income statement for the reporting / previous period.
Values are text as reported; NULL means not reported, "0" means zero. Always filter filings.is_latest = true unless you need history.
If something is wrong, missing, slow or unclear, offer the user to report it to the developers with submit_feedback (only with their consent).`;

/** A fresh server per request: the HTTP transport runs stateless. */
export function createMcpServer(meta: RequestMeta = {}): McpServer {
  const server = new McpServer(
    { name: "finreports", title: "Ukrainian financial statements (ДПС)", version: config.version },
    { instructions: INSTRUCTIONS },
  );
  registerTools(server);
  registerFeedbackTool(server, meta);
  return server;
}
