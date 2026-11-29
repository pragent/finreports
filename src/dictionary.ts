/**
 * Line dictionaries of the report forms (data/forms/<family>.json, built by
 * tools/forms/build_dictionaries.py from НП(С)БО 1 / 25 and ДПС's field descriptions).
 * Turns raw lineitems columns (a1300, b1300, a3195_3, ...) into labelled report lines.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface DictColumn {
  col: string;
  /** DB column template, e.g. "a{code}" or "b{code}_3" */
  tag: string;
  name: string;
}

export interface DictRow {
  code?: string;
  name: string;
  full_name?: string;
  level?: number;
  heading?: boolean;
  total?: boolean;
  negative?: boolean;
  additional?: boolean;
}

export interface DictSection {
  title: string;
  columns?: DictColumn[];
  rows: DictRow[];
}

export interface FormDictionary {
  family: string;
  table: string;
  form: string;
  dkud: string;
  title: string;
  period_label: string;
  source: string;
  columns: DictColumn[];
  header_fields?: Record<string, string>;
  sections: DictSection[];
}

const dir = resolve(import.meta.dirname, "..", "data", "forms");

export const DICTIONARIES: Map<string, FormDictionary> = new Map(
  readdirSync(dir)
    .filter((f) => /^\d{3}\.json$/.test(f))
    .map((f) => {
      const d = JSON.parse(readFileSync(resolve(dir, f), "utf8")) as FormDictionary;
      return [d.family, d] as const;
    }),
);

export interface LabeledLine {
  code: string;
  name: string;
  full_name?: string;
  level: number;
  total?: true;
  /** shown in brackets on the official form (a deduction) */
  negative?: true;
  /** column number → value as reported */
  values: Record<string, string>;
}

export interface LabeledSection {
  title: string;
  /** column number → column name */
  columns: Record<string, string>;
  lines: LabeledLine[];
}

export interface LabeledReport {
  form: string;
  title: string;
  dkud: string;
  source: string;
  sections: LabeledSection[];
  /** raw columns the dictionary does not describe (should be empty) */
  unlabeled: Record<string, unknown>;
}

function str(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  return String(v);
}

export interface LabelOptions {
  /** every line of the form, even with no values (for rendering the full blank, e.g. PDF) */
  includeEmpty?: boolean;
  /** keep lines whose every reported value is zero (dropped by default to keep answers short) */
  includeZero?: boolean;
}

const isZero = (v: string) => /^-?0+([.,]0*)?$/.test(v.trim());

/** Label one filing's raw values. */
export function labelFiling(family: string, raw: Record<string, unknown>, opts: LabelOptions = {}): LabeledReport | null {
  const { includeEmpty = false, includeZero = includeEmpty } = opts;
  const dict = DICTIONARIES.get(family);
  if (!dict) return null;
  const used = new Set<string>(["id", "filing_id", "extra_fields", ...Object.keys(dict.header_fields ?? {})]);
  const sections: LabeledSection[] = [];
  for (const sec of dict.sections) {
    const cols = sec.columns ?? dict.columns;
    const lines: LabeledLine[] = [];
    for (const row of sec.rows) {
      if (!row.code) continue;
      const values: Record<string, string> = {};
      for (const c of cols) {
        const key = c.tag.replace("{code}", row.code);
        used.add(key);
        const v = str(raw[key]);
        if (v !== null) values[c.col] = v;
      }
      const vals = Object.values(values);
      if (!includeEmpty && vals.length === 0) continue;
      if (!includeZero && vals.length > 0 && vals.every(isZero)) continue;
      const line: LabeledLine = { code: row.code, name: row.name, level: row.level ?? 0, values };
      if (row.full_name) line.full_name = row.full_name;
      if (row.total) line.total = true;
      if (row.negative) line.negative = true;
      lines.push(line);
    }
    if (lines.length || includeEmpty) {
      sections.push({ title: sec.title, columns: Object.fromEntries(cols.map((c) => [c.col, c.name])), lines });
    }
  }
  const unlabeled: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) if (!used.has(k) && v !== null) unlabeled[k] = v;
  return { form: dict.form, title: dict.title, dkud: dict.dkud, source: dict.source, sections, unlabeled };
}

/** Value of one line/column from raw lineitems, as a number (null if absent or not numeric). */
export function numberAt(family: string, raw: Record<string, unknown>, code: string, col: string): number | null {
  const dict = DICTIONARIES.get(family);
  if (!dict) return null;
  const sec = dict.sections.find((s) => s.rows.some((r) => r.code === code));
  const column = (sec?.columns ?? dict.columns).find((c) => c.col === col);
  if (!column) return null;
  const v = str(raw[column.tag.replace("{code}", code)]);
  if (v === null) return null;
  const n = Number(v.replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}
