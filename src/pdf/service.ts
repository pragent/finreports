import { loadFiling } from "../reports.js";
import { FORM_SETS, getCompanyRow, loadFilings, NotFoundError, resolvePeriod, type FormSet } from "../service.js";
import { renderReportPdf, type PdfResult } from "./report.js";

export { NotFoundError as NotFound };
export const PDF_FORM_SETS = FORM_SETS;
export type PdfFormSet = FormSet;

/** PDF of a company's statements: period = "latest" | "all" | "YYYY". Throws NotFoundError. */
export async function companyPeriodPdf(edrpou: string, period: string, forms: FormSet = "main"): Promise<PdfResult & { forms: string[]; years: string[] }> {
  const company = await getCompanyRow(edrpou);
  if (!company) throw new NotFoundError(`No filings for ЄДРПОУ ${edrpou}`);
  const years = await resolvePeriod(edrpou, period, forms);
  const filings = await loadFilings(edrpou, years, forms);
  if (!filings.length) throw new NotFoundError(`No financial statements for ЄДРПОУ ${edrpou}${/^\d{4}$/.test(period) ? ` in ${period}` : ""}`);
  const pdf = await renderReportPdf(company, filings);
  return { ...pdf, forms: filings.map((f) => String(f.head.form_code)), years };
}

/** Kept for existing callers: one year. */
export function companyYearPdf(edrpou: string, year: string, forms: FormSet = "main") {
  return companyPeriodPdf(edrpou, year, forms);
}

/** PDF of one filing (any form, including superseded resubmissions). */
export async function filingPdf(filingId: number): Promise<PdfResult> {
  const f = await loadFiling(filingId);
  if (!f) throw new NotFoundError(`Filing ${filingId} not found`);
  const company = (await getCompanyRow(String(f.head.firm_edrpou))) ?? { edrpou: f.head.firm_edrpou, name: f.head.firm_name };
  const pdf = await renderReportPdf(company, [f]);
  return { ...pdf, filename: `finreport_${String(f.head.firm_edrpou)}_filing_${filingId}.pdf` };
}
