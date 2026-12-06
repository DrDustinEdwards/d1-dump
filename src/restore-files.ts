import {
  DEFAULT_MAX_OBJECTS,
  DEFAULT_TIME_BUDGET_MS,
  SOURCE_ETAG,
  compareKeys,
  filesBase,
  listFrom,
  ownKeys,
} from "./files.js";
import type { R2FilesLike } from "./types.js";

// Putting a files backup back (restoreFiles), apart from the backup and its health in files.ts.

export interface RestoreFilesOptions {
  // The files backup to restore from: the copies under files/<name>/.
  name: string;
  // Only keys starting with this, as the source named them ("" for the whole backup).
  prefix?: string;
  // False (the default) is a dry run: nothing is written, and the result says what would be.
  apply?: boolean;
  // A target object that exists and differs from its copy is left alone unless this is set.
  overwrite?: boolean;
  // Go on from a key a stopped run returned in `after`.
  after?: string;
  // Writes one run may make, and how long it may take (backupFiles' defaults).
  maxObjects?: number;
  timeBudgetMs?: number;
}

export interface RestoreFilesCounts {
  // Copies examined.
  objects: number;
  // Absent from the target: restored, or would be on a dry run.
  missing: number;
  // Present in the target at the copy's source etag: nothing to do.
  same: number;
  // Present with other bytes: left alone, or overwritten (or would be) with `overwrite`.
  differs: number;
  // Writes made (always 0 on a dry run).
  written: number;
}

export interface RestoreFilesResult {
  name: string;
  applied: boolean;
  // Whether the walk reached the end. If not, run again with `after`.
  complete: boolean;
  after: string | null;
  counts: RestoreFilesCounts;
  // The first 100 keys restored or that would be, and the first 100 that differ.
  restore: string[];
  differ: string[];
}

const LISTED = 100;

// Copies a files backup's copies back into a bucket: files/<name>/<key> to <key>, with the
// httpMetadata and customMetadata it was backed up with (less d1-dump's own etag field), each
// body streamed. A dry run unless `apply` is true. A key already in the target at the same
// version is left; one that differs is left unless `overwrite` is set, so a restore into the
// live bucket only puts back what is missing. The target is walked beside the copies in key
// order, so it is listed once rather than read per key. Like backupFiles, a run stops at
// maxObjects writes or timeBudgetMs and returns `after` to go on from.
export async function restoreFiles(
  backup: R2FilesLike,
  target: R2FilesLike,
  options: RestoreFilesOptions,
): Promise<RestoreFilesResult> {
  const { name, prefix = "", apply = false, overwrite = false } = options;
  const base = filesBase(name);
  const own = ownKeys(base);
  const maxObjects = options.maxObjects ?? DEFAULT_MAX_OBJECTS;
  const deadline = Date.now() + (options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS);
  const counts: RestoreFilesCounts = { objects: 0, missing: 0, same: 0, differs: 0, written: 0 };
  const restore: string[] = [];
  const differ: string[] = [];
  let after = options.after ?? null;

  const copies = listFrom(
    backup,
    `${base}${prefix}`,
    after === null ? undefined : `${base}${after}`,
  );
  const targets = listFrom(target, prefix, after ?? undefined);
  let t = await targets.next();
  for await (const copy of copies) {
    if (own.has(copy.key)) continue;
    if (counts.written >= maxObjects || Date.now() >= deadline) {
      return { name, applied: apply, complete: false, after, counts, restore, differ };
    }
    const key = copy.key.slice(base.length);
    while (!t.done && compareKeys(t.value.key, key) < 0) t = await targets.next();
    const held = !t.done && t.value.key === key ? t.value : null;
    counts.objects++;
    let write = false;
    if (!held) {
      counts.missing++;
      // Listed now only on a dry run; an applied run lists a key once it is written.
      if (!apply && restore.length < LISTED) restore.push(key);
      write = true;
    } else if (held.etag === copy.customMetadata?.[SOURCE_ETAG]) {
      counts.same++;
    } else {
      counts.differs++;
      if (differ.length < LISTED) differ.push(key);
      write = overwrite;
    }
    if (write && apply) {
      const obj = await backup.get(copy.key);
      // A copy listed but gone when read was not restored: an incomplete restore must not report itself complete.
      if (!obj)
        throw new Error(
          `d1-dump: the backup copy ${copy.key} was listed but could not be read; ${counts.written} written so far, ${key} not restored. Run again to go on`,
        );
      const { [SOURCE_ETAG]: _etag, ...customMetadata } = obj.customMetadata ?? {};
      await target.put(key, obj.body, { httpMetadata: obj.httpMetadata, customMetadata });
      counts.written++;
      if (!held && restore.length < LISTED) restore.push(key);
    }
    after = key;
  }
  return { name, applied: apply, complete: true, after: null, counts, restore, differ };
}
