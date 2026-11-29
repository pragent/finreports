import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: { QUERY_TIMEOUT_MS: "2000", LOG_LEVEL: "warn" },
    testTimeout: 20_000,
  },
});
