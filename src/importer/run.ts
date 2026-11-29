/**
 * Import of ДПС financial statements from data.gov.ua.
 *
 *   npm run import                      # check data.gov.ua, import every new cumulative export
 *   npm run import -- --check           # only list what is new, change nothing
 *   npm run import -- --file x.zip      # import a local cumulative export (not recorded as a resource)
 *                     [--no-refresh]     #   ... without recomputing is_latest / companies (test databases)
 *   npm run import -- --refresh-only    # recompute is_latest and the companies view
 *
 * Runs with ADMIN_DATABASE_URL (the DB owner). Safe to re-run: filings are deduplicated by the
 * sha256 of their XML, a resource is recorded only after its import finished, and an advisory
 * lock prevents two imports at once. Posts a summary to Telegram when anything was imported or
 * the run failed.
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { config } from "../config.js";
import { sendTelegram, telegramConfigured } from "../feedback/telegram.js";
import { familyOf } from "../forms.js";
import { FormLoader, refreshIsLatest, type FormLoadStats } from "./load.js";
import { parseFiling } from "./parse.js";
import { CUMULATIVE, download, listResources, type Resource } from "./source.js";
import { walkZip } from "./zip.js";

const LOCK_KEY = 7_340_211; // arbitrary advisory-lock id for "finreports import"
const workDir = resolve(process.env.IMPORT_DIR ?? resolve(import.meta.dirname, "..", "..", "var", "import"));
const errorLog = resolve(workDir, "errors.log");

function log(msg: string): void {
  console.log(`[${new Date().toISOString().replace("T", " ").slice(0, 19)}] ${msg}`);
}

/** Import one cumulative export (outer ZIP with one inner ZIP per form). */
export async function importCumulativeZip(db: pg.ClientBase, zipPath: string, label: string): Promise<FormLoadStats[]> {
  mkdirSync(workDir, { recursive: true });
  const stats: FormLoadStats[] = [];
  await walkZip(
    zipPath,
    (e) => {
      if (!/\.zip$/i.test(e.name)) return null;
      const form = /(S0\d{6})/.exec(e.name)?.[1];
      if (!form) {
        log(`skip inner entry without form code: ${e.name}`);
        return null;
      }
      if (!familyOf(form)) {
        log(`skip unknown form family: ${form}`);
        return null;
      }
      return { saveTo: resolve(workDir, `_inner_${form}.zip`) };
    },
    async () => {},
    async (e, saved) => {
      const form = /(S0\d{6})/.exec(e.name)![1]!;
      const loader = await FormLoader.create(db, form);
      const started = Date.now();
      await walkZip(
        saved,
        (x) => (/\.xml$/i.test(x.name) ? "buffer" : null),
        async (x, data) => {
          let parsed;
          try {
            parsed = parseFiling(data);
          } catch (err) {
            loader.error();
            appendFileSync(errorLog, `${label}\t${form}\t${x.name}\t${(err as Error).message}\n`);
            return;
          }
          // Same identifier the Python importer stored: sha1 of the (code-page mangled) entry name.
          await loader.add(parsed, `${createHash("sha1").update(x.name, "utf8").digest("hex")}.xml`);
          if (loader.stats.files % 20_000 === 0) log(`${form}: ${loader.stats.files} files, ${loader.stats.inserted} new`);
        },
      );
      await loader.flush();
      rmSync(saved, { force: true });
      const s = loader.stats;
      log(`${form}: ${s.files} files, ${s.inserted} new, ${s.duplicates} already known, ${s.errors} errors, ${Math.round((Date.now() - started) / 1000)} s`);
      stats.push(s);
    },
  );
  return stats;
}

async function refreshDerived(db: pg.ClientBase): Promise<number> {
  const changed = await refreshIsLatest(db);
  log(`is_latest: ${changed} filings changed`);
  await db.query("REFRESH MATERIALIZED VIEW CONCURRENTLY companies");
  log("companies view refreshed");
  return changed;
}

interface RunSummary {
  resources: { name: string; inserted: number; files: number; errors: number }[];
  latestChanged: number;
}

function summaryText(s: RunSummary, totals: { filings: number; companies: number }): string {
  const lines = s.resources.map((r) => `• ${r.name}: +${r.inserted} нових із ${r.files} файлів${r.errors ? `, помилок ${r.errors}` : ""}`);
  return [
    `📥 <b>finreports: імпорт data.gov.ua</b>`,
    ...lines,
    `is_latest оновлено: ${s.latestChanged}`,
    `Всього: ${totals.filings} подань, ${totals.companies} компаній`,
  ].join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const fileArg = args.includes("--file") ? args[args.indexOf("--file") + 1] : undefined;
  const checkOnly = args.includes("--check");
  const refreshOnly = args.includes("--refresh-only");

  const db = new pg.Client({ connectionString: config.adminDatabaseUrl, application_name: "finreports-import" });
  await db.connect();
  const locked = (await db.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [LOCK_KEY])).rows[0]?.ok;
  if (!locked) {
    log("another import is running, exiting");
    await db.end();
    return;
  }
  const summary: RunSummary = { resources: [], latestChanged: 0 };
  try {
    if (refreshOnly) {
      summary.latestChanged = await refreshDerived(db);
      return;
    }
    if (fileArg) {
      const stats = await importCumulativeZip(db, resolve(fileArg), fileArg);
      summary.resources.push({ name: fileArg, ...sum(stats) });
      if (!args.includes("--no-refresh")) summary.latestChanged = await refreshDerived(db);
      return;
    }

    const resources = await listResources();
    const known = new Set((await db.query<{ filename: string }>("SELECT filename FROM source_resources")).rows.map((r) => r.filename));
    const fresh = resources.filter((r) => !known.has(r.filename));
    log(`data.gov.ua: ${resources.length} resources, ${fresh.length} new: ${fresh.map((r) => r.filename).join(", ") || "-"}`);
    if (checkOnly || !fresh.length) return;

    mkdirSync(workDir, { recursive: true });
    for (const r of fresh) await importResource(db, r, summary);
    if (summary.resources.some((r) => r.inserted > 0)) summary.latestChanged = await refreshDerived(db);
    await db.query("INSERT INTO sync_runs (finished_at, success) VALUES (now(), true)");

    if (telegramConfigured() && summary.resources.some((r) => r.inserted > 0 || r.errors > 0)) {
      const totals = (await db.query<{ filings: number; companies: number }>(
        "SELECT (SELECT count(*) FROM filings)::int AS filings, (SELECT count(*) FROM companies)::int AS companies",
      )).rows[0]!;
      const err = await sendTelegram(summaryText(summary, totals));
      if (err) log(`telegram: ${err}`);
    }
  } catch (err) {
    log(`IMPORT FAILED: ${(err as Error).stack ?? String(err)}`);
    await db.query("INSERT INTO sync_runs (finished_at, success) VALUES (now(), false)").catch(() => {});
    if (telegramConfigured()) await sendTelegram(`❌ <b>finreports: імпорт не вдався</b>\n<code>${String((err as Error).message).slice(0, 500).replace(/</g, "&lt;")}</code>`);
    process.exitCode = 1;
  } finally {
    await db.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    await db.end();
  }
}

function sum(stats: FormLoadStats[]) {
  return stats.reduce((a, s) => ({ inserted: a.inserted + s.inserted, files: a.files + s.files, errors: a.errors + s.errors }), { inserted: 0, files: 0, errors: 0 });
}

async function importResource(db: pg.ClientBase, r: Resource, summary: RunSummary): Promise<void> {
  if (!CUMULATIVE.test(r.filename)) {
    // Legacy per-form archives (2021–2022 era) in another layout: recorded, not imported.
    await db.query("INSERT INTO source_resources (filename, resource_url, rows_imported) VALUES ($1, $2, 0) ON CONFLICT DO NOTHING", [r.filename, r.url]);
    log(`recorded legacy resource without import: ${r.filename}`);
    return;
  }
  const path = resolve(workDir, r.filename);
  log(`downloading ${r.filename} (${r.size ? `${Math.round(r.size / 1e6)} MB` : "size unknown"})`);
  const bytes = await download(r.url, path);
  log(`downloaded ${Math.round(bytes / 1e6)} MB`);
  try {
    const totals = sum(await importCumulativeZip(db, path, r.filename));
    await db.query("INSERT INTO source_resources (filename, resource_url, rows_imported) VALUES ($1, $2, $3)", [r.filename, r.url, totals.inserted]);
    summary.resources.push({ name: r.filename, ...totals });
  } finally {
    rmSync(path, { force: true });
  }
}

main();
