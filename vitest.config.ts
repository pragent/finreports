import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Telegram off in tests: feedback e2e inserts a row (then deletes it) but must not notify.
    env: { QUERY_TIMEOUT_MS: "2000", LOG_LEVEL: "warn", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "" },
    testTimeout: 20_000,
  },
});
