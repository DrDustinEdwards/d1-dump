import { JSON_TYPE, isLockRefusal, listPages, putSmall, retried } from "./r2.js";
import { DAY_MS, stampHealth, type BackupHealth } from "./runs.js";
import type { R2FilesLike, R2ObjectLike } from "./types.js";

export const FILES_PREFIX = "files/";
export const FILES_COMPLETE = "_complete.json";
const FILES_PROGRESS = "_progress.json";
// The source etag of the version a backup copy holds, kept in the copy's customMetadata.
// Compared with the source's etag as listed, so a multipart etag compares as well as any.
export const SOURCE_ETAG = "d1-dump-source-etag";
export const DEFAULT_KEEP_DELETED_DAYS = 30;
export const DEFAULT_MAX_OBJECTS = 1000;
export const DEFAULT_TIME_BUDGET_MS = 300_000;

export interface FilesOptions {
  // The source's name in the backup: its copies go under files/<name>/.
  name: string;
  // Only source keys that start with this ("" for the whole bucket, the default). A copy keeps the
  // source's whole key, files/<name>/<key>, and copies under files/<name>/ outside the prefix are
  // neither checked nor removed. Lets one bucket's irreplaceable part be backed up without the rest.
  prefix?: string;
  // An object gone from the source is kept this long after it is first seen gone, then removed.
  keepDeletedDays?: number;
  // A source that lists nothing while the backup holds copies is refused, since a wrong binding or prefix looks the
  // same and would start the clock on every copy. true says the source really was emptied.
  allowEmptySource?: boolean;
  // Copies and removals one run may make, and how long it may take. A run that reaches
  // either stops, saves where it was, and the next run carries the pass on from there.
  maxObjects?: number;
  timeBudgetMs?: number;
  now?: Date;
}

// Totals for one pass, which may take several runs.
export interface FilesCounts {
  // Source objects examined.
  objects: number;
  copied: number;
  // Already held at the source's etag.
  skipped: number;
  // Listed in the source but gone before it could be read.
  gone: number;
  // Gone from the source and still inside keepDeletedDays.
  kept_deleted: number;
  removed: number;
  // A copy or removal a bucket lock refused; the next pass tries again.
  locked: number;
  // Source keys that are the backup's own bookkeeping names, which cannot be copied.
  reserved: number;
}

export interface FilesComplete extends FilesCounts {
  started_at: string;
  finished_at: string;
}

interface Progress {
  started_at: string | null;
  // The last source key the pass handled; null starts a new pass.
  after: string | null;
  counts: FilesCounts;
  // Source key -> when it was first seen gone. `missing` is the last whole pass's, read;
  // `seen_missing` is this pass's, written, and replaces it when the pass completes.
  missing: Record<string, string>;
  seen_missing: Record<string, string>;
}

export interface FilesResult {
  name: string;
  // Whether this run finished the pass and wrote _complete.json.
  complete: boolean;
  // This run's copies and removals, and the pass's totals so far.
  worked: number;
  counts: FilesCounts;
  // Source keys met this run that could not be copied because they are the backup's own
  // names. A pass that met one is not marked complete, so health warns.
  reserved: string[];
}

const zero = (): FilesCounts => ({
  objects: 0,
  copied: 0,
  skipped: 0,
  gone: 0,
  kept_deleted: 0,
  removed: 0,
  locked: 0,
  reserved: 0,
});

// R2 lists keys in UTF-8 byte order, which a JavaScript string comparison does not follow
// past the Basic Multilingual Plane.
const utf8 = new TextEncoder();
export function compareKeys(a: string, b: string): number {
  const x = utf8.encode(a);
  const y = utf8.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

export async function* listFrom(
  bucket: R2FilesLike,
  prefix: string,
  startAfter: string | undefined,
): AsyncGenerator<R2ObjectLike> {
  const list = (cursor: string | undefined) =>
    bucket.list({
      prefix,
      cursor,
      startAfter: cursor ? undefined : startAfter,
      include: ["httpMetadata", "customMetadata"],
    });
  for await (const page of listPages(list)) yield* page.objects;
}

export function filesBase(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name))
    throw new Error(
      `d1-dump: a files backup name is letters, digits, '.', '_' and '-', not ${JSON.stringify(name)}`,
    );
  return `${FILES_PREFIX}${name}/`;
}

export const ownKeys = (base: string) =>
  new Set([`${base}${FILES_PROGRESS}`, `${base}${FILES_COMPLETE}`]);

async function readProgress(backup: R2FilesLike, key: string): Promise<Progress | null> {
  const obj = await retried(() => backup.get(key));
  return obj ? (JSON.parse(await obj.text()) as Progress) : null;
}

// Copies every object of `source` into `backup` under files/<name>/<key>, with its
// httpMetadata and customMetadata, streaming each body. An object whose copy already
// carries its etag is skipped, so a nightly pass copies only what changed. The source is
// walked in key order beside the backup's copies, so a copy with no source object is found
// in the same walk: it is kept keepDeletedDays from when it was first seen gone, then removed.
//
// A run stops at maxObjects copies and removals or at timeBudgetMs, saving the last key it
// handled in files/<name>/_progress.json, and the next run goes on from that key. A key is a
// safer place to resume than a list cursor, which is not documented to outlive a run. When
// the walk reaches the end it writes files/<name>/_complete.json with the pass's times and
// counts, which filesHealth reads.
//
// Nothing here reads or writes the source except its list and get. A copy or removal that a
// bucket lock refuses (R2 error 10069) is counted in `locked` and tried again next pass; any
// other failure throws, leaving the progress of the last saved run.
export async function backupFiles(
  source: R2FilesLike,
  backup: R2FilesLike,
  options: FilesOptions,
): Promise<FilesResult> {
  const { name } = options;
  const base = filesBase(name);
  const keepDays = options.keepDeletedDays ?? DEFAULT_KEEP_DELETED_DAYS;
  // A figure that is not a number compares false below, which would remove every gone copy at once.
  if (typeof keepDays !== "number" || !(keepDays >= 0))
    throw new Error(`d1-dump: keepDeletedDays is a number of days, 0 or more, not ${keepDays}`);
  const keepMs = keepDays * DAY_MS;
  const maxObjects = options.maxObjects ?? DEFAULT_MAX_OBJECTS;
  const deadline = Date.now() + (options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS);
  const now = options.now ?? new Date();
  const progressKey = `${base}${FILES_PROGRESS}`;
  const completeKey = `${base}${FILES_COMPLETE}`;
  const own = ownKeys(base);

  const saved = await readProgress(backup, progressKey);
  const progress: Progress =
    saved && saved.after !== null
      ? saved
      : {
          started_at: now.toISOString(),
          after: null,
          counts: zero(),
          missing: saved?.missing ?? {},
          seen_missing: {},
        };
  // Without a prototype, so a key named __proto__ is recorded like any other.
  progress.seen_missing = Object.assign(Object.create(null), progress.seen_missing);
  const { counts } = progress;
  const reserved: string[] = [];
  let worked = 0;

  const prefix = options.prefix ?? "";
  const sources = listFrom(source, prefix, progress.after ?? undefined);
  const copies = listFrom(
    backup,
    `${base}${prefix}`,
    progress.after === null ? undefined : `${base}${progress.after}`,
  );
  let s = await sources.next();
  let b = await copies.next();
  const nextCopy = async () => {
    do b = await copies.next();
    while (!b.done && own.has(b.value.key));
  };
  if (!b.done && own.has(b.value.key)) await nextCopy();
  if (progress.after === null && s.done && !b.done && !options.allowEmptySource)
    throw new Error(
      `d1-dump: the source of ${name} lists no objects, but the backup holds copies of it, so none was marked gone; check the binding and the prefix, or pass allowEmptySource if the source really is empty`,
    );

  const locking = async (work: () => Promise<unknown>): Promise<boolean> => {
    worked++;
    try {
      await retried(work);
      return true;
    } catch (err) {
      if (!isLockRefusal(err)) throw err;
      counts.locked++;
      return false;
    }
  };

  while (!s.done || !b.done) {
    if (worked >= maxObjects || Date.now() >= deadline) {
      await putSmall(backup, progressKey, JSON.stringify(progress), JSON_TYPE);
      return { name, complete: false, worked, counts, reserved };
    }
    const copyKey = b.done ? null : b.value.key.slice(base.length);
    const order = s.done ? 1 : copyKey === null ? -1 : compareKeys(s.value.key, copyKey);
    const key = order <= 0 ? (s.value as R2ObjectLike).key : (copyKey as string);

    if (order > 0) {
      // A copy whose source object is gone.
      // An own entry only: a key named constructor would otherwise read Object's, which is no date.
      const since = Object.hasOwn(progress.missing, key)
        ? progress.missing[key]
        : now.toISOString();
      if (now.getTime() - Date.parse(since) < keepMs) {
        progress.seen_missing[key] = since;
        counts.kept_deleted++;
      } else if (await locking(() => backup.delete(`${base}${key}`))) {
        counts.removed++;
      } else {
        progress.seen_missing[key] = since;
      }
      await nextCopy();
    } else {
      const listed = s.value as R2ObjectLike;
      counts.objects++;
      if (key === FILES_PROGRESS || key === FILES_COMPLETE) {
        counts.reserved++;
        reserved.push(key);
      } else if (
        order === 0 &&
        (b.value as R2ObjectLike).customMetadata?.[SOURCE_ETAG] === listed.etag
      ) {
        counts.skipped++;
      } else {
        // Read again rather than trusting the listing: what is copied is what get returns.
        // A body can be read once, so a retried copy gets the object again.
        let gone = false;
        const written = await locking(async () => {
          const obj = await source.get(key);
          gone = !obj;
          if (obj)
            await backup.put(`${base}${key}`, obj.body, {
              httpMetadata: obj.httpMetadata,
              customMetadata: { ...obj.customMetadata, [SOURCE_ETAG]: obj.etag },
            });
        });
        if (gone) counts.gone++;
        else if (written) counts.copied++;
      }
      s = await sources.next();
      if (order === 0) await nextCopy();
    }
    progress.after = key;
  }

  const complete = counts.reserved === 0;
  if (complete) {
    const finished: FilesComplete = {
      started_at: progress.started_at ?? now.toISOString(),
      finished_at: now.toISOString(),
      ...counts,
    };
    await putSmall(backup, completeKey, JSON.stringify(finished), JSON_TYPE);
  }
  const next: Progress = {
    started_at: null,
    after: null,
    counts: zero(),
    missing: progress.seen_missing,
    seen_missing: {},
  };
  await putSmall(backup, progressKey, JSON.stringify(next), JSON_TYPE);
  return { name, complete, worked, counts, reserved };
}

// The age of the newest complete files pass, in backupHealth's shape, for /health. Never throws.
export async function filesHealth(
  backup: R2FilesLike,
  options: { name: string; now?: Date; staleHours?: number },
): Promise<BackupHealth> {
  return stampHealth(
    async () => {
      const obj = await backup.get(`${FILES_PREFIX}${options.name}/${FILES_COMPLETE}`);
      return obj ? (JSON.parse(await obj.text()) as FilesComplete).finished_at : null;
    },
    {
      ...options,
      what: "files pass",
      unreadable: "files backup freshness unreadable",
      none: `no complete files pass of ${options.name} found`,
    },
  );
}
