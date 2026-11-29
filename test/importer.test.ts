import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseFiling, parseFund } from "../src/importer/parse.js";

const xml = (body: string, decl = `<?xml version="1.0" encoding="windows-1251"?>`) =>
  Buffer.from(
    `${decl}
<DECLAR xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="S0100115.xsd">
  <DECLARHEAD>
    <TIN>31316718</TIN><C_DOC>S01</C_DOC><C_DOC_SUB>001</C_DOC_SUB><C_DOC_VER>15</C_DOC_VER>
    <C_DOC_TYPE>0</C_DOC_TYPE><C_DOC_CNT>845</C_DOC_CNT><C_REG>26</C_REG><C_RAJ>66</C_RAJ>
    <PERIOD_MONTH>12</PERIOD_MONTH><PERIOD_TYPE>5</PERIOD_TYPE><PERIOD_YEAR>2025</PERIOD_YEAR>
    <D_FILL>23042026</D_FILL><SOFTWARE xsi:nil="true"/>
  </DECLARHEAD>
  <DECLARBODY>${body}</DECLARBODY>
</DECLAR>`,
    "utf8",
  );

describe("parseFiling", () => {
  it("reads head and company fields, hashes the raw bytes", () => {
    const raw = xml(`<FIRM_NAME>ТОВ "НОВА ПОШТА"</FIRM_NAME><FIRM_EDRPOU>31316718</FIRM_EDRPOU><FIRM_KVED>53.20</FIRM_KVED><A1300>31585793</A1300>`);
    const p = parseFiling(raw);
    expect(p.content_hash).toBe(createHash("sha256").update(raw).digest("hex"));
    expect(p.filing).toMatchObject({
      tin: "31316718", c_doc_sub: "001", c_doc_cnt: "845", d_fill: "23042026", software: null,
      firm_name: 'ТОВ "НОВА ПОШТА"', firm_edrpou: "31316718", firm_kvedcd: "53.20", firm_adr: null,
      fund_code: null, fund_name: null,
    });
    expect([...p.lines]).toEqual([["A1300", "31585793"]]);
  });

  it("keeps values verbatim, maps nil and empty to null, last repeated tag wins", () => {
    const p = parseFiling(xml(`<A1000> 12 </A1000><A1001 xsi:nil="true"/><A1002></A1002><A1005>1</A1005><A1005>2</A1005><OBL>x</OBL>`));
    expect(Object.fromEntries(p.lines)).toEqual({ A1000: " 12 ", A1001: null, A1002: null, A1005: "2" });
  });

  it("decodes entities", () => {
    const p = parseFiling(xml(`<FIRM_NAME>ТОВ &quot;А&amp;Б&quot; &#1043;</FIRM_NAME>`));
    expect(p.filing.firm_name).toBe('ТОВ "А&Б" Г');
  });

  it("rejects bytes that are not UTF-8 (like the Python importer)", () => {
    const bad = Buffer.concat([xml("<FIRM_NAME>"), Buffer.from([0xcf, 0xf0]), Buffer.from("</FIRM_NAME>")]);
    expect(() => parseFiling(bad)).toThrow();
  });

  it("rejects documents without DECLARBODY", () => {
    expect(() => parseFiling(Buffer.from(`<?xml version="1.0"?><DECLAR><DECLARHEAD/></DECLAR>`))).toThrow(/DECLARHEAD\/DECLARBODY/);
  });
});

describe("parseFund", () => {
  it("extracts КУА fund code and name", () => {
    expect(parseFund('ТОВ "КУА "АКТИВ" (ЗНВПІФ "Перший фонд" 2331234)')).toEqual({ fund_code: "2331234", fund_name: "Перший фонд" });
    expect(parseFund("ТОВ Звичайне")).toEqual({ fund_code: null, fund_name: null });
  });
});
