import pg from "pg";
import { config } from "./config.js";

// Return int8/numeric as JS numbers where safe; keep everything else as-is.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => {
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : v;
});

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolMax,
  idleTimeoutMillis: 30_000,
  application_name: "finreports",
});

pool.on("error", (err) => {
  console.error("[db] idle client error", err);
});

export type Row = Record<string, unknown>;

export interface QueryResult {
  columns: string[];
  rows: Row[];
  row_count: number;
}

/**
 * Every query from the public server runs inside a READ ONLY transaction with a local
 * statement timeout, on top of the finreports_ro role's own defaults. Belt and braces:
 * even if the role were misconfigured, nothing here can write.
 */
export async function readOnly(sql: string, params: unknown[] = []): Promise<QueryResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${Math.max(1, config.queryTimeoutMs | 0)}`);
    const res = await client.query(sql, params);
    await client.query("COMMIT");
    return {
      columns: res.fields.map((f) => f.name),
      rows: res.rows as Row[],
      row_count: res.rowCount ?? res.rows.length,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function ping(): Promise<boolean> {
  try {
    await readOnly("SELECT 1");
    return true;
  } catch {
    return false;
  }
}
