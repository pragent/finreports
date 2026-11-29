/** The data.gov.ua dataset "Фінансова звітність підприємств (річна)" via its CKAN API. */
import { createWriteStream } from "node:fs";
import { rename } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const DATASET_ID = "6456ef0c-985c-4bb7-bf9d-16831161b416";
const API = `https://data.gov.ua/api/3/action/package_show?id=${DATASET_ID}`;
const UA = "finreports-importer (+https://github.com/pragent/finreports)";

/** Monthly cumulative exports: fin_zvit_<year>_ric_-<from>_<to>.zip, 9 per-form ZIPs inside. */
export const CUMULATIVE = /^fin_zvit_\d{4}_ric_/;

export interface Resource {
  id: string;
  name: string;
  filename: string;
  url: string;
  size: number | null;
  last_modified: string | null;
}

export async function listResources(): Promise<Resource[]> {
  const res = await fetch(API, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`data.gov.ua API HTTP ${res.status}`);
  const body = (await res.json()) as { success: boolean; result: { resources: Array<Record<string, unknown>> } };
  if (!body.success) throw new Error("data.gov.ua API returned success=false");
  return body.result.resources.map((r) => {
    const url = String(r.url);
    return {
      id: String(r.id),
      name: String(r.name ?? ""),
      filename: decodeURIComponent(url.split("/").pop() ?? ""),
      url,
      size: typeof r.size === "number" ? r.size : null,
      last_modified: (r.last_modified as string | null) ?? null,
    };
  });
}

/** Download to `dest` (via a .part file), returns bytes written. */
export async function download(url: string, dest: string): Promise<number> {
  const res = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(60 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`download HTTP ${res.status}: ${url}`);
  let bytes = 0;
  const counted = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>);
  counted.on("data", (c: Buffer) => (bytes += c.length));
  await pipeline(counted, createWriteStream(`${dest}.part`));
  await rename(`${dest}.part`, dest);
  return bytes;
}
