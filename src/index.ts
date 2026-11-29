import { config } from "./config.js";
import { pool } from "./db.js";
import { buildApp } from "./http/app.js";

const app = await buildApp();

const shutdown = async (signal: string) => {
  app.log.info(`${signal} received, shutting down`);
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

await app.listen({ host: config.host, port: config.port });
app.log.info(`finreports ${config.version} listening on http://${config.host}:${config.port}`);
