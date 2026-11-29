/**
 * Public REST API under /api, documented with OpenAPI (Swagger UI at /api/docs).
 * Same data and logic as the MCP tools (src/service.ts).
 */
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { config } from "../config.js";
import { DICTIONARIES } from "../dictionary.js";
import { companyPeriodPdf, filingPdf } from "../pdf/service.js";
import {
  availableReports,
  companyReports,
  companySummary,
  filingReport,
  getCompany,
  listFilings,
  NotFoundError,
  searchCompanies,
  type FormSet,
} from "../service.js";

const anyObject = { type: "object", additionalProperties: true } as const;
const anyArray = { type: "array", items: anyObject } as const;
const errorSchema = {
  type: "object",
  properties: { statusCode: { type: "integer" }, error: { type: "string" }, message: { type: "string" } },
} as const;

const edrpouParam = {
  type: "object",
  required: ["edrpou"],
  properties: { edrpou: { type: "string", pattern: "^\\d{6,10}$", description: "Код ЄДРПОУ (зазвичай 8 цифр)", examples: ["31316718"] } },
} as const;

const periodProp = {
  type: "string",
  pattern: "^(all|latest|\\d{4})$",
  default: "latest",
  description: "Період: `latest` — останній звітний рік, `all` — усі роки, `YYYY` — конкретний рік",
} as const;
const formsProp = {
  type: "string",
  enum: ["main", "notes", "all"],
  default: "main",
  description: "`main` — баланс і звіт про фінансові результати (повні, малі або мікро форми); `notes` — форми 5 і 6; `all` — усі форми",
} as const;
const includeZeroProp = { type: "boolean", default: false, description: "Повертати рядки, де всі значення нульові" } as const;

function notFound(reply: FastifyReply, err: unknown) {
  if (err instanceof NotFoundError) return reply.code(404).send({ statusCode: 404, error: "Not Found", message: err.message });
  throw err;
}

/**
 * The PDF itself, not a link: binary body (default) or, with format=base64, JSON with the file
 * encoded — for clients that pass files on (e.g. to their own S3). The file is self-contained
 * (fonts embedded) and is checked by its sha256 (X-Content-SHA256 header / sha256 field).
 */
function sendPdf(reply: FastifyReply, pdf: { buffer: Buffer; filename: string }, opts: { download?: boolean; format?: string }) {
  const sha256 = createHash("sha256").update(pdf.buffer).digest("hex");
  if (opts.format === "base64") {
    return reply.header("cache-control", "no-store").send({
      filename: pdf.filename,
      content_type: "application/pdf",
      size_bytes: pdf.buffer.length,
      sha256,
      base64: pdf.buffer.toString("base64"),
    });
  }
  return reply
    .type("application/pdf")
    .header("content-disposition", `${opts.download ? "attachment" : "inline"}; filename="${pdf.filename}"`)
    .header("content-length", String(pdf.buffer.length))
    .header("x-content-sha256", sha256)
    .header("etag", `"${sha256.slice(0, 32)}"`)
    .header("cache-control", "private, max-age=3600")
    .send(pdf.buffer);
}

const formatProp = {
  type: "string",
  enum: ["binary", "base64"],
  default: "binary",
  description: "`binary` — сам файл (application/pdf); `base64` — JSON {filename, content_type, size_bytes, sha256, base64}",
} as const;
const pdfJsonSchema = {
  type: "object",
  properties: {
    filename: { type: "string" },
    content_type: { type: "string" },
    size_bytes: { type: "integer" },
    sha256: { type: "string" },
    base64: { type: "string" },
  },
} as const;

export async function apiRoutes(app: FastifyInstance): Promise<void> {
  const pdfLimit = { rateLimit: { max: Math.max(10, Math.floor(config.rateLimitPerMin / 4)), timeWindow: "1 minute" } };

  app.get<{ Querystring: { q: string; kved?: string; region?: string; year?: string; limit: number; offset: number } }>(
    "/companies",
    {
      schema: {
        tags: ["Компанії"],
        summary: "Пошук компаній",
        description: "За фрагментом назви (без урахування регістру, з допуском дрібних помилок) або за початком коду ЄДРПОУ.",
        querystring: {
          type: "object",
          required: ["q"],
          properties: {
            q: { type: "string", minLength: 2, maxLength: 200, description: "Назва або ЄДРПОУ / його початок", examples: ["нова пошта"] },
            kved: { type: "string", maxLength: 10, description: "КВЕД або його початок, напр. 62 чи 62.01" },
            region: { type: "string", maxLength: 50, description: "Область (частина назви), напр. Львівська, Київ" },
            year: { type: "string", pattern: "^\\d{4}$", description: "Лише компанії зі звітністю за цей рік" },
            limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
            offset: { type: "integer", minimum: 0, maximum: 10000, default: 0 },
          },
        },
        response: { 200: { type: "object", properties: { count: { type: "integer" }, companies: anyArray } } },
      },
    },
    async (req) => {
      const { q, kved, region, year, limit, offset } = req.query;
      const companies = await searchCompanies({ query: q.trim(), kved_code: kved, region, year, limit, offset });
      return { count: companies.length, companies };
    },
  );

  app.get<{ Params: { edrpou: string } }>(
    "/companies/:edrpou",
    {
      schema: {
        tags: ["Компанії"],
        summary: "Картка компанії",
        description: "Реквізити компанії та перелік актуальних подань (по одному на форму, період і фонд).",
        params: edrpouParam,
        response: { 200: { type: "object", properties: { company: anyObject, filings: anyArray } }, 404: errorSchema },
      },
    },
    async (req, reply) => getCompany(req.params.edrpou).catch((e) => notFound(reply, e)),
  );

  app.get<{ Params: { edrpou: string } }>(
    "/companies/:edrpou/available",
    {
      schema: {
        tags: ["Звітність"],
        summary: "Яка звітність є за ЄДРПОУ",
        description:
          "Легкий запит без цифр: роки, форми з номерами подань і готові посилання на генерацію файлів — " +
          "по року (`files.main` / `notes` / `all`), по кожному поданню (`forms[].pdf`), за останній рік і за всі роки (`files`).",
        params: edrpouParam,
        response: {
          200: {
            type: "object",
            properties: {
              company: anyObject,
              latest_year: { type: ["string", "null"] },
              years: anyArray,
              files: anyObject,
            },
          },
          404: errorSchema,
        },
      },
    },
    async (req, reply) => availableReports(req.params.edrpou, config.publicBaseUrl).catch((e) => notFound(reply, e)),
  );

  app.get<{ Params: { edrpou: string }; Querystring: { year?: string; history: boolean } }>(
    "/companies/:edrpou/filings",
    {
      schema: {
        tags: ["Компанії"],
        summary: "Подання компанії",
        description: "Усі подання за ЄДРПОУ; `history=true` додає замінені повторні подання.",
        params: edrpouParam,
        querystring: {
          type: "object",
          properties: {
            year: { type: "string", pattern: "^\\d{4}$" },
            history: { type: "boolean", default: false, description: "Включити замінені подання" },
          },
        },
        response: { 200: { type: "object", properties: { count: { type: "integer" }, filings: anyArray } } },
      },
    },
    async (req) => {
      const filings = await listFilings(req.params.edrpou, req.query.year, req.query.history);
      return { count: filings.length, filings };
    },
  );

  app.get<{ Params: { edrpou: string }; Querystring: { years?: string } }>(
    "/companies/:edrpou/summary",
    {
      schema: {
        tags: ["Звітність"],
        summary: "Ключові показники за роками",
        description: "Виручка (2000), чистий прибуток, активи на початок і кінець року (1300), власний капітал (1495), тис. грн.",
        params: edrpouParam,
        querystring: { type: "object", properties: { years: { type: "string", pattern: "^\\d{4}(,\\d{4})*$", description: "Роки через кому" } } },
        response: { 200: { type: "object", properties: { edrpou: { type: "string" }, years: anyArray } }, 404: errorSchema },
      },
    },
    async (req, reply) => companySummary(req.params.edrpou, req.query.years?.split(",")).catch((e) => notFound(reply, e)),
  );

  app.get<{ Params: { edrpou: string }; Querystring: { period: string; forms: FormSet; include_zero: boolean } }>(
    "/companies/:edrpou/reports",
    {
      schema: {
        tags: ["Звітність"],
        summary: "Фінансова звітність компанії",
        description:
          "Звітність за ЄДРПОУ, підписана як на офіційних бланках: розділи, назви граф, рядки `{code, name, values: {номер_графи: значення}}`. " +
          "Фільтр періоду: останній рік, усі роки або конкретний рік. Конкретне подання — `GET /api/filings/{filing_id}`.",
        params: edrpouParam,
        querystring: { type: "object", properties: { period: periodProp, forms: formsProp, include_zero: includeZeroProp } },
        response: {
          200: {
            type: "object",
            properties: {
              company: anyObject,
              units: { type: "string" },
              years: { type: "array", items: { type: "object", properties: { year: { type: "string" }, reports: anyArray } } },
            },
          },
          404: errorSchema,
        },
      },
    },
    async (req, reply) =>
      companyReports(req.params.edrpou, req.query.period, req.query.forms, req.query.include_zero).catch((e) => notFound(reply, e)),
  );

  app.get<{ Params: { edrpou: string }; Querystring: { period: string; forms: FormSet; download: boolean; format: string } }>(
    "/companies/:edrpou/reports/pdf",
    {
      config: pdfLimit,
      schema: {
        tags: ["Файли"],
        summary: "Файл звітності (PDF)",
        description:
          "Сам файл PDF (потоком, не посилання) у вигляді офіційних бланків; самодостатній, шрифти вбудовані — його можна зберегти будь-де. " +
          "`period=all` — усі роки в одному файлі (новіші спочатку). Цілісність: заголовок `X-Content-SHA256` або поле `sha256` при `format=base64`.",
        params: edrpouParam,
        querystring: {
          type: "object",
          properties: { period: periodProp, forms: formsProp, format: formatProp, download: { type: "boolean", default: false, description: "Віддати як вкладення" } },
        },
        produces: ["application/pdf"],
        response: {
          200: {
            description: "PDF-файл (format=binary) або JSON з файлом у base64 (format=base64)",
            content: { "application/pdf": { schema: { type: "string", format: "binary" } }, "application/json": { schema: pdfJsonSchema } },
          },
          404: errorSchema,
        },
      },
    },
    async (req, reply) => {
      try {
        return sendPdf(reply, await companyPeriodPdf(req.params.edrpou, req.query.period, req.query.forms), req.query);
      } catch (e) {
        return notFound(reply, e);
      }
    },
  );

  const filingParam = {
    type: "object",
    required: ["filing_id"],
    properties: { filing_id: { type: "integer", minimum: 1, description: "Номер подання (filing_id) з /filings або /reports" } },
  } as const;

  app.get<{ Params: { filing_id: number }; Querystring: { include_zero: boolean } }>(
    "/filings/:filing_id",
    {
      schema: {
        tags: ["Звітність"],
        summary: "Конкретне подання",
        description: "Одне подання (будь-яка форма, також замінені версії), підписане як на бланку.",
        params: filingParam,
        querystring: { type: "object", properties: { include_zero: includeZeroProp } },
        response: { 200: anyObject, 404: errorSchema },
      },
    },
    async (req, reply) => filingReport(req.params.filing_id, req.query.include_zero).catch((e) => notFound(reply, e)),
  );

  app.get<{ Params: { filing_id: number }; Querystring: { download: boolean; format: string } }>(
    "/filings/:filing_id/pdf",
    {
      config: pdfLimit,
      schema: {
        tags: ["Файли"],
        summary: "Файл конкретного подання (PDF)",
        params: filingParam,
        querystring: { type: "object", properties: { format: formatProp, download: { type: "boolean", default: false } } },
        produces: ["application/pdf"],
        response: {
          200: {
            description: "PDF-файл (format=binary) або JSON з файлом у base64 (format=base64)",
            content: { "application/pdf": { schema: { type: "string", format: "binary" } }, "application/json": { schema: pdfJsonSchema } },
          },
          404: errorSchema,
        },
      },
    },
    async (req, reply) => {
      try {
        return sendPdf(reply, await filingPdf(req.params.filing_id), req.query);
      } catch (e) {
        return notFound(reply, e);
      }
    },
  );

  app.get(
    "/forms",
    {
      schema: {
        tags: ["Довідники"],
        summary: "Форми звітності",
        description: "Перелік форм і таблиць; повний довідник рядків — `/api/forms/{family}`.",
        response: { 200: anyArray },
      },
    },
    async () =>
      [...DICTIONARIES.values()]
        .sort((a, b) => a.family.localeCompare(b.family))
        .map((d) => ({ family: d.family, form: d.form, title: d.title, dkud: d.dkud, table: d.table, source: d.source, sections: d.sections.map((s) => s.title) })),
  );

  app.get<{ Params: { family: string } }>(
    "/forms/:family",
    {
      schema: {
        tags: ["Довідники"],
        summary: "Довідник рядків форми",
        description: "Рядки, графи та шаблони тегів (XML ДПС → колонки бази) для однієї форми.",
        params: { type: "object", required: ["family"], properties: { family: { type: "string", pattern: "^\\d{3}$", examples: ["001"] } } },
        response: { 200: anyObject, 404: errorSchema },
      },
    },
    async (req, reply) => {
      const d = DICTIONARIES.get(req.params.family);
      return d ?? reply.code(404).send({ statusCode: 404, error: "Not Found", message: `Unknown form family ${req.params.family}` });
    },
  );
}
