/**
 * Report form families in the ДПС dataset.
 *
 * `filings.form_code` is the exact upper-case form code with version, e.g. `S0100115`
 * (Balance, version 15) or `S0100114` (the previous version). Line items of every version
 * of a family land in one table named after the current version, so routing goes by the
 * family code `C_DOC_SUB` = characters 4..6 of the form code (`S01 001 15` → `001`).
 */
export interface FormFamily {
  /** C_DOC_SUB, e.g. "001" */
  sub: string;
  /** current form code whose name the lineitems table carries, lowercase */
  tableForm: string;
  table: string;
  name: string;
  /** "wide": one column per line code; "eav": (filing_id, tag, value_text, value_num) rows */
  storage: "wide" | "eav";
}

function family(sub: string, tableForm: string, storage: "wide" | "eav", name: string): FormFamily {
  return { sub, tableForm, table: `lineitems_${tableForm}`, storage, name };
}

export const FORM_FAMILIES: FormFamily[] = [
  family("001", "s0100115", "wide", "Форма №1 «Баланс (Звіт про фінансовий стан)»"),
  family("002", "s0100215", "wide", "Форма №2 «Звіт про фінансові результати (Звіт про сукупний дохід)»"),
  family("003", "s0100311", "wide", "Форма №3 «Звіт про рух грошових коштів (за прямим методом)»"),
  family("033", "s0103355", "wide", "Форма №3-н «Звіт про рух грошових коштів (за непрямим методом)»"),
  family("040", "s0104010", "wide", "Форма №4 «Звіт про власний капітал»"),
  family("050", "s0105009", "eav", "Форма №5 «Примітки до річної фінансової звітності»"),
  family("060", "s0106007", "eav", "Форма №6 «Додаток до приміток до річної фінансової звітності»"),
  family("100", "s0110014", "wide", "Фінансова звітність малого підприємства (форми №1-м, №2-м)"),
  family("110", "s0111007", "wide", "Фінансова звітність мікропідприємства (форми №1-мс, №2-мс)"),
];

const BY_SUB = new Map(FORM_FAMILIES.map((f) => [f.sub, f]));

/** Family for any version of a form code (`S0100114`, `s0100115`, ...). */
export function familyOf(formCode: string): FormFamily | undefined {
  const code = formCode.trim().toUpperCase();
  if (!/^S\d{7}$/.test(code)) return undefined;
  return BY_SUB.get(code.slice(3, 6));
}

export const LINEITEM_TABLES = FORM_FAMILIES.map((f) => f.table);
export const PUBLIC_TABLES = ["companies", "filings", "source_resources", ...LINEITEM_TABLES];

/** filings.d_fill is DDMMYYYY text; return ISO date or the raw value if it doesn't parse. */
export function isoDate(dFill: unknown): string | null {
  if (typeof dFill !== "string" || !dFill) return null;
  const m = /^(\d{2})(\d{2})(\d{4})$/.exec(dFill);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : dFill;
}
