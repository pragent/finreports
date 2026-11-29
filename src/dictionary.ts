/**
 * Line dictionaries of the report forms (data/forms/<family>.json, built by
 * tools/forms/build_dictionaries.py from НП(С)БО 1 / 25 and ДПС's field descriptions, and
 * tools/forms/build_notes_5_6.py for the notes, forms 5 and 6).
 * Turns raw lineitems columns / tags (a1300, b1300, a3195_3, b01, n2, ...) into labelled lines.
 *
 * Cell tag = column.tag with "{code}" → line code and "{key}" → row.key (or the code).
 * Names may contain {tag} placeholders filled from the filing itself (e.g. segment names
 * {s1}…{s18} on form 6), with placeholder_defaults when the filing leaves them empty; a row
 * with name_tag takes its name from that tag (lines the company names itself).
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface DictColumn {
  col: string;
  /** DB column / tag template, e.g. "a{code}", "b{code}_3", "c{key}" */
  tag: string;
  name: string;
  /** values of this column are shown in brackets on the form (deductions) */
  negative?: boolean;
}

export interface DictRow {
  code?: string;
  /** tag key when it differs from the code (form 5: row 010 → "01") */
  key?: string;
  name: string;
  /** tag holding the name the company gave this line */
  name_tag?: string;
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
  placeholder_defaults?: Record<string, string>;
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

export function str(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  const s = String(v);
  return s.trim() === "" ? null : s;
}

/** DB column / tag of one cell. */
export function cellTag(column: DictColumn, row: DictRow): string {
  return column.tag.replace("{code}", row.code ?? "").replace("{key}", row.key ?? row.code ?? "");
}

/** Fill {tag} placeholders from the filing. */
export function fill(text: string, dict: FormDictionary, raw: Record<string, unknown>): string {
  return text.replace(/\{([a-z0-9_]+)\}/g, (_, tag: string) => str(raw[tag])?.trim() ?? dict.placeholder_defaults?.[tag] ?? "…");
}

/** Line name as on the form: the company's own name for name_tag lines, else the dictionary's. */
export function rowName(row: DictRow, raw: Record<string, unknown>): string {
  return (row.name_tag ? str(raw[row.name_tag])?.trim() : null) ?? row.name;
}

/** Every tag a dictionary uses for something other than a value cell. */
function nonCellTags(dict: FormDictionary): Set<string> {
  const tags = new Set<string>(["id", "filing_id", "extra_fields", ...Object.keys(dict.header_fields ?? {}), ...Object.keys(dict.placeholder_defaults ?? {})]);
  for (const sec of dict.sections) for (const r of sec.rows) if (r.name_tag) tags.add(r.name_tag);
  return tags;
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
  const used = nonCellTags(dict);
  const sections: LabeledSection[] = [];
  for (const sec of dict.sections) {
    const cols = sec.columns ?? dict.columns;
    const lines: LabeledLine[] = [];
    for (const row of sec.rows) {
      if (!row.code) continue;
      const values: Record<string, string> = {};
      for (const c of cols) {
        const key = cellTag(c, row);
        used.add(key);
        const v = str(raw[key]);
        if (v !== null) values[c.col] = v;
      }
      const vals = Object.values(values);
      if (!includeEmpty && vals.length === 0) continue;
      if (!includeZero && vals.length > 0 && vals.every(isZero)) continue;
      const line: LabeledLine = { code: row.code, name: rowName(row, raw), level: row.level ?? 0, values };
      if (row.full_name) line.full_name = row.full_name;
      if (row.total) line.total = true;
      if (row.negative) line.negative = true;
      lines.push(line);
    }
    if (lines.length || includeEmpty) {
      sections.push({
        title: fill(sec.title, dict, raw),
        columns: Object.fromEntries(cols.map((c) => [c.col, fill(c.name, dict, raw)])),
        lines,
      });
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
  const row = sec?.rows.find((r) => r.code === code);
  const column = (sec?.columns ?? dict.columns).find((c) => c.col === col);
  if (!column || !row) return null;
  const v = str(raw[cellTag(column, row)]);
  if (v === null) return null;
  const n = Number(v.replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}
