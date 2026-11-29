/**
 * Batched loading of parsed filings into `filings` + `lineitems_<family>`.
 * Identity is filings.content_hash (sha256 of the raw XML): re-exported filings are skipped
 * with ON CONFLICT DO NOTHING, and their line items are not inserted again.
 */
import type pg from "pg";
import { familyOf, type FormFamily } from "../forms.js";
import { HEAD_FIELDS, type ParsedFiling } from "./parse.js";

export const FILING_COLS = [
  "form_code", "source_filename", "content_hash",
  ...HEAD_FIELDS.map((h) => h.toLowerCase()),
  "firm_name", "firm_edrpou", "firm_ruk", "firm_buh", "firm_kvedcd", "firm_kvednm",
  "firm_adr", "firm_opfcd", "firm_opfnm", "firm_terr", "rep_pernm", "katottg",
  "fund_code", "fund_name",
];

const MAX_PARAMS = 60_000;

/** INSERT ... VALUES ($1,..),(..) in chunks under the Postgres parameter limit. */
async function insertRows<T = unknown>(
  db: pg.ClientBase,
  table: string,
  cols: string[],
  rows: unknown[][],
  suffix = "",
): Promise<T[]> {
  const out: T[] = [];
  const per = Math.max(1, Math.floor(MAX_PARAMS / cols.length));
  for (let i = 0; i < rows.length; i += per) {
    const chunk = rows.slice(i, i + per);
    const params: unknown[] = [];
    const values = chunk.map((r) => `(${r.map((v) => { params.push(v); return `$${params.length}`; }).join(",")})`);
    const res = await db.query(`INSERT INTO ${table} (${cols.join(",")}) VALUES ${values.join(",")} ${suffix}`, params);
    out.push(...(res.rows as T[]));
  }
  return out;
}

const NUMERIC = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;

export interface FormLoadStats {
  form_code: string;
  files: number;
  inserted: number;
  duplicates: number;
  errors: number;
}

export class FormLoader {
  readonly family: FormFamily;
  private wideCols: string[] = [];
  private buf: { parsed: ParsedFiling; source: string }[] = [];
  readonly stats: FormLoadStats;

  private constructor(private db: pg.ClientBase, readonly formCode: string, family: FormFamily, private batchSize: number) {
    this.family = family;
    this.stats = { form_code: formCode, files: 0, inserted: 0, duplicates: 0, errors: 0 };
  }

  static async create(db: pg.ClientBase, formCode: string, batchSize = 2000): Promise<FormLoader> {
    const family = familyOf(formCode);
    if (!family) throw new Error(`unknown form family for ${formCode}`);
    const loader = new FormLoader(db, formCode, family, batchSize);
    if (family.storage === "wide") {
      const res = await db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1 AND column_name NOT IN ('id', 'filing_id', 'extra_fields')
          ORDER BY column_name`,
        [family.table],
      );
      loader.wideCols = res.rows.map((r) => r.column_name);
    }
    return loader;
  }

  async add(parsed: ParsedFiling, source: string): Promise<void> {
    this.stats.files++;
    this.buf.push({ parsed, source });
    if (this.buf.length >= this.batchSize) await this.flush();
  }

  error(): void {
    this.stats.files++;
    this.stats.errors++;
  }

  /** Insert the buffered filings in one transaction. */
  async flush(): Promise<void> {
    if (!this.buf.length) return;
    const batch = this.buf;
    this.buf = [];
    // The same XML can appear twice inside one export: keep the first.
    const unique = new Map(batch.map((b) => [b.parsed.content_hash, b] as const));
    this.stats.duplicates += batch.length - unique.size;
    await this.db.query("BEGIN");
    try {
      const filingRows = [...unique.values()].map(({ parsed, source }) =>
        FILING_COLS.map((c) =>
          c === "form_code" ? this.formCode : c === "source_filename" ? source : c === "content_hash" ? parsed.content_hash : (parsed.filing[c] ?? null),
        ),
      );
      const inserted = await insertRows<{ filing_id: string; content_hash: string }>(
        this.db, "filings", FILING_COLS, filingRows, "ON CONFLICT (content_hash) DO NOTHING RETURNING filing_id, content_hash",
      );
      const idByHash = new Map(inserted.map((r) => [r.content_hash, r.filing_id]));
      this.stats.inserted += inserted.length;
      this.stats.duplicates += unique.size - inserted.length;

      if (this.family.storage === "eav") {
        const rows: unknown[][] = [];
        for (const { parsed } of unique.values()) {
          const fid = idByHash.get(parsed.content_hash);
          if (fid === undefined) continue;
          for (const [tag, val] of parsed.lines) {
            if (val === null) continue;
            rows.push([fid, tag, val, NUMERIC.test(val) ? val.trim() : null]);
          }
        }
        if (rows.length) await insertRows(this.db, this.family.table, ["filing_id", "tag", "value_text", "value_num"], rows);
      } else {
        const wide = new Set(this.wideCols);
        const rows: unknown[][] = [];
        for (const { parsed } of unique.values()) {
          const fid = idByHash.get(parsed.content_hash);
          if (fid === undefined) continue;
          const known: Record<string, string | null> = {};
          const extra: Record<string, string> = {};
          for (const [tag, val] of parsed.lines) {
            const key = tag.toLowerCase();
            if (wide.has(key)) known[key] = val;
            else if (val !== null) extra[tag] = val;
          }
          rows.push([fid, ...this.wideCols.map((c) => known[c] ?? null), Object.keys(extra).length ? JSON.stringify(extra) : null]);
        }
        if (rows.length) await insertRows(this.db, this.family.table, ["filing_id", ...this.wideCols, "extra_fields"], rows);
      }
      await this.db.query("COMMIT");
    } catch (err) {
      await this.db.query("ROLLBACK").catch(() => {});
      throw err;
    }
  }
}

/**
 * Recompute filings.is_latest: one authoritative filing per company + form family + period
 * (+ fund). The newest filing date wins (d_fill is DDMMYYYY text, so it is converted to a date
 * — ordering the raw text would rank 31 January above 15 March); ties go to the higher
 * document counter, then to the later import.
 */
export async function refreshIsLatest(db: pg.ClientBase): Promise<number> {
  const res = await db.query(`
    WITH ranked AS (
      SELECT filing_id,
             row_number() OVER (
               PARTITION BY firm_edrpou, substr(form_code, 4, 3), period_year, period_month, coalesce(fund_code, '')
               ORDER BY CASE WHEN d_fill ~ '^\\d{8}$' THEN to_date(d_fill, 'DDMMYYYY') END DESC NULLS LAST,
                        CASE WHEN c_doc_cnt ~ '^\\d+$' THEN c_doc_cnt::int END DESC NULLS LAST,
                        filing_id DESC
             ) AS rn
      FROM filings
    )
    UPDATE filings f SET is_latest = (r.rn = 1)
      FROM ranked r
     WHERE r.filing_id = f.filing_id AND f.is_latest IS DISTINCT FROM (r.rn = 1)`);
  return res.rowCount ?? 0;
}
