/**
 * Read operations shared by the MCP tools and the REST API, so both always answer the same.
 */
import { readOnly, type Row } from "./db.js";
import { familyOf, isoDate } from "./forms.js";
import { HARD_MAX_ROWS } from "./sql-guard.js";
import { labeled, loadFiling, yearMetrics, type LoadedFiling, FILING_HEAD_COLUMNS } from "./reports.js";
import type { LabeledReport } from "./dictionary.js";
import { signedUrl } from "./auth.js";

export const FORM_SETS = {
  /** balance sheet + income statement (full, small or micro forms) */
  main: ["001", "002", "100", "110"],
  /** notes: form 5 and segment information form 6 */
  notes: ["050", "060"],
  all: ["001", "002", "003", "033", "040", "050", "060", "100", "110"],
} as const;
export type FormSet = keyof typeof FORM_SETS;

export class NotFoundError extends Error {}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export function filingOut(r: Row): Row {
  const fam = familyOf(String(r.form_code ?? ""));
  return { ...r, d_fill: isoDate(r.d_fill), form_name: fam?.name ?? null };
}

export interface SearchParams {
  query: string;
  kved_code?: string;
  region?: string;
  year?: string;
  limit?: number;
  offset?: number;
}

export async function searchCompanies(p: SearchParams): Promise<Row[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  let order: string;
  if (/^\d+$/.test(p.query)) {
    params.push(`${p.query}%`);
    where.push(`edrpou LIKE $${params.length}`);
    order = "edrpou";
  } else {
    params.push(p.query, `%${escapeLike(p.query)}%`);
    where.push(`(name ILIKE $2 OR $1 <% name)`);
    // 1) the quoted core name equals the query (АТ "УКРНАФТА" for "укрнафта"), 2) companies
    // filing the full Form 1 balance (large entities) before small/micro filers such as a
    // trade union named after the company, 3) substring hits, 4) closeness, shorter names.
    order =
      "(lower(coalesce(substring(name from '[«\"]([^»\"]+)[»\"]'), name)) = lower($1)) DESC, " +
      "EXISTS (SELECT 1 FROM unnest(forms) AS f WHERE f LIKE 'S01001%') DESC, " +
      "(name ILIKE $2) DESC, word_similarity($1, name) DESC, similarity($1, name) DESC, length(name), name";
  }
  if (p.kved_code) {
    params.push(`${escapeLike(p.kved_code)}%`);
    where.push(`kved_code LIKE $${params.length}`);
  }
  if (p.region) {
    params.push(`%${escapeLike(p.region)}%`);
    where.push(`region ILIKE $${params.length}`);
  }
  if (p.year) {
    params.push(p.year);
    where.push(`$${params.length} = ANY(years)`);
  }
  params.push(Math.min(Math.max(p.limit ?? 20, 1), 100), Math.max(p.offset ?? 0, 0));
  const res = await readOnly(
    `SELECT edrpou, name, opf_name, kved_code, kved_name, region, address, last_year, years, forms, has_funds
       FROM companies
      WHERE ${where.join(" AND ")}
      ORDER BY ${order}
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return res.rows;
}

export async function getCompanyRow(edrpou: string): Promise<Row | null> {
  const res = await readOnly(
    `SELECT edrpou, name, opf_code, opf_name, kved_code, kved_name, region, address, katottg, last_year, years, forms,
            filings_count, has_funds
       FROM companies WHERE edrpou = $1`,
    [edrpou],
  );
  return res.rows[0] ?? null;
}

export async function getCompany(edrpou: string): Promise<{ company: Row; filings: Row[] }> {
  const company = await getCompanyRow(edrpou);
  if (!company) throw new NotFoundError(`No filings found for ЄДРПОУ ${edrpou}`);
  const filings = await readOnly(
    `SELECT filing_id, form_code, period_year, period_month, period_type, d_fill, fund_code, fund_name
       FROM filings
      WHERE firm_edrpou = $1 AND is_latest
      ORDER BY period_year DESC, form_code, fund_code NULLS FIRST`,
    [edrpou],
  );
  return { company, filings: filings.rows.map(filingOut) };
}

export async function listFilings(edrpou: string, year?: string, includeHistory = false): Promise<Row[]> {
  const params: unknown[] = [edrpou];
  const where = ["firm_edrpou = $1"];
  if (year) {
    params.push(year);
    where.push(`period_year = $${params.length}`);
  }
  if (!includeHistory) where.push("is_latest");
  const res = await readOnly(
    `SELECT filing_id, form_code, period_year, period_month, period_type, d_fill, firm_name, fund_code, fund_name,
            is_latest, source_filename
       FROM filings WHERE ${where.join(" AND ")}
      ORDER BY period_year DESC, form_code, filing_id DESC
      LIMIT ${HARD_MAX_ROWS}`,
    params,
  );
  return res.rows.map(filingOut);
}

/** "all" | "latest" | "YYYY" → list of years with filings of the wanted forms, newest first. */
export async function resolvePeriod(edrpou: string, period: string, forms: FormSet): Promise<string[]> {
  const res = await readOnly(
    `SELECT DISTINCT period_year FROM filings
      WHERE firm_edrpou = $1 AND is_latest AND substr(form_code, 4, 3) = ANY($2)
      ORDER BY period_year DESC`,
    [edrpou, [...FORM_SETS[forms]]],
  );
  const years = res.rows.map((r) => String(r.period_year));
  if (period === "all") return years;
  if (period === "latest") return years.slice(0, 1);
  return years.includes(period) ? [period] : [];
}

/** Authoritative filings of the wanted forms for the given years (all funds). */
export async function loadFilings(edrpou: string, years: string[], forms: FormSet): Promise<LoadedFiling[]> {
  if (!years.length) return [];
  const heads = await readOnly(
    `SELECT filing_id FROM filings
      WHERE firm_edrpou = $1 AND is_latest AND period_year = ANY($2) AND substr(form_code, 4, 3) = ANY($3)
      ORDER BY period_year DESC, fund_code NULLS FIRST, form_code`,
    [edrpou, years, [...FORM_SETS[forms]]],
  );
  const out: LoadedFiling[] = [];
  for (const h of heads.rows) {
    const f = await loadFiling(Number(h.filing_id));
    if (f) out.push(f);
  }
  return out;
}

export interface ReportOut extends Partial<LabeledReport> {
  filing_id: unknown;
  form_code: unknown;
  filed: string | null;
  fund?: { code: unknown; name: unknown };
}

export function reportOut(f: LoadedFiling, includeZero = false): ReportOut {
  return {
    filing_id: f.head.filing_id,
    form_code: f.head.form_code,
    filed: isoDate(f.head.d_fill),
    fund: f.head.fund_code ? { code: f.head.fund_code, name: f.head.fund_name } : undefined,
    ...labeled(f, { includeZero }),
  };
}

/** Labelled statements of a company grouped by year: period = all | latest | YYYY. */
export async function companyReports(edrpou: string, period: string, forms: FormSet, includeZero = false) {
  const company = await getCompanyRow(edrpou);
  if (!company) throw new NotFoundError(`No filings found for ЄДРПОУ ${edrpou}`);
  const years = await resolvePeriod(edrpou, period, forms);
  if (!years.length) throw new NotFoundError(`No ${forms === "all" ? "" : `${forms} `}statements for ЄДРПОУ ${edrpou}${/^\d{4}$/.test(period) ? ` in ${period}` : ""}`);
  const filings = await loadFilings(edrpou, years, forms);
  return {
    company,
    units: "тис. грн",
    years: years.map((year) => ({
      year,
      reports: filings.filter((f) => String(f.head.period_year) === year).map((f) => reportOut(f, includeZero)),
    })),
  };
}

export async function filingReport(filingId: number, includeZero = false) {
  const f = await loadFiling(filingId);
  if (!f) throw new NotFoundError(`Filing ${filingId} not found`);
  return { filing: filingOut(f.head), ...reportOut(f, includeZero) };
}

export async function companySummary(edrpou: string, years?: string[]) {
  const metrics = await yearMetrics(edrpou, years);
  if (!metrics.length) throw new NotFoundError(`No balance / income statement filings for ЄДРПОУ ${edrpou}`);
  return { edrpou, years: metrics };
}

export { FILING_HEAD_COLUMNS };

/**
 * Lightweight index of what a company filed: per year, the forms with filing ids and ready-made
 * links to generate files. No figures are loaded.
 */
export async function availableReports(edrpou: string, baseUrl: string) {
  // JSON links need the caller's API key; PDF links are signed (work 7 days without a key).
  const signed = (pathAndQuery: string) => signedUrl(pathAndQuery);
  const company = await getCompanyRow(edrpou);
  if (!company) throw new NotFoundError(`No filings found for ЄДРПОУ ${edrpou}`);
  const filings = await listFilings(edrpou);
  const api = `${baseUrl}/api`;
  const byYear = new Map<string, Row[]>();
  for (const f of filings) byYear.set(String(f.period_year), [...(byYear.get(String(f.period_year)) ?? []), f]);
  const years = [...byYear.entries()].map(([year, rows]) => {
    const families = new Set(rows.map((r) => String(r.form_code).slice(3, 6)));
    const has = (set: FormSet) => FORM_SETS[set].some((f) => families.has(f));
    const pdf = (set: FormSet) => (has(set) ? signed(`/api/companies/${edrpou}/reports/pdf?period=${year}&forms=${set}`) : null);
    return {
      year,
      forms: rows.map((r) => ({
        filing_id: r.filing_id,
        form_code: r.form_code,
        form_name: r.form_name,
        filed: r.d_fill,
        fund: r.fund_code ? { code: r.fund_code, name: r.fund_name } : undefined,
        json: `${api}/filings/${String(r.filing_id)}`,
        pdf: signed(`/api/filings/${String(r.filing_id)}/pdf`),
      })),
      files: { main: pdf("main"), notes: pdf("notes"), all: pdf("all") },
      json: `${api}/companies/${edrpou}/reports?period=${year}&forms=all`,
    };
  });
  return {
    company: { edrpou, name: company.name, kved_code: company.kved_code, kved_name: company.kved_name, region: company.region },
    latest_year: years[0]?.year ?? null,
    years,
    files: {
      latest: signed(`/api/companies/${edrpou}/reports/pdf?period=latest&forms=main`),
      all_years: signed(`/api/companies/${edrpou}/reports/pdf?period=all&forms=main`),
    },
  };
}
