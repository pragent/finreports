/**
 * Applies SQL migrations to both databases, each file in its own transaction, recording
 * them in schema_migrations of that database:
 *   migrations/NNN_*.sql           → open-data DB   (ADMIN_DATABASE_URL)
 *   migrations/feedback/NNN_*.sql  → feedback DB    (FEEDBACK_ADMIN_DATABASE_URL), created if missing
 * Always uses the owner connections, never the server's restricted roles.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { config } from "./config.js";

const root = resolve(import.meta.dirname, "..", "migrations");

interface Target {
  label: string;
  url: string;
  dir: string;
  createDatabase: boolean;
}

const targets: Target[] = [
  { label: "data", url: config.adminDatabaseUrl, dir: root, createDatabase: false },
  { label: "feedback", url: config.feedbackAdminDatabaseUrl, dir: resolve(root, "feedback"), createDatabase: true },
];

async function ensureDatabase(url: string): Promise<void> {
  const u = new URL(url);
  const name = decodeURIComponent(u.pathname.slice(1));
  u.pathname = "/postgres";
  const client = new pg.Client({ connectionString: u.toString() });
  await client.connect();
  try {
    const exists = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (exists.rowCount === 0) {
      await client.query(`CREATE DATABASE ${pg.escapeIdentifier(name)}`);
      console.log(`[migrate] created database ${name}`);
    }
  } finally {
    await client.end();
  }
}

async function migrate(t: Target): Promise<void> {
  if (t.createDatabase) await ensureDatabase(t.url);
  const client = new pg.Client({ connectionString: t.url, application_name: "finreports-migrate" });
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = new Set(
      (await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name),
    );
    const files = readdirSync(t.dir).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
    let count = 0;
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = readFileSync(resolve(t.dir, file), "utf8");
      const started = Date.now();
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`[${t.label}] migration ${file} failed: ${(err as Error).message}`);
      }
      console.log(`[migrate:${t.label}] applied ${file} in ${Date.now() - started} ms`);
      count++;
    }
    console.log(count ? `[migrate:${t.label}] ${count} migration(s) applied` : `[migrate:${t.label}] up to date`);
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  for (const t of targets) await migrate(t);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
