import { createWriteStream } from "node:fs";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { R2Like } from "./types.js";

// Where a stored key lives under root on disk. A key that would land outside root (a "..", an
// absolute name) throws, because keys come from a bucket and a crafted one must not write or
// read anywhere else. Every key-to-path in this file goes through it.
export function pathInside(root: string, key: string): string {
  const base = resolve(root);
  const path = resolve(base, ...key.split("/"));
  if (isAbsolute(key) || !path.startsWith(base + sep))
    throw new Error(`d1-dump: ${key} is outside ${root}`);
  return path;
}

// The value, or `fallback` when the file or directory is not there.
async function unlessMissing<T, F>(read: Promise<T>, fallback: F): Promise<T | F> {
  return read.catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return fallback;
    throw err;
  });
}

export async function saveUnder(root: string, key: string, body: Readable): Promise<void> {
  const path = pathInside(root, key);
  await mkdir(dirname(path), { recursive: true });
  await pipeline(body, createWriteStream(path));
}

export const fromWeb = (body: unknown) => Readable.fromWeb(body as NodeReadableStream<Uint8Array>);

// Every file under dir as a "/"-joined key relative to root; a missing directory yields none.
export async function walkKeys(root: string, dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await unlessMissing(readdir(dir, { withFileTypes: true }), []);
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walkKeys(root, path)));
    else out.push(relative(root, path).split(sep).join("/"));
  }
  return out;
}

// A downloaded dump as an R2Like, read only, for a drill run from Node. `root` holds the
// keys as paths: <root>/backups/json/<run id>/<table>.json. Not exported from the package
// entry, which has to stay free of node: imports so a Worker can bundle it.
export function directoryBucket(root: string): R2Like {
  const readOnly = async (): Promise<never> => {
    throw new Error("d1-dump: a directory bucket is read only");
  };
  return {
    get: async (key) => {
      const bytes = await unlessMissing(readFile(pathInside(root, key)), null);
      if (bytes === null) return null;
      const copy = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
      return { text: async () => bytes.toString("utf8"), arrayBuffer: async () => copy };
    },
    list: async ({ prefix = "" }) => ({
      objects: (await walkKeys(root, root))
        .filter((k) => k.startsWith(prefix))
        .sort()
        .map((key) => ({ key })),
      truncated: false,
    }),
    put: readOnly,
    delete: readOnly,
    createMultipartUpload: readOnly,
  };
}
