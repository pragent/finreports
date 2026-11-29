import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/http/app.js";
import { ping } from "../src/db.js";

const dbUp = await ping();
const NP = "31316718"; // ТОВ «Нова Пошта»: full forms 1–5 for 2025

describe.skipIf(!dbUp)("REST API", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp();
    await app.ready();
  });
  afterAll(async () => app?.close());

  const KEY = String(process.env.STATIC_API_KEYS);
  const get = (url: string) => app.inject({ method: "GET", url, headers: { authorization: `Bearer ${KEY}` } });
  const anon = (url: string, remoteAddress = "203.0.113.7") => app.inject({ method: "GET", url, remoteAddress });

  it("searches companies", async () => {
    const res = await get(`/api/companies?q=${encodeURIComponent("нова пошта")}&limit=3`);
    expect(res.statusCode).toBe(200);
    expect(res.json().companies[0].edrpou).toBe(NP);
  });

  it("validates input", async () => {
    expect((await get("/api/companies?q=a")).statusCode).toBe(400);
    expect((await get("/api/companies/abc")).statusCode).toBe(400);
    expect((await get(`/api/companies/${NP}/reports?period=last`)).statusCode).toBe(400);
  });

  it("lists available reports with file links, without figures", async () => {
    const res = await get(`/api/companies/${NP}/available`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.latest_year).toBe("2025");
    const y = body.years.find((x: any) => x.year === "2025");
    expect(y.files.main).toMatch(new RegExp(`/api/companies/${NP}/reports/pdf\\?.*period=2025.*sig=`));
    expect(y.files.notes).toContain("forms=notes");
    expect(y.forms.some((f: any) => f.form_code === "S0100115" && f.pdf.includes(`/api/filings/${f.filing_id}/pdf?`))).toBe(true);
    expect(JSON.stringify(body)).not.toContain("values");
  });

  it("returns reports for latest / all / a given year, 404 for a missing year", async () => {
    const latest = (await get(`/api/companies/${NP}/reports`)).json();
    expect(latest.years.map((y: any) => y.year)).toEqual(["2025"]);
    const f1 = latest.years[0].reports.find((r: any) => r.form === "Форма № 1");
    expect(f1.sections.flatMap((s: any) => s.lines).find((l: any) => l.code === "1300").values).toEqual({ "3": "31585793", "4": "33824079" });
    const all = (await get(`/api/companies/${NP}/reports?period=all&forms=all`)).json();
    expect(all.years.length).toBeGreaterThanOrEqual(1);
    expect(all.years[0].reports.map((r: any) => r.form)).toContain("Форма № 5");
    expect((await get(`/api/companies/${NP}/reports?period=2025&forms=notes`)).statusCode).toBe(200);
    const missing = await get(`/api/companies/${NP}/reports?period=1999`);
    expect(missing.statusCode).toBe(404);
    expect(missing.json().message).toMatch(/1999/);
  });

  it("returns one filing and its PDF", async () => {
    const filings = (await get(`/api/companies/${NP}/filings`)).json().filings;
    const id = filings.find((f: any) => f.form_code === "S0100215").filing_id;
    const one = await get(`/api/filings/${id}`);
    expect(one.statusCode).toBe(200);
    expect(one.json().form).toBe("Форма № 2");
    const pdf = await get(`/api/filings/${id}/pdf?download=true`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.headers["content-disposition"]).toMatch(/^attachment; filename="finreport_31316718_filing_\d+\.pdf"$/);
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    expect((await get("/api/filings/999999999")).statusCode).toBe(404);
  });

  it("returns the PDF itself: binary with sha256, or base64 JSON", async () => {
    const bin = await get(`/api/companies/${NP}/reports/pdf?period=latest`);
    const { createHash } = await import("node:crypto");
    const sha = createHash("sha256").update(bin.rawPayload).digest("hex");
    expect(bin.headers["x-content-sha256"]).toBe(sha);
    expect(Number(bin.headers["content-length"])).toBe(bin.rawPayload.length);
    // each PDF carries its creation time, so compare within one response, not across two
    const b64 = (await get(`/api/companies/${NP}/reports/pdf?period=latest&format=base64`)).json();
    const file = Buffer.from(b64.base64, "base64");
    expect(b64).toMatchObject({ filename: `finreport_${NP}_2025.pdf`, content_type: "application/pdf", size_bytes: file.length });
    expect(createHash("sha256").update(file).digest("hex")).toBe(b64.sha256);
    expect(file.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("generates PDFs for latest and all years", async () => {
    for (const period of ["latest", "all", "2025"]) {
      const res = await get(`/api/companies/${NP}/reports/pdf?period=${period}`);
      expect(res.statusCode, period).toBe(200);
      expect(res.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    }
  });

  it("serves summary, form dictionaries and OpenAPI", async () => {
    expect((await get(`/api/companies/${NP}/summary?years=2025`)).json().years[0].revenue).toBe(54153003);
    expect((await get("/api/forms")).json().map((f: any) => f.family)).toContain("050");
    expect((await get("/api/forms/001")).json().sections[0].title).toBe("Актив");
    const spec = (await get("/api/openapi.json")).json();
    expect(Object.keys(spec.paths)).toEqual(
      expect.arrayContaining(["/api/companies", "/api/companies/{edrpou}/available", "/api/companies/{edrpou}/reports", "/api/companies/{edrpou}/reports/pdf", "/api/filings/{filing_id}/pdf"]),
    );
    expect(Object.keys(spec.paths)).not.toContain("/mcp");
    expect((await get("/api/docs")).statusCode).toBe(200);
  });

  it("sends security headers and CORS, hides internals in errors", async () => {
    const res = await app.inject({ method: "GET", url: `/api/companies/${NP}`, headers: { origin: "https://example.org", authorization: `Bearer ${KEY}` } });
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(res.headers["x-ratelimit-limit"]).toBeDefined();
    const nf = await get("/nope");
    expect(nf.statusCode).toBe(404);
    expect(nf.json()).toEqual({ statusCode: 404, error: "Not Found", message: "GET /nope not found" });
  });

  it("rejects requests without a valid key", async () => {
    const none = await anon(`/api/companies/${NP}`);
    expect(none.statusCode).toBe(401);
    expect(none.headers["www-authenticate"]).toMatch(/Bearer/);
    expect((await app.inject({ method: "GET", url: `/api/companies/${NP}`, headers: { authorization: "Bearer wrong-key-000000000000" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/mcp", payload: {} })).statusCode).toBe(401);
    expect((await anon("/health")).statusCode).toBe(401); // health is open only from localhost
  });

  it("accepts the key as Bearer, X-API-Key or ?key=", async () => {
    expect((await app.inject({ method: "GET", url: `/api/companies/${NP}`, headers: { "x-api-key": KEY } })).statusCode).toBe(200);
    expect((await anon(`/api/companies/${NP}?key=${KEY}`)).statusCode).toBe(200);
  });

  it("keeps docs and the landing page public", async () => {
    expect((await anon("/")).statusCode).toBe(200);
    expect((await anon("/api/docs")).statusCode).toBe(200);
    expect((await anon("/api/openapi.json")).json().components.securitySchemes.bearer).toBeDefined();
  });

  it("opens signed PDF links without a key, rejects tampered or expired ones", async () => {
    const link = (await get(`/api/companies/${NP}/available`)).json().files.latest as string;
    const path = link.replace(/^https?:\/\/[^/]+/, "");
    expect((await anon(path)).statusCode).toBe(200);
    expect((await anon(path.replace("forms=main", "forms=all"))).statusCode).toBe(401);
    expect((await anon(path.replace(/exp=\d+/, "exp=1000"))).statusCode).toBe(401);
    expect((await anon(path.replace(`/companies/${NP}/`, "/companies/00135390/"))).statusCode).toBe(401);
  });

  it("reports health with both databases", async () => {
    const h = (await get("/health")).json();
    expect(h).toMatchObject({ status: "ok", db: true, feedback_db: true });
    expect((await get("/health/live")).json()).toEqual({ status: "ok" });
  });
});
