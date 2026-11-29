/**
 * PDF of a company's financial statements, laid out like the official blank forms
 * (НП(С)БО 1 / 25): header with codes, the form table with line codes and numbered columns,
 * section headings, indented sub-lines, bold totals, deductions in brackets, signatures.
 */
import { createRequire } from "node:module";
import { dirname } from "node:path";
import pdfmake from "pdfmake";
import { cellTag, DICTIONARIES, fill, rowName, str, type DictColumn, type DictRow, type FormDictionary } from "../dictionary.js";
import { isoDate } from "../forms.js";
import type { LoadedFiling } from "../reports.js";
import type { Row } from "../db.js";

const require = createRequire(import.meta.url);
const regular = require.resolve("pdfmake/fonts/Roboto/Roboto-Regular.ttf");
const fontDir = dirname(regular);
pdfmake.setFonts({
  Roboto: {
    normal: regular,
    bold: `${fontDir}/Roboto-Medium.ttf`,
    italics: `${fontDir}/Roboto-Italic.ttf`,
    bolditalics: `${fontDir}/Roboto-MediumItalic.ttf`,
  },
});
// Documents are built only from our own data: no network, no files except the fonts.
pdfmake.setUrlAccessPolicy(() => false);
pdfmake.setLocalAccessPolicy((p) => p.startsWith(fontDir));

const MONTHS = ["січня", "лютого", "березня", "квітня", "травня", "червня", "липня", "серпня", "вересня", "жовтня", "листопада", "грудня"];
const FAMILY_ORDER = ["001", "002", "003", "033", "040", "050", "060", "100", "110"];

/** "54153003" → "54 153 003", "1097.9" → "1 097,9" (no-break spaces; Roboto has no U+202F). */
export function formatAmount(v: string): string {
  const s = v.trim();
  const m = /^(-?)(\d+)(?:[.,](\d+))?$/.exec(s);
  if (!m) return s;
  const int = m[2]!.replace(/\B(?=(\d{3})+(?!\d))/g, "\u00a0");
  return `${m[1]}${int}${m[3] !== undefined ? `,${m[3]}` : ""}`;
}

function cellValue(raw: Record<string, unknown>, tag: string, negative: boolean): string {
  const v = raw[tag];
  if (v === null || v === undefined || v === "") return "";
  const s = formatAmount(String(v));
  // Deduction lines are printed in brackets. Filers disagree on the sign (most enter a positive
  // amount, some a negative one), so the bracketed amount is always the absolute value.
  if (!negative || /^-?0(,0+)?$/.test(s)) return s;
  return `(${s.replace(/^-/, "")})`;
}

function balanceDate(f: LoadedFiling): string {
  const d = isoDate(f.raw.my_date) ?? null;
  let y = String(f.head.period_year ?? "");
  let m = Number(f.head.period_month ?? 12);
  let day = new Date(Date.UTC(Number(y), m, 0)).getUTCDate();
  if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) {
    y = d.slice(0, 4);
    m = Number(d.slice(5, 7));
    day = Number(d.slice(8, 10));
  }
  return `${day} ${MONTHS[m - 1] ?? ""} ${y} р.`;
}

function periodText(f: LoadedFiling): string {
  const year = String(f.head.period_year ?? "");
  if (String(f.head.period_type) === "5" || String(f.head.period_month) === "12") return `${year} рік`;
  return String(f.head.rep_pernm ?? year);
}

function headerTable(company: Row, f: LoadedFiling, units: string): Record<string, unknown> {
  const staff = f.raw.n3 ?? f.raw.s_ch;
  const phone = /\d/.test(String(f.raw.firm_telorg ?? "")) ? `, тел. ${String(f.raw.firm_telorg)}` : "";
  const lab = (t: string) => ({ text: t, color: "#444" });
  const code = (t: unknown) => ({ text: t ? String(t) : "", alignment: "center", bold: true });
  return {
    table: {
      widths: [150, "*", 62, 100],
      body: [
        [lab("Підприємство"), { text: String(company.name ?? f.head.firm_name ?? ""), bold: true }, lab("за ЄДРПОУ"), code(company.edrpou)],
        [lab("Територія"), String(company.region ?? ""), lab("за КАТОТТГ"), code(company.katottg)],
        [lab("Організаційно-правова форма господарювання"), String(company.opf_name ?? ""), lab("за КОПФГ"), code(company.opf_code)],
        [lab("Вид економічної діяльності"), String(company.kved_name ?? ""), lab("за КВЕД"), code(company.kved_code)],
        [lab("Середня кількість працівників"), staff ? String(staff) : "", "", ""],
        [lab("Адреса, телефон"), `${String(company.address ?? "")}${phone}`, "", ""],
        [lab("Одиниця виміру"), units, "", ""],
      ],
    },
    layout: {
      hLineWidth: () => 0,
      vLineWidth: (i: number) => (i === 3 || i === 4 ? 0.5 : 0),
      paddingTop: () => 1.5,
      paddingBottom: () => 1.5,
    },
    fontSize: 8,
    margin: [0, 0, 0, 8],
  };
}

function formTable(dict: FormDictionary, rows: DictRow[], columns: DictColumn[], firstHeader: string, raw: Record<string, unknown>) {
  const nCols = columns.length;
  const head = [
    { text: firstHeader, bold: true, alignment: "center" },
    { text: "Код рядка", bold: true, alignment: "center" },
    ...columns.map((c) => ({ text: fill(c.name, dict, raw), bold: true, alignment: "center" })),
  ];
  const numbers = Array.from({ length: nCols + 2 }, (_, i) => ({ text: String(i + 1), alignment: "center", fontSize: 7, color: "#555" }));
  const body: unknown[][] = [head, numbers];
  for (const r of rows) {
    if (r.heading) {
      body.push([{ text: r.name, bold: true, alignment: "center", colSpan: nCols + 2 }, ...Array(nCols + 1).fill("")]);
      continue;
    }
    const code = r.code!;
    const cells = columns.map((c) => ({ text: cellValue(raw, cellTag(c, r), Boolean(r.negative || c.negative)), alignment: "right", noWrap: nCols <= 8 }));
    // Additional articles (НП(С)БО 1, додаток 3) are printed only when they carry a non-zero amount.
    if (r.additional && cells.every((c) => c.text === "" || /^-?0([.,]0+)?$/.test(c.text))) continue;
    body.push([
      { text: rowName(r, raw), bold: Boolean(r.total), margin: [(r.level ?? 0) * 10, 0, 0, 0] },
      { text: code, alignment: "center", bold: Boolean(r.total) },
      ...cells.map((c) => ({ ...c, bold: Boolean(r.total) })),
    ]);
  }
  // Portrait A4 leaves ~529 pt, landscape ~776 pt; very wide tables (notes: up to 17 value
  // columns) get a fixed name column and small type.
  // Widths exclude cell padding (left + right), which is 2+2 pt for wide tables and 4+4 pt otherwise:
  // 16 value columns: 105 + 22 + 16×32 + 18×4 = 711 pt of the 776 available in landscape.
  const tight = nCols > 10;
  const valueWidth = tight ? 32 : nCols > 6 ? 44 : nCols > 4 ? 58 : nCols > 2 ? 70 : 92;
  const nameWidth = tight ? 105 : "*";
  const pad = tight ? 2 : 4;
  return {
    table: { headerRows: 2, widths: [nameWidth, tight ? 22 : 34, ...Array(nCols).fill(valueWidth)], body, dontBreakRows: true },
    layout: {
      hLineWidth: () => 0.5, vLineWidth: () => 0.5, hLineColor: () => "#888", vLineColor: () => "#888",
      paddingTop: () => 1.5, paddingBottom: () => 1.5, paddingLeft: () => pad, paddingRight: () => pad,
    },
    fontSize: nCols > 10 ? 5.5 : nCols > 4 ? 7 : 8,
    margin: [0, 0, 0, 10],
  };
}

function formBlock(company: Row, f: LoadedFiling, first: boolean): unknown[] {
  const dict = DICTIONARIES.get(f.family.sub);
  if (!dict) return [];
  const notes = dict.family === "050" || dict.family === "060";
  // Notes: print only sections with at least one value.
  const sections = notes ? dict.sections.filter((sec) => sec.rows.some((r) => r.code && (sec.columns ?? dict.columns).some((c) => str(f.raw[cellTag(c, r)]) !== null))) : dict.sections;
  if (!sections.length) return [];
  const wide = Math.max(...sections.map((s) => (s.columns ?? dict.columns).length)) > 4;
  const out: unknown[] = [];
  const units = f.family.sub === "100" || f.family.sub === "110" ? "тис. грн з одним десятковим знаком" : "тис. грн без десяткового знака";
  const breakOpts = first ? {} : { pageBreak: "before" };
  out.push({ text: "", ...breakOpts, pageOrientation: wide ? "landscape" : "portrait" });
  if (first || f.family.sub === "001" || f.family.sub === "100" || f.family.sub === "110") {
    out.push(headerTable(company, f, units));
  } else {
    out.push({
      columns: [
        { text: [{ text: "Підприємство  ", color: "#444" }, { text: String(company.name ?? ""), bold: true }], width: "*" },
        { text: [{ text: "за ЄДРПОУ  ", color: "#444" }, { text: String(company.edrpou ?? ""), bold: true }], width: "auto" },
      ],
      fontSize: 8,
      margin: [0, 0, 0, 8],
    });
  }
  if (f.head.fund_code) out.push({ text: `Фонд: ${String(f.head.fund_name ?? "")} (код ${String(f.head.fund_code)})`, fontSize: 8, margin: [0, 0, 0, 6] });

  const sectionsByForm = new Map<string, { title: string; columns: DictColumn[]; rows: DictRow[]; firstHeader: string }[]>();
  for (const sec of sections) {
    // "1. Баланс (Форма № 1-м): Актив" → form part "1. Баланс (Форма № 1-м)", table header "Актив"
    const m = /^(.*\)):\s*(.+)$/.exec(sec.title);
    const part = m ? m[1]! : sec.title.startsWith("2.") ? sec.title : dict.form;
    const firstHeader = m ? m[2]! : dict.family === "001" ? sec.title : notes ? "Найменування показника" : "Стаття";
    const list = sectionsByForm.get(part) ?? [];
    list.push({ title: sec.title, columns: sec.columns ?? dict.columns, rows: sec.rows, firstHeader });
    sectionsByForm.set(part, list);
  }

  for (const [part, secs] of sectionsByForm) {
    const isBalance = dict.period_label === "на" && !part.startsWith("2.");
    const formTitle = part === dict.form ? dict.title : part.replace(/^\d\.\s*/, "").replace(/\s*\(Форма[^)]*\)/, "");
    const formNo = part === dict.form ? dict.form : (/\((Форма[^)]*)\)/.exec(part)?.[1] ?? dict.form);
    const dkud = dict.dkud.includes("/") ? dict.dkud.split("/")[part.startsWith("2.") ? 1 : 0]!.trim() : dict.dkud;
    out.push({
      columns: [
        { text: [{ text: formTitle, bold: true, fontSize: 11 }, `\n${isBalance ? `на ${balanceDate(f)}` : `за ${periodText(f)}`}`], width: "*" },
        { text: `${formNo}\nКод за ДКУД ${dkud}`, alignment: "right", fontSize: 8, width: "auto" },
      ],
      margin: [0, 2, 0, 6],
    });
    for (const sec of secs) {
      if ((dict.family === "002" || notes) && sec.title) out.push({ text: fill(sec.title, dict, f.raw), bold: true, fontSize: 9, margin: [0, 2, 0, 4] });
      out.push(formTable(dict, sec.rows, sec.columns, sec.firstHeader, f.raw));
    }
  }

  out.push({
    table: {
      widths: [110, "*"],
      body: [
        [{ text: "Керівник", color: "#444" }, String(f.head.firm_ruk ?? "")],
        [{ text: "Головний бухгалтер", color: "#444" }, String(f.head.firm_buh ?? "")],
      ],
    },
    layout: "noBorders",
    fontSize: 8,
    margin: [0, 6, 0, 0],
  });
  return out;
}

export interface PdfResult {
  buffer: Buffer;
  filename: string;
}

/** Render the given filings (one company, one or more years) into a single PDF: newest year first, forms in standard order. */
export async function renderReportPdf(company: Row, filings: LoadedFiling[]): Promise<PdfResult> {
  const sorted = [...filings].sort(
    (a, b) =>
      String(b.head.period_year ?? "").localeCompare(String(a.head.period_year ?? "")) ||
      String(a.head.fund_code ?? "").localeCompare(String(b.head.fund_code ?? "")) ||
      FAMILY_ORDER.indexOf(a.family.sub) - FAMILY_ORDER.indexOf(b.family.sub),
  );
  const content: unknown[] = [];
  sorted.forEach((f, i) => content.push(...formBlock(company, f, i === 0)));
  const years = [...new Set(sorted.map((f) => String(f.head.period_year ?? "")))].sort();
  const year = years.length > 1 ? `${years[0]}-${years[years.length - 1]}` : (years[0] ?? "");
  const filed = [...new Set(sorted.map((f) => isoDate(f.head.d_fill)).filter(Boolean))].join(", ");
  const doc = {
    info: {
      title: `Фінансова звітність ${String(company.name ?? company.edrpou)} за ${year} ${years.length > 1 ? "роки" : "рік"}`,
      author: "Державна податкова служба України (відкриті дані, data.gov.ua)",
      subject: `ЄДРПОУ ${String(company.edrpou)}`,
      creator: "data.gov.ua — Фінансова звітність підприємств (річна)",
      producer: "data.gov.ua",
    },
    pageSize: "A4",
    pageMargins: [36, 30, 30, 40],
    defaultStyle: { font: "Roboto", fontSize: 8, lineHeight: 1.1 },
    content,
    footer: (page: number, pages: number) => ({
      columns: [
        {
          // Source attribution only: the document names the open-data origin, not the service that rendered it.
          text: `Джерело: відкриті дані ДПС України, data.gov.ua — набір «Фінансова звітність підприємств (річна)». Подано до ДПС: ${filed}. Дані наведено як подані.`,
          fontSize: 6.5,
          color: "#777",
        },
        { text: `${page} / ${pages}`, alignment: "right", fontSize: 7, color: "#777", width: 40 },
      ],
      margin: [36, 12, 30, 0],
    }),
  };
  const buffer = await pdfmake.createPdf(doc).getBuffer();
  return { buffer, filename: `fin_zvit_${String(company.edrpou)}_${year}.pdf` };
}
