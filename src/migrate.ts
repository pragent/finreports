/**
 * Applies migrations/NNN_*.sql in order, each in its own transaction, recording them in
 * schema_migrations. Uses ADMIN_DATABASE_URL (the DB owner), never the read-only role.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { config } from "./config.js";

const dir = resolve(import.meta.dirname, "..", "migrations");

async function main(): Promise<void> {
  const client = new pg.Client({ connectionString: config.adminDatabaseUrl, application_name: "finreports-migrate" });
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = new Set(
      (await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name),
    );
    const files = readdirSync(dir).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
    let count = 0;
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = readFileSync(resolve(dir, file), "utf8");
      const started = Date.now();
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
      console.log(`[migrate] applied ${file} in ${Date.now() - started} ms`);
      count++;
    }
    console.log(count ? `[migrate] ${count} migration(s) applied` : "[migrate] up to date");
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
