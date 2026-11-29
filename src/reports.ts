/** Loading filings with their figures, and derived reports/metrics. Shared by MCP tools and PDF. */
import { readOnly, type Row } from "./db.js";
import { familyOf, isoDate, type FormFamily } from "./forms.js";
import { labelFiling, numberAt, type LabeledReport, type LabelOptions } from "./dictionary.js";

export const FILING_HEAD_COLUMNS = `filing_id, form_code, firm_edrpou, firm_name, firm_opfcd, firm_opfnm, firm_kvedcd, firm_kvednm,
  firm_adr, firm_terr, katottg, period_year, period_month, period_type, rep_pernm, d_fill, fund_code, fund_name, is_latest,
  firm_ruk, firm_buh`;

export interface LoadedFiling {
  head: Row;
  family: FormFamily;
  /** raw figures: lowercase column/tag → value (nulls dropped; extra_fields flattened) */
  raw: Record<string, unknown>;
}

export function headOut(r: Row): Row {
  const fam = familyOf(String(r.form_code ?? ""));
  return { ...r, d_fill: isoDate(r.d_fill), form_name: fam?.name ?? null };
}

async function loadRaw(fam: FormFamily, filingId: number): Promise<Record<string, unknown>> {
  const raw: Record<string, unknown> = {};
  if (fam.storage === "eav") {
    const res = await readOnly(`SELECT tag, value_text, value_num FROM ${fam.table} WHERE filing_id = $1 ORDER BY tag`, [filingId]);
    for (const r of res.rows) raw[String(r.tag).toLowerCase()] = r.value_text ?? r.value_num; // as reported
    return raw;
  }
  const res = await readOnly(`SELECT * FROM ${fam.table} WHERE filing_id = $1`, [filingId]);
  for (const [k, v] of Object.entries(res.rows[0] ?? {})) {
    if (k === "id" || k === "filing_id" || v === null) continue;
    if (k === "extra_fields" && typeof v === "object") {
      for (const [ek, ev] of Object.entries(v as Record<string, unknown>)) if (ev !== null) raw[ek.toLowerCase()] = ev;
      continue;
    }
    raw[k] = v;
  }
  return raw;
}

export async function loadFiling(filingId: number): Promise<LoadedFiling | null> {
  const head = (await readOnly(`SELECT ${FILING_HEAD_COLUMNS} FROM filings WHERE filing_id = $1`, [filingId])).rows[0];
  if (!head) return null;
  const family = familyOf(String(head.form_code));
  if (!family) return null;
  return { head, family, raw: await loadRaw(family, filingId) };
}

/** Authoritative filings of a company for one year (all forms, all funds). */
export async function loadYear(edrpou: string, year: string): Promise<LoadedFiling[]> {
  const heads = await readOnly(
    `SELECT ${FILING_HEAD_COLUMNS} FROM filings
      WHERE firm_edrpou = $1 AND period_year = $2 AND is_latest
      ORDER BY fund_code NULLS FIRST, form_code`,
    [edrpou, year],
  );
  const out: LoadedFiling[] = [];
  for (const head of heads.rows) {
    const family = familyOf(String(head.form_code));
    if (family) out.push({ head, family, raw: await loadRaw(family, Number(head.filing_id)) });
  }
  return out;
}

export function labeled(f: LoadedFiling, opts: LabelOptions = {}): LabeledReport | null {
  return labelFiling(f.family.sub, f.raw, opts);
}

export interface YearMetrics {
  year: string;
  fund_code: string | null;
  fund_name: string | null;
  basis: string;
  units: string;
  revenue: number | null;
  revenue_prev_year: number | null;
  net_profit: number | null;
  total_assets_start: number | null;
  total_assets_end: number | null;
  equity_end: number | null;
  filing_ids: number[];
}

const net = (profit: number | null, loss: number | null): number | null =>
  profit === null && loss === null ? null : (profit ?? 0) - (loss ?? 0);

/**
 * Key figures per reporting year from whichever balance + income statement the company filed:
 * full Forms 1+2, small-company 1-м/2-м, or micro 1-мс/2-мс. In full Form 2 profit (2350) and
 * loss (2355) are separate positive lines; in the simplified forms 2350 is signed.
 */
export async function yearMetrics(edrpou: string, years?: string[]): Promise<YearMetrics[]> {
  const heads = await readOnly(
    `SELECT filing_id, form_code, period_year, fund_code, fund_name FROM filings
      WHERE firm_edrpou = $1 AND is_latest AND substr(form_code, 4, 3) IN ('001', '002', '100', '110')
        ${years?.length ? "AND period_year = ANY($2)" : ""}
      ORDER BY period_year DESC, fund_code NULLS FIRST`,
    years?.length ? [edrpou, years] : [edrpou],
  );
  const groups = new Map<string, Row[]>();
  for (const h of heads.rows) {
    const key = `${h.period_year}|${h.fund_code ?? ""}`;
    groups.set(key, [...(groups.get(key) ?? []), h]);
  }
  const out: YearMetrics[] = [];
  for (const rows of groups.values()) {
    const bySub = new Map(rows.map((r) => [String(r.form_code).slice(3, 6), r]));
    const first = rows[0]!;
    const base = {
      year: String(first.period_year),
      fund_code: (first.fund_code as string | null) ?? null,
      fund_name: (first.fund_name as string | null) ?? null,
    };
    const raw = async (sub: string) => {
      const h = bySub.get(sub)!;
      return loadRaw(familyOf(String(h.form_code))!, Number(h.filing_id));
    };
    if (bySub.has("001") || bySub.has("002")) {
      const f1 = bySub.has("001") ? await raw("001") : {};
      const f2 = bySub.has("002") ? await raw("002") : {};
      out.push({
        ...base,
        basis: "Форми № 1 і № 2 (НП(С)БО 1)",
        units: "тис. грн",
        revenue: numberAt("002", f2, "2000", "3"),
        revenue_prev_year: numberAt("002", f2, "2000", "4"),
        net_profit: net(numberAt("002", f2, "2350", "3"), numberAt("002", f2, "2355", "3")),
        total_assets_start: numberAt("001", f1, "1300", "3"),
        total_assets_end: numberAt("001", f1, "1300", "4"),
        equity_end: numberAt("001", f1, "1495", "4"),
        filing_ids: ["001", "002"].filter((s) => bySub.has(s)).map((s) => Number(bySub.get(s)!.filing_id)),
      });
    } else {
      const sub = bySub.has("100") ? "100" : "110";
      const f = await raw(sub);
      out.push({
        ...base,
        basis: sub === "100" ? "Форми № 1-м і № 2-м (НП(С)БО 25)" : "Форми № 1-мс і № 2-мс (НП(С)БО 25)",
        units: "тис. грн",
        revenue: numberAt(sub, f, "2000", "3"),
        revenue_prev_year: numberAt(sub, f, "2000", "4"),
        net_profit: numberAt(sub, f, "2350", "3"),
        total_assets_start: numberAt(sub, f, "1300", "3"),
        total_assets_end: numberAt(sub, f, "1300", "4"),
        equity_end: numberAt(sub, f, "1495", "4"),
        filing_ids: [Number(bySub.get(sub)!.filing_id)],
      });
    }
  }
  return out;
}
