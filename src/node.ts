import { createReadStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { cloudflareBucket, cloudflareScratch, type RestBucket } from "./cloudflare.js";
import { COMPLETE_MARKER, DEFAULT_PREFIX, type CompleteMarker } from "./dump.js";
import { runRestoreDrill, type DrillResult } from "./drill.js";
import { FILES_COMPLETE, FILES_PREFIX, filesBase, ownKeys } from "./files.js";
import { restoreFiles } from "./restore-files.js";
import { directoryBucket, fromWeb, pathInside, saveUnder, walkKeys } from "./node-bucket.js";
import { sqliteScratch } from "./node-sqlite.js";
import { listAllKeys } from "./r2.js";
import { latestDump, rotatedDump } from "./runs.js";
import type { R2FilesLike, R2ObjectLike } from "./types.js";

// The drill's Node side, in three files: the directory bucket (node-bucket.ts), the SQLite scratch database
// (node-sqlite.ts) and the drills that use them (here). They stay importable from here.
export { directoryBucket, pathInside } from "./node-bucket.js";
export { sqliteScratch } from "./node-sqlite.js";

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
  // RestoreOptions.maxTableBytes, for a run whose compressed tables are over the default.
  maxTableBytes?: number;
  newest?: boolean;
  now?: Date;
  fetchImpl?: typeof fetch;
}

// The weekly drill in one call: the newest complete run and, unless `newest`, this week's older run of the rotation
// (rotatedDump), each downloaded over the R2 REST API into a temporary directory, drilled, and removed. Only the newest
// is held to maxAgeHours. code is 0 passed, 1 a check failed, 3 could not run; the first line says which. The token is
// sent only as the Authorization header and is never in a line.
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
  const bucket = cloudflareBucket(accountId, apiToken, options.bucket, options.fetchImpl);
  const drill = async (pick: typeof latestDump, maxAgeHours: number | null | undefined) => {
    const root = mkdtempSync(join(tmpdir(), "d1-dump-bucket-"));
    try {
      const downloaded = await downloadLatestRun(bucket, root, options.prefix, pick);
      const result = await runRestoreDrill(directoryBucket(root), {
        createScratch:
          backend === "d1"
            ? cloudflareScratch(accountId, apiToken, options.fetchImpl)
            : sqliteScratch(),
        prefix: downloaded?.prefix,
        maxAgeHours,
        now: options.now,
        restore: { maxTableBytes: options.maxTableBytes },
      });
      const [first, ...checks] = drillLines(result, backend);
      return {
        ok: result.ok,
        lines: [
          first,
          `downloaded ${downloaded ? `${downloaded.objects} objects of ${downloaded.prefix}` : "nothing: no complete run"} from ${options.bucket}`,
          ...checks,
        ],
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  try {
    const newest = await drill(latestDump, options.maxAgeHours);
    const older = options.newest
      ? null
      : await rotatedDump(bucket, { prefix: options.prefix, now: options.now });
    if (!older) return { code: newest.ok ? 0 : 1, lines: newest.lines };
    const turn = await drill(async () => older, null);
    const rotation = turn.lines.map((line, i) => (i === 0 ? `${line} [rotation]` : line));
    // The first line is the verdict: a failed drill leads.
    return {
      code: newest.ok && turn.ok ? 0 : 1,
      lines:
        newest.ok && !turn.ok ? [...rotation, ...newest.lines] : [...newest.lines, ...rotation],
    };
  } catch (err) {
    return cannot(err instanceof Error ? err.message : String(err));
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
