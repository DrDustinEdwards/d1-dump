import { createReadStream, createWriteStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { cloudflareBucket, cloudflareScratch, type RestBucket } from "./cloudflare.js";
import { COMPLETE_MARKER, DEFAULT_PREFIX, type CompleteMarker } from "./dump.js";
import { assertScratchName, runRestoreDrill, type DrillResult, type Scratch } from "./drill.js";
import { FILES_COMPLETE, FILES_PREFIX, filesBase, ownKeys, restoreFiles } from "./files.js";
import { listAllKeys } from "./r2.js";
import { backupHealth, DEFAULT_STALE_HOURS, latestDump, rotatedDump } from "./runs.js";
import type { D1Like, D1Statement, R2FilesLike, R2Like, R2ObjectLike } from "./types.js";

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

async function saveUnder(root: string, key: string, body: Readable): Promise<void> {
  const path = pathInside(root, key);
  await mkdir(dirname(path), { recursive: true });
  await pipeline(body, createWriteStream(path));
}

const fromWeb = (body: unknown) => Readable.fromWeb(body as NodeReadableStream<Uint8Array>);

// Every file under dir as a "/"-joined key relative to root; a missing directory yields none.
async function walkKeys(root: string, dir: string): Promise<string[]> {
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

type Backend = "sqlite" | "d1";

// sqlite unless d1 is asked for: credentials exported for wrangler never send a dump to Cloudflare
// on their own. Says why, so the drill's output shows which one ran. Asking for d1 without
// credentials is an error.
export function pickBackend(
  asked: string | undefined,
  credentials: boolean,
): { backend: Backend; why: string } | { error: string } {
  if (asked !== undefined && asked !== "sqlite" && asked !== "d1")
    return { error: `--backend is sqlite or d1, not ${JSON.stringify(asked)}` };
  const backend: Backend = asked ?? "sqlite";
  if (backend === "d1" && !credentials)
    return {
      error: "--backend d1 needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the environment",
    };
  return {
    backend,
    why: asked ? "asked for" : "the default; --backend d1 uses a scratch D1 database",
  };
}

// A scratch database in a local SQLite file, for a drill that must hold no Cloudflare
// credential. node:sqlite is built into Node (unflagged since 22.13; this package
// already needs 24.14.1) and carries FTS5. The file lives in a directory of its own,
// named restore-drill-<date>-<pid>, and delete() closes it and removes the directory,
// then checks it is gone.
export function sqliteScratch(): (name: string) => Promise<Scratch> {
  return async (name) => {
    assertScratchName(name);
    const dir = mkdtempSync(join(tmpdir(), `${name}-`));
    const file = join(dir, `${name}.sqlite`);
    const sqlite = new DatabaseSync(file);

    // D1 binds a BLOB as an array of byte values and refuses undefined; SQLite takes bytes.
    const sqlValues = (values: unknown[]): SQLInputValue[] =>
      values.map((v) => (Array.isArray(v) ? Uint8Array.from(v as number[]) : (v as SQLInputValue)));
    const rowsOf = (sql: string, values: unknown[]) =>
      sqlite
        .prepare(sql)
        .all(...sqlValues(values))
        .map((r) => ({ ...r }));

    const statement = (
      sql: string,
      values: unknown[] = [],
    ): D1Statement & { exec(): { results: unknown[] } } => ({
      bind: (...next) => statement(sql, next),
      all: (async <T>() => ({ results: rowsOf(sql, values) as T[] })) as D1Statement["all"],
      run: async () => sqlite.prepare(sql).run(...sqlValues(values)),
      exec: () => ({ results: rowsOf(sql, values) }),
    });
    const db: D1Like = {
      prepare: (sql) => statement(sql),
      // One batch is one transaction, as D1's is: all of it lands or none of it does.
      batch: async <T>(statements: D1Statement[]) => {
        sqlite.exec("BEGIN");
        try {
          const out = statements.map(
            (s) => (s as ReturnType<typeof statement>).exec() as { results: T[] },
          );
          sqlite.exec("COMMIT");
          return out;
        } catch (err) {
          sqlite.exec("ROLLBACK");
          throw err;
        }
      },
    };
    return {
      db,
      delete: async () => {
        sqlite.close();
        rmSync(dir, { recursive: true, force: true });
        if (existsSync(dir)) throw new Error(`${dir} is still there after the delete`);
      },
    };
  };
}

// Downloads the complete run `pick` names (the newest by default), and only that run, into `root` as the
// keys' paths, for a drill through directoryBucket(root). Its objects are the ones its marker
// lists, then the marker. A listed object that is missing is left out, so the drill's own
// checks fail on it. null when the bucket holds no complete run.
async function downloadLatestRun(
  bucket: RestBucket,
  root: string,
  prefix: string = DEFAULT_PREFIX,
  pick: typeof latestDump = latestDump,
): Promise<{ prefix: string; objects: number } | null> {
  const latest = await pick(bucket, { prefix });
  if (!latest) return null;
  const markerKey = `${latest.prefix}${COMPLETE_MARKER}`;
  const marker = JSON.parse(
    (await (await bucket.get(markerKey))?.text()) ?? "{}",
  ) as Partial<CompleteMarker>;
  let objects = 0;
  for (const key of [...(marker.keys ?? []).filter((k) => k !== markerKey), markerKey]) {
    if (!key.startsWith(latest.prefix))
      throw new Error(`d1-dump: ${markerKey} lists ${key}, outside its run`);
    const body = await bucket.stream(key);
    if (!body) continue;
    await saveUnder(root, key, fromWeb(body));
    objects++;
  }
  return { prefix: latest.prefix, objects };
}

export function drillLines(result: DrillResult, backend: string): string[] {
  return [
    `restore drill ${result.ok ? "PASSED" : "FAILED"}: ${result.run ?? "no dump"} into ${result.scratch} (${backend})`,
    ...result.checks.map((c) => `  ${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`),
  ];
}

export interface BucketDrillOptions {
  accountId: string | undefined;
  apiToken: string | undefined;
  bucket: string;
  // Where the runs are in the bucket. Defaults to backups/json/.
  prefix?: string;
  // sqlite unless d1 is asked for: the R2 credentials this needs do not ask for a D1 drill.
  backend?: string;
  maxAgeHours?: number | null;
  newest?: boolean;
  now?: Date;
  fetchImpl?: typeof fetch;
}

// The weekly drill in one call: this week's run of the rotation (rotatedDump, or the newest with `newest`) downloaded
// over the R2 REST API into a temporary directory, drilled, and removed. code is 0 passed, 1 a check failed, 3 could
// not run; the first line says which. The token is sent only as the Authorization header and is never in a line.
export async function drillFromBucket(
  options: BucketDrillOptions,
): Promise<{ code: 0 | 1 | 3; lines: string[] }> {
  const { accountId, apiToken } = options;
  const cannot = (why: string) => ({
    code: 3 as const,
    lines: [`restore drill could not run: ${why}`],
  });
  const picked = pickBackend(options.backend, true);
  if ("error" in picked) return cannot(picked.error);
  const { backend } = picked;
  if (!accountId || !apiToken)
    return cannot(
      "--bucket needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the environment",
    );
  const root = mkdtempSync(join(tmpdir(), "d1-dump-bucket-"));
  try {
    const bucket = cloudflareBucket(accountId, apiToken, options.bucket, options.fetchImpl);
    const rotate = !options.newest;
    const downloaded = await downloadLatestRun(
      bucket,
      root,
      options.prefix,
      rotate ? (b, o) => rotatedDump(b, { ...o, now: options.now }) : latestDump,
    );
    const newest = rotate ? await latestDump(bucket, { prefix: options.prefix }) : null;
    const rotated = rotate && newest !== null && downloaded?.prefix !== newest.prefix;
    const result = await runRestoreDrill(directoryBucket(root), {
      createScratch:
        backend === "d1"
          ? cloudflareScratch(accountId, apiToken, options.fetchImpl)
          : sqliteScratch(),
      prefix: downloaded?.prefix,
      maxAgeHours: rotated ? null : options.maxAgeHours,
    });
    const [, ...checks] = drillLines(result, backend);
    const maxAge = options.maxAgeHours === undefined ? DEFAULT_STALE_HOURS : options.maxAgeHours;
    const stale =
      rotated && maxAge !== null
        ? (
            await backupHealth(bucket, {
              prefix: options.prefix,
              now: options.now,
              staleHours: maxAge,
            })
          ).warning
        : undefined;
    if (rotated && maxAge !== null)
      checks.push(`  ${stale ? "FAIL" : "ok  "} newest: ${stale ?? `${newest.prefix} is fresh`}`);
    const ok = result.ok && !stale;
    return {
      code: ok ? 0 : 1,
      lines: [
        `restore drill ${ok ? "PASSED" : "FAILED"}: ${result.run ?? "no dump"} into ${result.scratch} (${backend})${rotated ? " [rotation]" : ""}`,
        `downloaded ${downloaded ? `${downloaded.objects} objects of ${downloaded.prefix}` : "nothing: no complete run"} from ${options.bucket}`,
        ...checks,
      ],
    };
  } catch (err) {
    return cannot(err instanceof Error ? err.message : String(err));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export interface FilesDrillOptions {
  accountId: string | undefined;
  apiToken: string | undefined;
  bucket: string;
  // The files backups to drill (files/<name>/). Every one the bucket holds when not given.
  names?: string[];
  // Copies restored per backup, spread evenly over its keys. Default 5.
  sample?: number;
  fetchImpl?: typeof fetch;
}

async function digest(path: string): Promise<{ sha256: string; md5: string; bytes: number }> {
  const sha = createHash("sha256");
  const md5 = createHash("md5");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    sha.update(chunk as Buffer);
    md5.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { sha256: sha.digest("hex"), md5: md5.digest("hex"), bytes };
}

// A directory as an R2FilesLike: list and get read the files under root, put writes one. Its
// objects carry no metadata, which the drill does not check.
function directoryFiles(root: string): R2FilesLike {
  const object = (key: string): R2ObjectLike => ({
    key,
    etag: "",
    size: 0,
    httpMetadata: {},
    customMetadata: {},
  });
  return {
    list: async ({ prefix = "", startAfter }) => ({
      objects: (await walkKeys(root, root))
        .filter((k) => k.startsWith(prefix) && (startAfter === undefined || k > startAfter))
        .sort()
        .map(object),
      truncated: false,
    }),
    get: async (key) => {
      const path = pathInside(root, key);
      if (!existsSync(path)) return null;
      return {
        ...object(key),
        body: Readable.toWeb(createReadStream(path)),
        text: () => readFile(path, "utf8"),
      };
    },
    put: (key, value) =>
      saveUnder(
        root,
        key,
        value instanceof Uint8Array || typeof value === "string"
          ? Readable.from([value])
          : fromWeb(value),
      ),
    delete: async () => {
      throw new Error("d1-dump: the drill deletes nothing");
    },
  };
}

// R3, the files drill: for each files backup in the bucket, a sample of its copies is
// downloaded over the R2 REST API, restored with restoreFiles (apply, into a scratch directory,
// never a bucket), and each restored file's bytes are checked against the copy's: the same
// SHA-256 and length, and the MD5 the API's etag names when it is a single-part etag. code is 0
// when every check passes, 1 when one fails (or a named backup holds no copy), 3 when it could
// not run. The token is only the Authorization header, never in a line.
export async function drillFilesFromBucket(
  options: FilesDrillOptions,
): Promise<{ code: 0 | 1 | 3; lines: string[] }> {
  const { accountId, apiToken } = options;
  const sample = options.sample ?? 5;
  const cannot = (why: string) => ({
    code: 3 as const,
    lines: [`files drill could not run: ${why}`],
  });
  if (!accountId || !apiToken)
    return cannot(
      "--bucket needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the environment",
    );
  if (!Number.isInteger(sample) || sample < 1)
    return cannot(`--sample is a whole number from 1, not ${sample}`);
  const scratch = mkdtempSync(join(tmpdir(), "d1-dump-files-"));
  const lines: string[] = [];
  let failed = false;
  try {
    const bucket = cloudflareBucket(accountId, apiToken, options.bucket, options.fetchImpl);
    const all = await listAllKeys(bucket, FILES_PREFIX);
    const found = [
      ...new Set(all.map((k) => k.slice(FILES_PREFIX.length).split("/")[0]).filter(Boolean)),
    ].sort();
    const names = options.names?.length ? options.names : found;
    if (!names.length)
      return {
        code: 0,
        lines: [
          `files drill: ${options.bucket} holds no files backup, so there is nothing to drill`,
        ],
      };
    for (const name of names) {
      const base = filesBase(name);
      const own = ownKeys(base);
      const copies = all.filter((k) => k.startsWith(base) && !own.has(k)).sort();
      if (!copies.length) {
        // A source bucket that is truly empty leaves only the markers. A complete pass that counted
        // no objects is a backup of nothing, which restores trivially; anything else is a missing backup.
        const done = await bucket.get(`${base}${FILES_COMPLETE}`);
        const counted = done ? (JSON.parse(await done.text()) as { objects?: number }) : null;
        if (counted?.objects === 0) {
          lines.push(
            `  ok   ${name}: the last complete pass found no files in the source, so there is nothing to restore`,
          );
          continue;
        }
        failed = true;
        lines.push(`  FAIL ${name}: no copies under ${base}`);
        continue;
      }
      if (!all.includes(`${base}${FILES_COMPLETE}`))
        lines.push(
          `  note ${name}: no complete pass yet (${base}${FILES_COMPLETE}); drilling the copies there are`,
        );
      const step = copies.length / Math.min(sample, copies.length);
      const picked = [
        ...new Set(
          Array.from(
            { length: Math.min(sample, copies.length) },
            (_, i) => copies[Math.floor(i * step)],
          ),
        ),
      ];
      const from = pathInside(scratch, `${name}/backup`);
      const into = pathInside(scratch, `${name}/restored`);
      const held = new Map<string, { etag: string | null }>();
      for (const key of picked) {
        const res = await bucket.response(key);
        if (!res?.body) throw new Error(`${key} was listed and then could not be read`);
        await saveUnder(from, key, fromWeb(res.body));
        held.set(key, {
          etag: res.headers.get("etag")?.replace(/^W\//, "").replace(/"/g, "") ?? null,
        });
      }
      const result = await restoreFiles(directoryFiles(from), directoryFiles(into), {
        name,
        apply: true,
      });
      const restored = result.counts.written === picked.length;
      if (!restored) failed = true;
      lines.push(
        `  ${restored ? "ok  " : "FAIL"} ${name}: restoreFiles wrote ${result.counts.written} of ${picked.length} sampled copies (of ${copies.length})`,
      );
      for (const key of picked) {
        const copy = await digest(pathInside(from, key));
        const target = pathInside(into, key.slice(base.length));
        const back = existsSync(target) ? await digest(target) : null;
        const etag = held.get(key)?.etag ?? null;
        const problems: string[] = [];
        if (!back) problems.push("not restored");
        else {
          if (back.sha256 !== copy.sha256 || back.bytes !== copy.bytes)
            problems.push(
              `restored ${back.bytes} bytes (sha256 ${back.sha256.slice(0, 12)}), the copy has ${copy.bytes} (${copy.sha256.slice(0, 12)})`,
            );
          if (etag && /^[0-9a-f]{32}$/i.test(etag) && etag.toLowerCase() !== back.md5)
            problems.push(`MD5 ${back.md5} is not the etag ${etag}`);
        }
        if (problems.length) failed = true;
        lines.push(
          `    ${problems.length ? "FAIL" : "ok  "} ${key.slice(base.length)}: ${problems.length ? problems.join("; ") : `${back?.bytes} bytes match${etag && /^[0-9a-f]{32}$/i.test(etag) ? " and the etag" : ""}`}`,
        );
      }
    }
    return {
      code: failed ? 1 : 0,
      lines: [
        `files drill ${failed ? "FAILED" : "PASSED"}: ${names.join(", ")} from ${options.bucket}, ${sample} sampled each, restored into a scratch directory`,
        ...lines,
      ],
    };
  } catch (err) {
    return cannot(err instanceof Error ? err.message : String(err));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
