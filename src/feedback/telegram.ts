import { config } from "../config.js";
import type { FeedbackInput } from "./store.js";

const SEVERITY_ICON: Record<string, string> = { blocker: "🔴", major: "🟠", minor: "🟡", suggestion: "🔵" };

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** Telegram HTML message for a new report; stays well under the 4096-char limit. */
export function formatFeedbackMessage(id: number, f: FeedbackInput): string {
  const tools = f.affected.tools?.length ? f.affected.tools.join(", ") : f.steps.map((s) => s.tool).join(", ");
  const lines = [
    `${SEVERITY_ICON[f.severity] ?? "⚪"} <b>Feedback #${id}</b> · ${esc(f.category)} · ${esc(f.severity)}`,
    `<b>${esc(clip(f.title, 200))}</b>`,
    "",
    `<b>Goal:</b> ${esc(clip(f.goal, 500))}`,
    `<b>Expected:</b> ${esc(clip(f.expected, 500))}`,
    `<b>Actual:</b> ${esc(clip(f.actual, 500))}`,
    `<b>Proposed:</b> ${esc(clip(f.proposed_change, 700))}`,
  ];
  if (tools) lines.push(`<b>Tools:</b> ${esc(clip(tools, 200))}`);
  if (f.affected.edrpou?.length) lines.push(`<b>ЄДРПОУ:</b> ${esc(clip(f.affected.edrpou.join(", "), 200))}`);
  if (f.client_app) lines.push(`<b>Client:</b> ${esc(clip(f.client_app, 100))}`);
  lines.push("", `<code>npm run feedback -- show ${id}</code>`);
  return lines.join("\n");
}

export function telegramConfigured(): boolean {
  return Boolean(config.telegramBotToken && config.telegramChatId);
}

/** Returns null on success or an error message; never throws. */
export async function sendTelegram(text: string): Promise<string | null> {
  if (!telegramConfigured()) return "telegram not configured";
  try {
    const res = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: config.telegramChatId,
        text,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) return null;
    const body = await res.text().catch(() => "");
    return `telegram HTTP ${res.status}: ${body.slice(0, 200)}`;
  } catch (err) {
    return `telegram request failed: ${(err as Error).message}`;
  }
}
