# CLAUDE.md

Public MCP server (Node 24, TypeScript, Fastify, `@modelcontextprotocol/sdk`) over the `fin_report_govua` PostgreSQL database of ДПС financial statements from data.gov.ua.

## Commands
- `npm run build` / `npm run typecheck` — tsc into `dist/`
- `npm run dev` — watch mode on :3100
- `npm run migrate` — apply `migrations/NNN_*.sql` with `ADMIN_DATABASE_URL`
- `npm test` — vitest; `test/mcp.test.ts` is end-to-end against `DATABASE_URL` and is skipped when the DB is down

## Layout
- `src/http/app.ts` — routes: `/` landing (`public/index.html`), `/health`, `POST /mcp` (stateless Streamable HTTP, a fresh McpServer per request)
- `src/mcp/tools.ts` — all MCP tools; `src/mcp/server.ts` — server instructions shown to clients
- `src/db.ts` — every query runs in `BEGIN READ ONLY` + `SET LOCAL statement_timeout`; `src/sql-guard.ts` — checks for `run_sql`
- `src/feedback/` — `submit_feedback` tool, store (role finreports_fb: INSERT + mark notified only), Telegram notify, triage CLI (`npm run feedback`)
- `migrations/` — open-data DB; `migrations/feedback/` — feedback DB (created by `npm run migrate` if missing)
- `src/forms.ts` — form families; `deploy/` — server-side auto-deploy (launchd + `update.sh`)

## Data model gotchas
- `filings.form_code` is upper-case with version (`S0100115`, older `S0100114`). Line items of all versions of a family live in one table named after the current version; route by chars 4–6 (`C_DOC_SUB`) via `familyOf()`. Never build `lineitems_` + form_code directly.
- Column naming differs by form: full Forms 1/2/4 use `a<line>` / `b<line>` for columns 3 / 4; other forms use `<prefix><line>_<column>`. Forms 5 and 6 are EAV `(filing_id, tag, value_text, value_num)`.
- Values are text as reported; NULL = not reported, `"0"` = zero. Filter `is_latest` unless history is wanted.
- `d_fill` is `DDMMYYYY` text; convert with `isoDate()`.
- `companies` is a materialized view (migration 001); refresh it after each import.

## Feedback workflow
When asked to review feedback: on the server run `ssh mini 'cd ~/apps/finreports && PATH=$HOME/.local/lib/node-v24.21.0/bin:$PATH npm run -s feedback -- export --status new'`, reproduce each report with the tools/args in `steps`, then fix, release, and mark it `status <id> done --resolved-in vX.Y.Z`.

## Rules
- The server connects as `finreports_ro` (read-only role). Schema changes go in a new migration file, additive only — auto-deploy does not roll migrations back.
- Release = `npm version <patch|minor>` + `git push --follow-tags`; the Mac mini deploys the newest `v*` tag.
