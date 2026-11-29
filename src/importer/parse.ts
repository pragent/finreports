/**
 * Parsing one ДПС filing XML (DECLAR / DECLARHEAD / DECLARBODY) into the shape stored in
 * `filings` + `lineitems_*`. Mirrors the original Python importer (fin_import_lib.py) so both
 * produce identical rows: same content hash, values kept verbatim (no trimming), xsi:nil → null,
 * a repeated tag keeps its last value.
 */
import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";

export const HEAD_FIELDS = [
  "TIN", "C_DOC", "C_DOC_SUB", "C_DOC_VER", "C_DOC_TYPE", "C_DOC_CNT",
  "C_REG", "C_RAJ", "PERIOD_MONTH", "PERIOD_TYPE", "PERIOD_YEAR", "D_FILL", "SOFTWARE",
] as const;

const COMMON_BODY: Record<string, string> = {
  FIRM_NAME: "firm_name",
  FIRM_EDRPOU: "firm_edrpou",
  FIRM_RUK: "firm_ruk",
  FIRM_BUH: "firm_buh",
  FIRM_KVED: "firm_kvedcd",
  FIRM_KVEDNM: "firm_kvednm",
  FIRM_ADR: "firm_adr",
  FIRM_OPFCD: "firm_opfcd",
  FIRM_OPFNM: "firm_opfnm",
  FIRM_TERR: "firm_terr",
  REP_PERNM: "rep_pernm",
  KATOTTG: "katottg",
};
// Also skipped from line items (present in some forms, not stored).
const SKIP_BODY = new Set([...Object.keys(COMMON_BODY), "OBL", "RAY"]);

// КУА fund reports: "... (ЗНВПІФ "Назва фонду" 2331234)" → fund code + name
const KUA_RE = /\((?:ЗНВПІФ|ЗНВКІФ|ВНВПІФ|ВНВКІФ|ПНВПІФ|ПНВКІФ)\s*"([^"]+)"\s*([A-ZА-Я0-9]+)\)/u;

export function parseFund(firmName: string | null): { fund_code: string | null; fund_name: string | null } {
  const m = firmName ? KUA_RE.exec(firmName) : null;
  return m ? { fund_code: m[2]!, fund_name: m[1]! } : { fund_code: null, fund_name: null };
}

export interface ParsedFiling {
  content_hash: string;
  /** filings columns (lowercase), without form_code / source_filename */
  filing: Record<string, string | null>;
  /** body tags in document order (original case) → value; null for xsi:nil or empty */
  lines: Map<string, string | null>;
}

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: "",
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: true,
  htmlEntities: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

type Node = Record<string, unknown> & { ":@"?: Record<string, string> };

function tagOf(n: Node): string | null {
  for (const k of Object.keys(n)) if (k !== ":@") return k;
  return null;
}

function children(n: Node, tag: string): Node[] {
  const v = n[tag];
  return Array.isArray(v) ? (v as Node[]) : [];
}

/** Text of a leaf element like ElementTree's `.text`: null when nil or empty. */
function textOf(n: Node, tag: string): string | null {
  const attrs = n[":@"];
  if (attrs && (attrs["xsi:nil"] === "true" || attrs["nil"] === "true")) return null;
  let text = "";
  for (const c of children(n, tag)) {
    if ("#text" in c) text += String(c["#text"]);
    else break; // ElementTree .text stops at the first child element
  }
  return text === "" ? null : text;
}

const ENCODING_DECL = /encoding="[^"]*"/;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export function parseFiling(raw: Buffer): ParsedFiling {
  const content_hash = createHash("sha256").update(raw).digest("hex");
  // Some filings declare windows-1251 while the bytes are UTF-8; like the Python importer,
  // always decode as UTF-8 (invalid bytes → error, the file is reported and skipped).
  const xml = utf8.decode(raw).replace(ENCODING_DECL, 'encoding="UTF-8"');
  const doc = parser.parse(xml) as Node[];
  const root = doc.find((n) => tagOf(n) === "DECLAR");
  if (!root) throw new Error("missing DECLAR root");
  const parts = children(root, "DECLAR");
  const head = parts.find((n) => tagOf(n) === "DECLARHEAD");
  const body = parts.find((n) => tagOf(n) === "DECLARBODY");
  if (!head || !body) throw new Error("missing DECLARHEAD/DECLARBODY");

  const filing: Record<string, string | null> = {};
  const headNodes = children(head, "DECLARHEAD");
  for (const f of HEAD_FIELDS) {
    const n = headNodes.find((x) => tagOf(x) === f);
    filing[f.toLowerCase()] = n ? textOf(n, f) : null;
  }

  const bodyNodes = children(body, "DECLARBODY").filter((n) => tagOf(n) !== "#text");
  for (const [tag, col] of Object.entries(COMMON_BODY)) {
    const n = bodyNodes.find((x) => tagOf(x) === tag); // first occurrence, like Element.find
    filing[col] = n ? textOf(n, tag) : null;
  }
  Object.assign(filing, parseFund(filing.firm_name ?? null));

  const lines = new Map<string, string | null>();
  for (const n of bodyNodes) {
    const tag = tagOf(n);
    if (!tag || SKIP_BODY.has(tag)) continue;
    lines.set(tag, textOf(n, tag)); // a repeated tag keeps its last value (Python dict semantics)
  }
  return { content_hash, filing, lines };
}
