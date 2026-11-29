/** Streaming over ZIP entries with yauzl (no extraction of XML files to disk). */
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";

export interface ZipEntryInfo {
  /** raw entry name (often mojibake: the archives use a legacy code page) */
  name: string;
  size: number;
}

/**
 * The per-form archives inside ДПС exports carry junk after the ZIP (a fragment of an HTML page)
 * declared as the archive comment, with a comment length that does not match. Python's zipfile
 * scans back for the "end of central directory" record and ignores it; yauzl refuses. Our copy
 * is a temporary file, so cut it right after the EOCD record and set the comment length to 0.
 */
async function stripTrailingJunk(path: string): Promise<boolean> {
  const { open: openFile } = await import("node:fs/promises");
  const fh = await openFile(path, "r+");
  try {
    const { size } = await fh.stat();
    const window = Math.min(size, 22 + 0xffff + 1024 * 1024);
    const tail = Buffer.alloc(window);
    await fh.read(tail, 0, window, size - window);
    for (let i = window - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) !== 0x06054b50) continue;
      // sanity: central directory must end where the EOCD starts
      const cdSize = tail.readUInt32LE(i + 12);
      const cdOffset = tail.readUInt32LE(i + 16);
      const eocdAbs = size - window + i;
      if (cdOffset !== 0xffffffff && cdOffset + cdSize !== eocdAbs) continue;
      await fh.write(Buffer.alloc(2), 0, 2, eocdAbs + 20);
      await fh.truncate(eocdAbs + 22);
      return true;
    }
    return false;
  } finally {
    await fh.close();
  }
}

async function open(path: string): Promise<yauzl.ZipFile> {
  try {
    return await openRaw(path);
  } catch (err) {
    if (/Invalid comment length/.test(String((err as Error).message)) && (await stripTrailingJunk(path))) return openRaw(path);
    throw err;
  }
}

function openRaw(path: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) =>
    yauzl.open(path, { lazyEntries: true, autoClose: true, decodeStrings: true, strictFileNames: false }, (err, zf) =>
      err || !zf ? reject(err ?? new Error("cannot open zip")) : resolve(zf),
    ),
  );
}

function readStream(zf: yauzl.ZipFile, entry: yauzl.Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) =>
    zf.openReadStream(entry, (err, stream) => (err || !stream ? reject(err ?? new Error("no stream")) : resolve(stream))),
  );
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/**
 * Visit entries in order. `handle` returns "buffer" to receive the bytes, a file path to have
 * the entry written there, or null to skip it.
 */
export async function walkZip(
  path: string,
  pick: (e: ZipEntryInfo) => "buffer" | { saveTo: string } | null,
  onBuffer: (e: ZipEntryInfo, data: Buffer) => Promise<void>,
  onSaved?: (e: ZipEntryInfo, savedTo: string) => Promise<void>,
): Promise<void> {
  const zf = await open(path);
  await new Promise<void>((resolve, reject) => {
    zf.on("error", reject);
    zf.on("end", resolve);
    zf.on("entry", (entry: yauzl.Entry) => {
      const info = { name: entry.fileName, size: entry.uncompressedSize };
      const action = /\/$/.test(entry.fileName) ? null : pick(info);
      if (!action) {
        zf.readEntry();
        return;
      }
      (async () => {
        const stream = await readStream(zf, entry);
        if (action === "buffer") await onBuffer(info, await readAll(stream));
        else {
          await pipeline(stream, createWriteStream(action.saveTo));
          await onSaved?.(info, action.saveTo);
        }
      })().then(() => zf.readEntry(), reject);
    });
    zf.readEntry();
  });
}
