import { verifyChecksum } from "./checksum.js";
import type { R2Like } from "./types.js";

export const GZIP_TYPE = { httpMetadata: { contentType: "application/gzip" } };

/** Throws when a table's JSON is over `maxBytes`, the most a restore will read from its compressed file. */
export function checkTableBytes(key: string, size: number, maxBytes: number | undefined): void {
  if (maxBytes !== undefined && size > maxBytes)
    throw new Error(
      `d1-dump: ${key} is over ${maxBytes} bytes of JSON, more than a restore reads from a compressed table file; raise maxTableBytes here and on the restore, or exclude the table`,
    );
}

// gzip and gunzip through the platform's streams, which a Worker and Node both have. With `maxBytes`, text over it is refused.
export async function gzipText(text: string, key = "", maxBytes?: number): Promise<Uint8Array> {
  if (maxBytes !== undefined) checkTableBytes(key, new TextEncoder().encode(text).length, maxBytes);
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// A table file past this many decoded bytes cannot be restored in a Worker anyway (README, Size
// limit), and a small object can expand without end, so decompression stops here unless the caller
// names a larger figure. A compressed dump refuses a table over the same figure (DumpOptions.maxTableBytes).
export const MAX_TABLE_BYTES = 64 * 1024 * 1024;

async function gunzipText(
  key: string,
  bytes: ArrayBuffer | Uint8Array,
  maxBytes: number,
): Promise<string> {
  const reader = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"))
    .getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error(
        `d1-dump: ${key} expands past ${maxBytes} bytes; restore it from Node with a larger maxTableBytes`,
      );
    }
    text += decoder.decode(value, { stream: true });
  }
}

// Reads one object of a dump as JSON. A key ending in .gz holds gzip bytes, so a run written with
// `compress` and a run written before it are restored by the same code. With `checksums` (the marker's),
// the stored bytes must hash to the value the marker records for the key, or this throws; a marker
// written before checksums existed has none, and then nothing is checked. A gzip object is read up to
// `maxBytes` decoded bytes and refused past that.
export async function readDumpJson<T>(
  bucket: R2Like,
  key: string,
  missing: (key: string) => string,
  checksums?: Record<string, string>,
  maxBytes: number = MAX_TABLE_BYTES,
): Promise<T> {
  const obj = await bucket.get(key);
  if (!obj) throw new Error(missing(key));
  const gz = key.endsWith(".gz");
  if (!gz && !checksums) return JSON.parse(await obj.text()) as T;
  if (!obj.arrayBuffer) throw new Error(`d1-dump: ${key} cannot be read as bytes from this bucket`);
  const bytes = new Uint8Array(await obj.arrayBuffer());
  if (checksums) await verifyChecksum(key, bytes, checksums[key]);
  return JSON.parse(
    gz ? await gunzipText(key, bytes, maxBytes) : new TextDecoder().decode(bytes),
  ) as T;
}
