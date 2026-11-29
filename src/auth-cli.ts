/**
 * API keys (owner connection, FEEDBACK_ADMIN_DATABASE_URL):
 *   npm run keys -- create "<name>" [--rate 120] [--note "..."]   # prints the key ONCE
 *   npm run keys -- list
 *   npm run keys -- revoke <id>
 * On the server: ssh mini 'cd ~/apps/finreports && PATH=$HOME/.local/lib/node-v24.21.0/bin:$PATH npm run -s keys -- list'
 */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { config } from "./config.js";
import { sha256 } from "./auth.js";

const flag = (args: string[], name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const die = (m: string): never => {
  console.error(m);
  process.exit(1);
};

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const db = new pg.Client({ connectionString: config.feedbackAdminDatabaseUrl, application_name: "finreports-keys" });
  await db.connect();
  try {
    if (cmd === "create") {
      const name = args[0] && !args[0].startsWith("--") ? args[0] : die('usage: create "<name>" [--rate 120] [--note ...]');
      const rate = Number(flag(args, "rate") ?? 120);
      if (!Number.isInteger(rate) || rate < 1 || rate > 10_000) die("--rate must be 1..10000");
      const key = `fr_${randomBytes(24).toString("base64url")}`;
      const r = await db.query("INSERT INTO api_keys (name, key_hash, key_prefix, rate_per_min, note) VALUES ($1, $2, $3, $4, $5) RETURNING id", [
        name, sha256(key), key.slice(0, 7), rate, flag(args, "note") ?? null,
      ]);
      console.log(`key #${r.rows[0].id} "${name}" (${rate}/min) — shown only now, store it safely:\n${key}`);
    } else if (cmd === "list") {
      const r = await db.query("SELECT id, name, key_prefix, rate_per_min, to_char(created_at, 'YYYY-MM-DD') AS created, to_char(revoked_at, 'YYYY-MM-DD') AS revoked, note FROM api_keys ORDER BY id");
      for (const k of r.rows) console.log(`#${k.id}\t${k.key_prefix}…\t${k.rate_per_min}/min\t${k.created}\t${k.revoked ? `REVOKED ${k.revoked}` : "active"}\t${k.name}${k.note ? ` (${k.note})` : ""}`);
      if (!r.rows.length) console.log("no keys");
    } else if (cmd === "revoke") {
      const id = Number(args[0] ?? die("usage: revoke <id>"));
      const r = await db.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING name", [id]);
      console.log(r.rowCount ? `#${id} "${r.rows[0].name}" revoked (stops working within a minute)` : `#${id} not found or already revoked`);
    } else die("commands: create | list | revoke");
  } finally {
    await db.end();
  }
}
main().catch((e) => die(String(e?.message ?? e)));
