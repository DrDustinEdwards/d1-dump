import { COMPLETE_MARKER, DEFAULT_PREFIX } from "./dump.js";
import { deleteInChunks, isLockRefusal, retried } from "./r2.js";
import { DAY_MS, dayOf, mondayOf, newestFirst, runsOf } from "./runs.js";
import type { R2Like } from "./types.js";

// Which dumps to keep and deleting the rest, apart from finding and judging the newest one in runs.ts.
export const DEFAULT_RETENTION_DAYS = 90;
export const DEFAULT_MIN_KEPT = 14;

// kept: runs retention keeps. pruned: stale runs deleted. locked: stale runs a bucket lock
// rule refused to delete, left in place for a later prune; kept + pruned + locked is
// every run under the prefix.
export interface PruneResult {
  kept: number;
  pruned: number;
  locked: number;
}

// Graduated retention, the default (capsid/rulings/shared-homes-2026-10-06.md): the
// newest complete run of each of the last `daily` UTC days, of each of the last
// `weekly` ISO weeks (Monday to Sunday) and of each of the last `monthly` calendar
// months, counting the current one in each case. The three sets overlap, so the default
// 14 + 8 + 6 keeps about 25 runs from a daily history and reaches back six months.
export interface RetentionPolicy {
  daily: number;
  weekly: number;
  monthly: number;
}
export const DEFAULT_RETENTION: RetentionPolicy = { daily: 14, weekly: 8, monthly: 6 };

function wantedKeys(
  now: Date,
  policy: RetentionPolicy,
): { days: Set<string>; weeks: Set<string>; months: Set<string> } {
  const today = Date.parse(`${dayOf(now.getTime())}T00:00:00.000Z`);
  const days = new Set<string>();
  for (let k = 0; k < policy.daily; k++) days.add(dayOf(today - k * DAY_MS));
  const thisMonday = Date.parse(`${mondayOf(dayOf(today))}T00:00:00.000Z`);
  const weeks = new Set<string>();
  for (let k = 0; k < policy.weekly; k++) weeks.add(dayOf(thisMonday - k * 7 * DAY_MS));
  const months = new Set<string>();
  const here = new Date(today);
  for (let k = 0; k < policy.monthly; k++) {
    months.add(
      new Date(Date.UTC(here.getUTCFullYear(), here.getUTCMonth() - k, 1))
        .toISOString()
        .slice(0, 7),
    );
  }
  return { days, weeks, months };
}

export interface RunRef {
  id: string;
  complete: boolean;
}

export interface SelectOptions {
  now?: Date;
  policy?: RetentionPolicy;
  retentionDays?: number;
  minKept?: number;
}

// Which runs retention deletes, from a list of run ids and the time. Pure: no bucket, no
// disk, so a caller that holds its runs some other way (a directory of run folders) uses
// the same rule pruneDumps does. With no retentionDays or minKept it applies the
// graduated policy (options.policy, DEFAULT_RETENTION). Passing retentionDays or minKept
// asks for the older flat rule instead: a run older than retentionDays is deleted whole,
// except that the minKept newest COMPLETE runs are kept whatever their age.
//
// Either way: the newest complete run is never pruned; an incomplete run holds no slot
// and is kept only while it is inside the daily window (flat: inside retentionDays), so
// it stays as evidence for a while and then ages out; and nothing is selected while no
// complete run exists, since that is what an emptied or misbound bucket looks like.
// Returns the ids to delete, newest first; the input order does not matter.
export function selectStaleRuns(runs: RunRef[], options: SelectOptions = {}): string[] {
  const now = options.now ?? new Date();
  const sorted = [...runs].sort((x, y) => newestFirst(x.id, y.id));
  const complete = sorted.filter((r) => r.complete);
  if (complete.length === 0) return [];

  let stale: RunRef[];
  if (options.retentionDays !== undefined || options.minKept !== undefined) {
    const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
    const minKept = options.minKept ?? DEFAULT_MIN_KEPT;
    const floor = new Set([
      complete[0].id,
      ...complete.slice(0, Math.max(0, Math.floor(minKept) || 0)).map((r) => r.id),
    ]);
    const cutoffDay = new Date(now.getTime() - retentionDays * DAY_MS).toISOString().slice(0, 10);
    stale = sorted.filter((r) => !floor.has(r.id) && r.id.slice(0, 10) < cutoffDay);
  } else {
    const policy = options.policy ?? DEFAULT_RETENTION;
    const { days, weeks, months } = wantedKeys(now, policy);
    const keep = new Set<string>([complete[0].id]);
    // `complete` is newest first, so the first run seen for a key is the newest of it.
    const seenDay = new Set<string>();
    const seenWeek = new Set<string>();
    const seenMonth = new Set<string>();
    for (const r of complete) {
      const day = r.id.slice(0, 10);
      const week = mondayOf(day);
      const month = day.slice(0, 7);
      if (days.has(day) && !seenDay.has(day)) keep.add(r.id);
      if (weeks.has(week) && !seenWeek.has(week)) keep.add(r.id);
      if (months.has(month) && !seenMonth.has(month)) keep.add(r.id);
      seenDay.add(day);
      seenWeek.add(week);
      seenMonth.add(month);
    }
    stale = sorted.filter((r) => !keep.has(r.id) && !(!r.complete && days.has(r.id.slice(0, 10))));
  }
  return stale.map((r) => r.id);
}

// Prunes dumps in a bucket: selectStaleRuns over the runs under the prefix, each stale run
// deleted whole. A run is deleted marker first, in its own call, then the rest, so a run
// that is only partly deleted is never left looking complete. A run whose delete a bucket
// lock refuses is skipped and counted in `locked`, and the prune goes on to the next run;
// it is selected again by a later prune and goes once the lock has aged off it. Any other
// delete failure throws.
export async function pruneDumps(
  bucket: R2Like,
  options: {
    prefix?: string;
    now?: Date;
    policy?: RetentionPolicy;
    retentionDays?: number;
    minKept?: number;
  } = {},
): Promise<PruneResult> {
  const prefix = options.prefix ?? DEFAULT_PREFIX;
  const runs = await runsOf(bucket, prefix);
  const gone = new Set(selectStaleRuns(runs, options));
  const stale = runs.filter((r) => gone.has(r.id));
  let locked = 0;
  for (const r of stale) {
    const marker = `${prefix}${r.id}/${COMPLETE_MARKER}`;
    try {
      if (r.complete) await retried(() => bucket.delete(marker));
      await deleteInChunks(
        bucket,
        r.keys.filter((k) => k !== marker),
      );
    } catch (err) {
      if (!isLockRefusal(err)) throw err;
      locked++;
    }
  }
  return { kept: runs.length - stale.length, pruned: stale.length - locked, locked };
}
