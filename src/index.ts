import { config } from "./config.js";
import { pool } from "./db.js";
import { feedbackPool } from "./feedback/store.js";
import { buildApp } from "./http/app.js";

const app = await buildApp();

let stopping = false;
const shutdown = async (reason: string, code = 0) => {
  if (stopping) return;
  stopping = true;
  app.log.info(`${reason}: shutting down`);
  // Never hang on shutdown: launchd restarts us either way.
  setTimeout(() => process.exit(code || 1), 10_000).unref();
  try {
    await app.close();
    await Promise.allSettled([pool.end(), feedbackPool.end()]);
  } finally {
    process.exit(code);
  }
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

// A bug that escapes a request handler leaves the process in an unknown state: log it and exit
// with an error so launchd (KeepAlive) starts a clean one; the watchdog alerts if it keeps failing.
process.on("uncaughtException", (err) => {
  app.log.fatal({ err }, "uncaught exception");
  void shutdown("uncaughtException", 1);
});
process.on("unhandledRejection", (err) => {
  app.log.fatal({ err }, "unhandled rejection");
  void shutdown("unhandledRejection", 1);
});

await app.listen({ host: config.host, port: config.port });
app.log.info(`finreports ${config.version} listening on http://${config.host}:${config.port}`);
