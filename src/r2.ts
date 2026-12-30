import { CHUNK_BYTES, checksumOf, chunkDigest, combineDigests } from "./checksum.js";
import { GZIP_TYPE, checkTableBytes } from "./gzip.js";
import type { R2Like, R2UploadedPartLike } from "./types.js";

// R2 requires every part except the last to be the same size, and at least 5 MiB. The checksum's chunks are these parts.
const MULTIPART_PART_BYTES = CHUNK_BYTES;
// R2's bulk delete refuses more than 1000 keys in one call rather than truncating.
const R2_DELETE_MAX = 1000;

export const JSON_TYPE = { httpMetadata: { contentType: "application/json" } };

// An R2 error (developers.cloudflare.com/r2/api/error-codes/): the Workers binding throws an R2Error carrying
// the code as `code` and at the end of its message, with the error's name or text before it.
function isR2Error(err: unknown, code: number, text: string): boolean {
  if (typeof err !== "object" || err === null) return false;
  if ((err as { code?: unknown }).code === code) return true;
  const message = (err as { message?: unknown }).message;
  return typeof message === "string" && (message.includes(`(${code})`) || message.includes(text));
}

// 10069: a delete or overwrite of an object a bucket lock rule still holds.
export const isLockRefusal = (err: unknown) => isR2Error(err, 10069, "ObjectLockedByBucketPolicy");

// 10058: an object written again too fast, about one write a second per key (two overlapping runs write the
// same pointer and progress objects). 10001 and 10043: R2's own internal error and unavailability, whose
// documented answer is to retry.
const isPassingRefusal = (err: unknown) =>
  isR2Error(err, 10058, "Reduce your concurrent request rate") ||
  isR2Error(err, 10001, "We encountered an internal error") ||
  isR2Error(err, 10043, "ServiceUnavailable");
const RETRIES = 4;
const RETRY_PAUSE_MS = 500;

/** Runs an R2 call, again after a pause (doubling each time) while R2 refuses it for a reason that passes. The call must be safe to repeat. */
export async function retried<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (attempt >= RETRIES || !isPassingRefusal(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS * 2 ** attempt));
    }
  }
}

/** Writes a small object. Answers what the put answered: null when an onlyIf did not hold. */
export const putSmall = <O>(
  bucket: { put(key: string, value: string | Uint8Array, options?: O): Promise<unknown> },
  key: string,
  value: string | Uint8Array,
  options?: O,
): Promise<unknown> => retried(() => bucket.put(key, value, options));

/**
 * Writes one object and returns its checksum. An object of one chunk is also sent with its SHA-256, which R2
 * checks against what it received (developers.cloudflare.com/r2/api/workers/workers-api-reference/, put options).
 */
export async function putChecked(
  bucket: R2Like,
  key: string,
  value: string | Uint8Array,
  options: { httpMetadata?: { contentType?: string } },
): Promise<string> {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const checksum = await checksumOf(bytes);
  const whole = checksum.startsWith("sha256:") ? checksum.slice("sha256:".length) : undefined;
  await putSmall(bucket, key, bytes, { ...options, ...(whole ? { sha256: whole } : {}) });
  return checksum;
}

// Writes `head`, then the rows a page at a time, then "]}", as one object: a single put when it fits one part
// (most tables, so a small table costs one R2 call, not three), a multipart upload otherwise.
// The bytes equal JSON.stringify of the whole object, holding at most one part and one
// page in memory. With `gzip` the same bytes are compressed as they stream, and the object
// holds the gzip of them. Past `maxBytes` of JSON the write stops and throws, and nothing is left in the bucket.
export async function putJsonStreamed(
  bucket: R2Like,
  key: string,
  head: string,
  pages: AsyncIterable<unknown[]>,
  gzip = false,
  maxBytes?: number,
): Promise<{ rows: number; checksum: string }> {
  const type = gzip ? GZIP_TYPE : JSON_TYPE;
  let upload: Awaited<ReturnType<R2Like["createMultipartUpload"]>> | undefined;
  const parts: R2UploadedPartLike[] = [];
  const encoder = new TextEncoder();
  let part = new Uint8Array(MULTIPART_PART_BYTES);
  let filled = 0;
  let rows = 0;
  const digests: Uint8Array[] = [];
  const flush = async () => {
    const bytes = part.slice(0, filled);
    digests.push(await chunkDigest(bytes));
    const to = (upload ??= await retried(() => bucket.createMultipartUpload(key, type)));
    parts.push(await retried(() => to.uploadPart(parts.length + 1, bytes)));
    part = new Uint8Array(MULTIPART_PART_BYTES);
    filled = 0;
  };
  const append = async (input: Uint8Array) => {
    let bytes = input;
    while (bytes.length > 0) {
      const n = Math.min(bytes.length, MULTIPART_PART_BYTES - filled);
      part.set(bytes.subarray(0, n), filled);
      filled += n;
      bytes = bytes.subarray(n);
      if (filled === MULTIPART_PART_BYTES) await flush();
    }
  };
  const gz = gzip ? new CompressionStream("gzip") : null;
  const gzWriter = gz?.writable.getWriter();
  const pump = gz
    ? (async () => {
        const reader = gz.readable.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            await append(value);
          }
        } catch (err) {
          // A part the bucket refused: the writer is blocked on a reader that has stopped, so canceling the reader fails it too.
          await reader.cancel(err).catch(() => {});
          throw err;
        }
      })()
    : null;
  pump?.catch(() => {});
  let size = 0;
  const write = async (text: string) => {
    const bytes = encoder.encode(text);
    size += bytes.length;
    checkTableBytes(key, size, maxBytes);
    if (gzWriter) await gzWriter.write(bytes);
    else await append(bytes);
  };
  try {
    await write(head);
    for await (const page of pages) {
      for (const row of page) {
        await write((rows === 0 ? "" : ",") + JSON.stringify(row));
        rows++;
      }
    }
    await write("]}");
    if (gzWriter) {
      await gzWriter.close();
      await pump;
    }
    const to = upload;
    if (!to) return { rows, checksum: await putChecked(bucket, key, part.slice(0, filled), type) };
    if (filled > 0) await flush();
    await retried(() => to.complete(parts));
    return { rows, checksum: await combineDigests(digests) };
  } catch (err) {
    await gzWriter?.abort(err).catch(() => {});
    // The abort's own failure is reported with the cause, never in place of it.
    await upload?.abort().catch((abortErr: unknown) => {
      throw new AggregateError(
        [err, abortErr],
        `d1-dump: writing ${key} failed, and so did aborting its upload`,
      );
    });
    throw err;
  }
}

export async function* listPages<P extends { truncated: boolean; cursor?: string }>(
  list: (cursor: string | undefined) => Promise<P>,
): AsyncGenerator<P> {
  let cursor: string | undefined;
  do {
    const page = await retried(() => list(cursor));
    yield page;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export async function listAllKeys(bucket: R2Like, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  for await (const page of listPages((cursor) => bucket.list({ prefix, cursor })))
    for (const obj of page.objects) keys.push(obj.key);
  return keys;
}

export async function deleteInChunks(bucket: R2Like, keys: string[]): Promise<number> {
  for (let i = 0; i < keys.length; i += R2_DELETE_MAX)
    await retried(() => bucket.delete(keys.slice(i, i + R2_DELETE_MAX)));
  return keys.length;
}
