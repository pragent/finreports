import { describe, expect, it } from "vitest";
import { guardSql, HARD_MAX_ROWS } from "../src/sql-guard.js";
import { familyOf, isoDate } from "../src/forms.js";

describe("guardSql", () => {
  it("wraps SELECT with a row cap", () => {
    const g = guardSql("select 1;", 10);
    expect(g).toEqual({ ok: true, sql: "SELECT * FROM (\nselect 1\n) AS _q LIMIT 10", wrapped: true, limit: 10 });
  });

  it("caps max_rows at the hard limit", () => {
    const g = guardSql("SELECT 1", 1_000_000);
    expect(g.ok && g.limit).toBe(HARD_MAX_ROWS);
  });

  it("keeps a trailing line comment from swallowing the wrapper", () => {
    const g = guardSql("SELECT 1 -- note", 5);
    expect(g.ok && g.sql.endsWith("-- note\n) AS _q LIMIT 5")).toBe(true);
  });

  it("does not wrap EXPLAIN", () => {
    const g = guardSql("EXPLAIN SELECT 1", 5);
    expect(g.ok && g.wrapped).toBe(false);
  });

  it.each([
    "DELETE FROM filings",
    "UPDATE filings SET firm_name = 'x'",
    "DROP TABLE filings",
    "COPY filings TO '/tmp/x'",
    "SET statement_timeout = 0",
    "",
  ])("rejects %j", (q) => {
    expect(guardSql(q, 10).ok).toBe(false);
  });

  it("rejects stacked statements", () => {
    expect(guardSql("SELECT 1; DELETE FROM filings", 10).ok).toBe(false);
  });

  it("allows semicolons inside literals, identifiers and comments", () => {
    expect(guardSql("SELECT ';' AS \"a;b\" /* ; */ -- ;", 10).ok).toBe(true);
  });
});

describe("forms", () => {
  it("routes every version of a family to one table", () => {
    expect(familyOf("S0100115")?.table).toBe("lineitems_s0100115");
    expect(familyOf("S0100114")?.table).toBe("lineitems_s0100115");
    expect(familyOf("s0110013")?.table).toBe("lineitems_s0110014");
    expect(familyOf("S0199999")).toBeUndefined();
    expect(familyOf("lineitems_x")).toBeUndefined();
  });

  it("converts d_fill DDMMYYYY to ISO", () => {
    expect(isoDate("31122025")).toBe("2025-12-31");
    expect(isoDate("garbage")).toBe("garbage");
    expect(isoDate(null)).toBeNull();
  });
});
