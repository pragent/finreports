# CLAUDE.md

Public MCP server (Node 24, TypeScript, Fastify, `@modelcontextprotocol/sdk`) over the `fin_report_govua` PostgreSQL database of ДПС financial statements from data.gov.ua.

## Commands
- `npm run build` / `npm run typecheck` — tsc into `dist/`
- `npm run dev` — watch mode on :3100
- `npm run migrate` — apply `migrations/NNN_*.sql` with `ADMIN_DATABASE_URL`
- `npm test` — vitest; `test/mcp.test.ts` is end-to-end against `DATABASE_URL` and is skipped when the DB is down

## Layout
- `src/http/app.ts` — server setup (helmet/CSP, CORS *, global per-IP rate limit, timeouts, error handler that hides internals), `/` landing, `/health` (readiness, both DBs) and `/health/live`, `POST /mcp` (stateless Streamable HTTP), legacy `/reports/:edrpou/:year.pdf`
- `src/auth.ts` — API keys (api_keys table in the feedback DB, sha256 only, cached 60 s; Bearer / X-API-Key / ?key=), signed links (`signedUrl`, HMAC with LINK_SIGNING_SECRET, 7 days) for PDFs; public: `/`, `/api/docs*`, `/api/openapi.json`; `/health*` only from localhost. `npm run keys` manages keys. Caddy also rejects keyless requests (deploy/Caddyfile.snippet)
- `src/http/api.ts` — REST API under `/api` with JSON schemas → OpenAPI, Swagger UI at `/api/docs`; `src/service.ts` — shared read logic used by both REST and MCP (keep them answering the same)
- `deploy/` — `update.sh` (auto-deploy + syncs agents from `deploy/launchd/`), `watchdog.sh`, `backup.sh`, `import.sh`, `install.sh`
- `src/mcp/tools.ts` — all MCP tools; `src/mcp/server.ts` — server instructions shown to clients
- `src/db.ts` — every query runs in `BEGIN READ ONLY` + `SET LOCAL statement_timeout`; `src/sql-guard.ts` — checks for `run_sql`
- `src/feedback/` — `submit_feedback` tool, store (role finreports_fb: INSERT + mark notified only), Telegram notify, triage CLI (`npm run feedback`)
- `migrations/` — open-data DB; `migrations/feedback/` — feedback DB (created by `npm run migrate` if missing)
- `src/dictionary.ts` + `data/forms/*.json` — line dictionaries (names, columns, totals, brackets) used to label figures; `src/reports.ts` — loading filings, labelled reports, key metrics (also for PDF)
- `tools/forms/` — `build_dictionaries.py` (regenerates data/forms from zakon.rada.gov.ua; form 110 is hand-made in `micro_1ms_2ms.json`), `build_notes_5_6.py` (forms 5 and 6, transcribed from ДПС's scans), `verify_against_db.py` (must print OK for every form after any change)
- Dictionary features: cell tag = column `tag` with `{code}` / `{key}` (row key, form 5: row 010 → `01`); `name_tag` = line named by the company (`a122_1`, `st_1`); `{s1}`…`{s18}`, `{n1}`… placeholders in column/section names filled from the filing (form 6 segment names); column-level `negative` (brackets).
- `src/pdf/` — PDF of the statements (pdfmake + bundled Roboto; network and file access locked to the fonts); laid out from the dictionaries; served at `/reports/:edrpou/:year.pdf` and by `get_report_pdf`
- `src/importer/` — data.gov.ua import (`npm run import`): `source.ts` CKAN API + download, `zip.ts` nested ZIPs (strips the junk ДПС appends after inner archives), `parse.ts` XML → rows (kept identical to the old Python importer: verbatim values, xsi:nil → null, last repeated tag wins, sha256 of raw bytes as identity), `load.ts` batched inserts + `refreshIsLatest`, `run.ts` CLI with advisory lock, Telegram summary
- `src/forms.ts` — form families; `deploy/` — server-side auto-deploy (launchd + `update.sh`)

## Data model gotchas
- `filings.form_code` is upper-case with version (`S0100115`, older `S0100114`). Line items of all versions of a family live in one table named after the current version; route by chars 4–6 (`C_DOC_SUB`) via `familyOf()`. Never build `lineitems_` + form_code directly.
- Column naming differs by form: full Forms 1/2/4 use `a<line>` / `b<line>` for columns 3 / 4; other forms use `<prefix><line>_<column>`. Forms 5 and 6 are EAV `(filing_id, tag, value_text, value_num)`.
- Values are text as reported; NULL = not reported, `"0"` = zero. Filter `is_latest` unless history is wanted.
- `d_fill` is `DDMMYYYY` text; convert with `isoDate()`.
- `companies` is a materialized view (migration 002): each detail from the newest filing that has it; `region` from КАТОТТГ chars 3–4 via `katottg_regions`. Refresh it after each import.
- Full Form 2: profit 2350 and loss 2355 are separate positive lines; simplified forms (1-м/2-м, 1-мс/2-мс): 2350 is signed. Brackets on the form (`negative`) mean a deduction reported as a positive number.
- `is_latest`: one per company + form family (chars 4–6) + period + fund; newest `to_date(d_fill,'DDMMYYYY')`, then highest `c_doc_cnt`, then highest filing_id.
- New XML tags that have no column go to `extra_fields` (jsonb) of wide tables; check it after imports and add columns + dictionary lines when a form changes.
- Header columns inside lineitems tables (`n1`…`n5`, `n13`, `n14`, `lastday`, `my_date`, `firm_telorg`, `s_ch`, `kved`) are described in each dictionary's `header_fields`.

## Feedback workflow
When asked to review feedback: on the server run `ssh mini 'cd ~/apps/finreports && PATH=$HOME/.local/lib/node-v24.21.0/bin:$PATH npm run -s feedback -- export --status new'`, reproduce each report with the tools/args in `steps`, then fix, release, and mark it `status <id> done --resolved-in vX.Y.Z`.

## Current state
- **Auth is temporarily OFF on the server** (2026-11-29, by request): `AUTH_REQUIRED=false` in `~/apps/finreports/.env` and the `@nokey` block commented out in the Caddyfile (see deploy/Caddyfile.snippet). Existing keys and signed links still work, per-key rate limits still apply. To re-enable: uncomment the block, `caddy reload`, set `AUTH_REQUIRED=true`, `launchctl kickstart -k gui/$(id -u)/com.molesenko.finreports`.

## Rules
- The server connects as `finreports_ro` (read-only role). Schema changes go in a new migration file, additive only — auto-deploy does not roll migrations back.
- Release = `npm version <patch|minor>` + `git push --follow-tags`; the Mac mini deploys the newest `v*` tag.
