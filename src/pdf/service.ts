import { readOnly } from "../db.js";
import { loadYear } from "../reports.js";
import { renderReportPdf, type PdfResult } from "./report.js";

export const PDF_FORM_SETS = {
  main: ["001", "002", "100", "110"],
  all: ["001", "002", "003", "033", "040", "050", "060", "100", "110"],
} as const;

export type PdfFormSet = keyof typeof PDF_FORM_SETS;

export class NotFound extends Error {}

/** PDF of a company's statements for one year; throws NotFound when there is nothing to render. */
export async function companyYearPdf(edrpou: string, year: string, forms: PdfFormSet = "main"): Promise<PdfResult & { forms: string[] }> {
  const company = (
    await readOnly(
      `SELECT edrpou, name, opf_code, opf_name, kved_code, kved_name, address, katottg, region FROM companies WHERE edrpou = $1`,
      [edrpou],
    )
  ).rows[0];
  if (!company) throw new NotFound(`No filings for ЄДРПОУ ${edrpou}`);
  const want: readonly string[] = PDF_FORM_SETS[forms];
  const filings = (await loadYear(edrpou, year)).filter((f) => want.includes(f.family.sub));
  if (!filings.length) throw new NotFound(`No financial statements for ЄДРПОУ ${edrpou} in ${year}`);
  const pdf = await renderReportPdf(company, filings);
  return { ...pdf, forms: filings.map((f) => String(f.head.form_code)) };
}
