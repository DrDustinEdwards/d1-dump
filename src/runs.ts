import {
  COMPLETE_MARKER,
  DEFAULT_PREFIX,
  latestPointerKey,
  pointedRun,
  type CompleteMarker,
} from "./dump.js";
import { listAllKeys, listPages } from "./r2.js";
import type { R2Like } from "./types.js";

// A daily dump plus a 2 hour grace, as Capsid's /health uses.
export const DEFAULT_STALE_HOURS = 26;

// What runIdFor writes. A folder under the prefix with any other name is not a run, so a prune never selects it.
const RUN_ID = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/;

// Run ids sort as their times do, so this is newest first.
export const newestFirst = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);

// Run id -> its keys, newest run first.
export async function runsOf(
  bucket: R2Like,
  prefix: string,
): Promise<Array<{ id: string; keys: string[]; complete: boolean }>> {
  const byRun = new Map<string, string[]>();
  for (const key of await listAllKeys(bucket, prefix)) {
    const id = key.slice(prefix.length).split("/")[0];
    if (!RUN_ID.test(id) || !key.slice(prefix.length).includes("/")) continue;
    byRun.set(id, [...(byRun.get(id) ?? []), key]);
  }
  return [...byRun.entries()]
    .sort(([a], [b]) => newestFirst(a, b))
    .map(([id, keys]) => ({
      id,
      keys,
      complete: keys.includes(`${prefix}${id}/${COMPLETE_MARKER}`),
    }));
}

export interface LatestDump {
  run_id: string;
  prefix: string;
  exported_at: string;
}

// The run ids under a prefix, newest first, from a listing grouped by "/" so that one page names up to 1,000 runs
// however many table files each holds. R2 bills each list call, and listing every key took several pages a call on a
// site with many tables, once per /health read. Null when the bucket does not group (a REST or directory bucket).
async function runIdsOf(bucket: R2Like, prefix: string): Promise<string[] | null> {
  const ids: string[] = [];
  for await (const page of listPages((cursor) => bucket.list({ prefix, cursor, delimiter: "/" }))) {
    if (!page.delimitedPrefixes) return null;
    for (const p of page.delimitedPrefixes) {
      const id = p.slice(prefix.length).replace(/\/$/, "");
      if (id) ids.push(id);
    }
  }
  return ids.sort(newestFirst);
}

async function completeRun(bucket: R2Like, prefix: string, id: string): Promise<LatestDump | null> {
  const marker = await bucket.get(`${prefix}${id}/${COMPLETE_MARKER}`);
  if (!marker) return null;
  const { exported_at } = JSON.parse(await marker.text()) as CompleteMarker;
  return { run_id: id, prefix: `${prefix}${id}/`, exported_at };
}

// The newest complete dump, or null when there is none. Read from the pointer each marker write leaves (two
// gets, no list); the bucket is listed only when the pointer is missing, unreadable or names a run that is no
// longer complete.
export async function latestDump(
  bucket: R2Like,
  options: { prefix?: string } = {},
): Promise<LatestDump | null> {
  const prefix = options.prefix ?? DEFAULT_PREFIX;
  const pointed = await pointedRun(bucket, latestPointerKey(prefix));
  const found = pointed && !pointed.includes("/") && (await completeRun(bucket, prefix, pointed));
  if (found) return found;
  const ids = (await runIdsOf(bucket, prefix)) ?? (await runsOf(bucket, prefix)).map((r) => r.id);
  for (const id of ids) {
    const run = await completeRun(bucket, prefix, id);
    if (run) return run;
  }
  return null;
}

// The runs a rotating drill walks, newest first: the newest, then the newest of each older ISO week and month.
export function rotationIds(ids: string[]): string[] {
  const sorted = [...ids].sort(newestFirst);
  const seen = new Set<string>();
  return sorted.filter((id, i) => {
    const day = id.slice(0, 10);
    const keys = [`w${mondayOf(day)}`, `m${day.slice(0, 7)}`];
    const fresh = i === 0 || keys.some((k) => !seen.has(k));
    for (const k of keys) seen.add(k);
    return fresh;
  });
}

// This week's older run of the rotation: one complete run from the turns after the newest (the next when it is
// incomplete), or null when the bucket holds no older turn. The turns are counted from the oldest, so a new run does
// not move the ones already there, and the week's turn walks on instead of landing on the same run again.
export async function rotatedDump(
  bucket: R2Like,
  options: { prefix?: string; now?: Date } = {},
): Promise<LatestDump | null> {
  const prefix = options.prefix ?? DEFAULT_PREFIX;
  const older = rotationIds(
    (await runIdsOf(bucket, prefix)) ?? (await runsOf(bucket, prefix)).map((r) => r.id),
  )
    .slice(1)
    .reverse();
  const week = Math.floor((options.now ?? new Date()).getTime() / (7 * DAY_MS));
  for (let i = 0; i < older.length; i++) {
    const run = await completeRun(bucket, prefix, older[(week + i) % older.length]);
    if (run) return run;
  }
  return null;
}

// The shape Capsid's /health reports under `backup`, which the console's operations
// page reads as backup.age_hours. A failure to read is a warning, never an exception,
// so a health route that calls this still answers.
export interface BackupHealth {
  last_ok: string | null;
  age_hours: number | null;
  warning?: string;
}

export async function backupHealth(
  bucket: R2Like,
  options: { prefix?: string; now?: Date; staleHours?: number } = {},
): Promise<BackupHealth> {
  return stampHealth(
    async () => (await latestDump(bucket, { prefix: options.prefix }))?.exported_at ?? null,
    {
      ...options,
      what: "dump",
      unreadable: "backup freshness unreadable",
      none: "no complete dump found",
    },
  );
}

// The BackupHealth of a stamp `read` fetches: a failed read or no stamp is a warning, never an exception.
export async function stampHealth(
  read: () => Promise<string | null>,
  options: { what: string; unreadable: string; none: string; now?: Date; staleHours?: number },
): Promise<BackupHealth> {
  let stamp: string | null;
  try {
    stamp = await read();
  } catch (err) {
    return {
      last_ok: null,
      age_hours: null,
      warning: `${options.unreadable}: ${(err instanceof Error ? err.message : String(err)).slice(0, 80)}`,
    };
  }
  if (stamp === null) return { last_ok: null, age_hours: null, warning: options.none };
  return ageOf(
    stamp,
    options.now ?? new Date(),
    options.staleHours ?? DEFAULT_STALE_HOURS,
    options.what,
  );
}

// A stamp this far ahead of the reader is a wrong clock; less is ordinary skew between a Worker and its reader.
const CLOCK_SKEW_MS = 5 * 60_000;

// The BackupHealth of a stamped time: its age, and a warning past staleHours or when it is not a time.
function ageOf(stamp: string, now: Date, staleHours: number, what: string): BackupHealth {
  const stamped = Date.parse(stamp);
  if (Number.isNaN(stamped))
    return {
      last_ok: stamp,
      age_hours: null,
      warning: `the newest ${what}'s time is not parseable: ${String(stamp).slice(0, 40)}`,
    };
  const ageMs = now.getTime() - stamped;
  const ageHours = Math.round((ageMs / 3_600_000) * 10) / 10;
  const result: BackupHealth = { last_ok: stamp, age_hours: ageHours };
  if (ageMs < -CLOCK_SKEW_MS) {
    result.warning = `the newest ${what}'s time is ${-ageHours}h in the future (a wrong clock), so its age cannot be trusted`;
    return result;
  }
  if (ageMs > staleHours * 3_600_000)
    result.warning = `last complete ${what} was ${ageHours}h ago, over the ${staleHours}h threshold`;
  return result;
}

export const DAY_MS = 86_400_000;

export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
// The Monday of the ISO week a UTC day falls in, as a day string. Keyed this way the
// year boundary needs no week-number arithmetic.
export function mondayOf(day: string): string {
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  return dayOf(ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY_MS);
}
