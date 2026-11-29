/**
 * Triage CLI for submitted feedback, using the owner connection (FEEDBACK_ADMIN_DATABASE_URL).
 *
 *   npm run feedback -- list [--status new|triaged|in_progress|done|rejected|duplicate|all] [--limit 50]
 *   npm run feedback -- show <id> [--json]
 *   npm run feedback -- status <id> <status> [--notes "..."] [--resolved-in v0.3.0]
 *   npm run feedback -- export [--status ...]          # JSON lines, for bulk review
 *   npm run feedback -- test-telegram                  # send a test message to TELEGRAM_CHAT_ID
 *
 * On the server: ssh mini 'cd ~/apps/finreports && PATH=$HOME/.local/lib/node-v24.21.0/bin:$PATH npm run -s feedback -- list'
 */
import pg from "pg";
import { config } from "../config.js";
import { sendTelegram, telegramConfigured } from "./telegram.js";

const STATUSES = ["new", "triaged", "in_progress", "done", "rejected", "duplicate"];

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  const db = new pg.Client({ connectionString: config.feedbackAdminDatabaseUrl, application_name: "finreports-feedback-cli" });
  await db.connect();
  try {
    switch (cmd) {
      case "list": {
        const status = flag(args, "status") ?? "new";
        const limit = Number(flag(args, "limit") ?? 50);
        const res = await db.query(
          `SELECT id, to_char(created_at, 'YYYY-MM-DD HH24:MI') AS created, status, severity, category, title
             FROM feedback WHERE ($1 = 'all' OR status = $1) ORDER BY id DESC LIMIT $2`,
          [status, limit],
        );
        if (!res.rows.length) console.log(`no feedback with status ${status}`);
        for (const r of res.rows) console.log(`#${r.id}\t${r.created}\t${r.status}\t${r.severity}\t${r.category}\t${r.title}`);
        break;
      }
      case "show": {
        const id = Number(args[0] ?? die("usage: show <id>"));
        const res = await db.query("SELECT * FROM feedback WHERE id = $1", [id]);
        const r = res.rows[0] ?? die(`feedback #${id} not found`);
        if (args.includes("--json")) {
          console.log(JSON.stringify(r, null, 2));
          break;
        }
        const out = [
          `#${r.id}  [${r.status}]  ${r.severity} / ${r.category}   ${r.created_at.toISOString()}  server ${r.server_version ?? "?"}`,
          `Title:     ${r.title}`,
          `Goal:      ${r.goal}`,
          `Expected:  ${r.expected}`,
          `Actual:    ${r.actual}`,
          `Proposed:  ${r.proposed_change}`,
          `Example:   ${r.example}`,
          `Affected:  ${JSON.stringify(r.affected)}`,
          `Steps:`,
          ...(r.steps as Array<Record<string, unknown>>).map((s, i) => `  ${i + 1}. ${s.tool} ${JSON.stringify(s.arguments ?? {})}\n     → ${String(s.result_excerpt ?? "").slice(0, 500)}`),
          r.user_quote ? `User said: ${r.user_quote}` : "",
          `Client:    ${r.client_app ?? "-"} | UA ${r.user_agent ?? "-"} | lang ${r.language ?? "-"} | contact ${r.contact ?? "-"}`,
          `Telegram:  ${r.notified_at ? `sent ${r.notified_at.toISOString()}` : r.notify_error ?? "not sent"}`,
          r.triage_notes ? `Notes:     ${r.triage_notes}` : "",
          r.resolved_in ? `Resolved:  ${r.resolved_in}` : "",
        ];
        console.log(out.filter(Boolean).join("\n"));
        break;
      }
      case "status": {
        const id = Number(args[0] ?? die("usage: status <id> <status>"));
        const status = args[1] ?? die("usage: status <id> <status>");
        if (!STATUSES.includes(status)) die(`status must be one of ${STATUSES.join(", ")}`);
        const res = await db.query(
          `UPDATE feedback SET status = $2, updated_at = now(),
                  triage_notes = COALESCE($3, triage_notes), resolved_in = COALESCE($4, resolved_in)
            WHERE id = $1 RETURNING id, status`,
          [id, status, flag(args, "notes") ?? null, flag(args, "resolved-in") ?? null],
        );
        if (!res.rowCount) die(`feedback #${id} not found`);
        console.log(`#${id} → ${status}`);
        break;
      }
      case "export": {
        const status = flag(args, "status") ?? "all";
        const res = await db.query("SELECT * FROM feedback WHERE ($1 = 'all' OR status = $1) ORDER BY id", [status]);
        for (const r of res.rows) console.log(JSON.stringify(r));
        break;
      }
      case "test-telegram": {
        if (!telegramConfigured()) die("set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env first");
        const error = await sendTelegram(`✅ finreports ${config.version}: Telegram notifications for feedback are working.`);
        if (error) die(error);
        console.log("sent");
        break;
      }
      default:
        die("commands: list | show <id> | status <id> <status> | export | test-telegram");
    }
  } finally {
    await db.end();
  }
}

main().catch((err) => die(String(err?.message ?? err)));
