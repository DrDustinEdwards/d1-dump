import { GZIP_TYPE, gzipText } from "./gzip.js";
import { JSON_TYPE, putChecked, putJsonStreamed, putSmall } from "./r2.js";
import { dumpableTables, quoteIdent, readPlan, type FtsTable, type SchemaEntry } from "./schema.js";
import type { D1Like, R2Like } from "./types.js";

export const DEFAULT_PREFIX = "backups/json/";
// Written last, and only when every other object of the run is written. A run without
// it is incomplete: latestDump skips it and pruneDumps gives it no slot in the floor.
export const COMPLETE_MARKER = "_complete.json";
export const SCHEMA_SIDECAR = "_schema.json";
// Beside the prefix, at <prefix without its slash>_latest.json (backups/json_latest.json): the
// newest complete run's id, rewritten each time a marker is written. latestDump reads it with one
// get instead of listing the bucket, so a health route reads the same objects wherever it runs. R2
// bills a list as a Class A operation and a get as Class B (developers.cloudflare.com/r2/pricing/).
// It is outside the prefix because it is the one object a run overwrites: a bucket lock rule on
// the prefix holds every object under it, and R2 refuses to overwrite a held object (error 10069),
// so a pointer inside it failed every run after the first.
export const LATEST_POINTER = "_latest.json";

/** Where the pointer for runs under `prefix` lives: beside the prefix, never inside it. */
export function latestPointerKey(prefix: string): string {
  return `${prefix.replace(/\/+$/, "")}${LATEST_POINTER}`;
}

export interface LatestPointer {
  run_id: string;
  exported_at: string;
}

export interface PagedTable {
  // An INTEGER column that only grows (AUTOINCREMENT) on a table whose rows are never
  // updated or deleted after insert. Rows up to its MAX, read inside the snapshot, are
  // then read in pages without breaking the snapshot.
  idColumn: string;
  pageRows: number;
}

export interface DumpOptions {
  // Where runs are written: <prefix><run id>/<table>.json (.json.gz with compress). Defaults to backups/json/.
  prefix?: string;
  now?: Date;
  // Tables too large to hold in the isolate at once. Every other table is read whole.
  paged?: Record<string, PagedTable>;
  // Tables left out on purpose. A name that is not a table fails the run, so the list
  // cannot outlive a dropped table unnoticed.
  exclude?: string[];
  // Extra JSON objects written as _<name>.json beside the tables, before the marker.
  sidecars?: Record<string, unknown>;
  // false leaves the marker unwritten, so the caller can run its own checks on the dump
  // and then call writeCompleteMarker, or leave the run incomplete when a check fails.
  // Defaults to true.
  markComplete?: boolean;
  // Write each table as <table>.json.gz, the same JSON gzipped, which is several times smaller.
  // Restore and the drill read both, so a bucket may hold runs of either kind. _schema.json, the
  // sidecars and the marker stay plain. Off unless set.
  compress?: boolean;
}

export interface DumpedTable {
  name: string;
  rows: number;
  key: string;
}

export interface DumpResult {
  run_id: string;
  prefix: string;
  exported_at: string;
  keys: string[];
  tables: DumpedTable[];
  fts: FtsTable[];
  excluded: string[];
  // SHA-256 of each object written so far, by key (see checksum.ts). The marker carries them.
  checksums: Record<string, string>;
  shadow_skipped: string[];
  // Whether _complete.json was written. When false, `keys` lists every object written
  // and no marker.
  complete: boolean;
}

export interface CompleteMarker {
  exported_at: string;
  keys: string[];
  // SHA-256 of every object in `keys` except this marker, by key. Absent in a run written before
  // checksums existed; restore and the drill check what it names. It catches a damaged or truncated
  // object, not a writer who can also rewrite the marker.
  checksums?: Record<string, string>;
  tables: DumpedTable[];
  fts: FtsTable[];
  excluded: string[];
}

export interface SchemaSidecar {
  exported_at: string;
  schema: SchemaEntry[];
}

export function runIdFor(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

// How far ahead of this machine's clock a run may be stamped before it is refused, or a pointer's run taken as a clock error.
export const CLOCK_SKEW_MS = 10 * 60_000;

// The time a run id names, or NaN when it is not one.
function runTimeOf(runId: string): number {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(runId);
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : Number.NaN;
}

export function runStart(options: { prefix?: string; now?: Date }) {
  const now = options.now ?? new Date();
  if (now.getTime() > Date.now() + CLOCK_SKEW_MS)
    throw new Error(
      `d1-dump: refusing to stamp a dump ${now.toISOString()}, ahead of the clock by more than ${CLOCK_SKEW_MS / 60_000} minutes: a run stamped in the future would stay the newest after the clock is corrected`,
    );
  const run_id = runIdFor(now);
  return {
    run_id,
    prefix: `${options.prefix ?? DEFAULT_PREFIX}${run_id}/`,
    exported_at: now.toISOString(),
  };
}

async function* pages(
  db: D1Like,
  table: string,
  idColumn: string,
  maxId: number,
  pageRows: number,
): AsyncGenerator<unknown[]> {
  let after = -Number.MAX_SAFE_INTEGER;
  const id = quoteIdent(idColumn);
  while (true) {
    const { results } = await db
      .prepare(
        `SELECT * FROM ${quoteIdent(table)} WHERE ${id} > ?1 AND ${id} <= ?2 ORDER BY ${id} LIMIT ?3`,
      )
      .bind(after, maxId, pageRows)
      .all<Record<string, number>>();
    if (results.length === 0) return;
    yield results;
    after = results[results.length - 1][idColumn];
  }
}

// Dumps every table of `db` into `bucket`, one JSON object per table, which works on a
// database holding FTS5 tables where `wrangler d1 export` exits 1.
//
// All reads that are not paged run in one D1 batch, which is one transaction, so the
// dump describes one instant. Throws on any failure, and then writes no marker.
export async function dumpDatabase(
  db: D1Like,
  bucket: R2Like,
  options: DumpOptions = {},
): Promise<DumpResult> {
  const { run_id: runId, prefix: runPrefix, exported_at: exportedAt } = runStart(options);
  const plan = await readPlan(db);
  const paged = options.paged ?? {};
  const exclude = options.exclude ?? [];
  const compress = options.compress ?? false;

  const internalFts = plan.fts.filter((f) => f.mode === "internal").map((f) => f.name);
  const dumpable = dumpableTables(plan);
  const known = new Set(dumpable);
  for (const name of [...exclude, ...Object.keys(paged)]) {
    if (!known.has(name))
      throw new Error(`d1-dump: ${name} is named in the options but is not a dumpable table`);
  }
  for (const [name, p] of Object.entries(paged)) {
    if (!Number.isInteger(p.pageRows) || p.pageRows < 1)
      throw new Error(`d1-dump: ${name} pageRows must be a whole number of at least 1`);
  }
  const targets = dumpable.filter((t) => !exclude.includes(t));
  for (const name of Object.keys(sidecarsOf(options))) {
    if (targets.includes(name.slice(1, -".json".length)))
      throw new Error(`d1-dump: sidecar ${name} would overwrite a table`);
  }

  const snapshot = await db.batch(
    targets.map((t) => {
      const p = paged[t];
      // The row count at the same instant, so the pages read afterwards can be held to it.
      if (p)
        return db.prepare(
          `SELECT MAX(${quoteIdent(p.idColumn)}) AS max_id, COUNT(*) AS n FROM ${quoteIdent(t)}`,
        );
      // An internal FTS5 table is read with its rowid, which the restore needs to keep
      // any join on it.
      return db.prepare(
        internalFts.includes(t)
          ? `SELECT rowid AS "rowid", * FROM ${quoteIdent(t)}`
          : `SELECT * FROM ${quoteIdent(t)}`,
      );
    }),
  );

  const keys: string[] = [];
  const checksums: Record<string, string> = {};
  const tables: DumpedTable[] = [];
  for (let i = 0; i < targets.length; i++) {
    const table = targets[i];
    const key = `${runPrefix}${table}.json${compress ? ".gz" : ""}`;
    const results = snapshot[i]?.results ?? [];
    const p = paged[table];
    let rows: number;
    if (p) {
      const first = results[0] as { max_id: number | null; n: number } | undefined;
      const maxId = Number(first?.max_id ?? Number.NaN);
      const head = `{"exported_at":${JSON.stringify(exportedAt)},"table":${JSON.stringify(table)},"rows":[`;
      const written = Number.isNaN(maxId)
        ? await putJsonStreamed(bucket, key, head, (async function* () {})(), compress)
        : await putJsonStreamed(
            bucket,
            key,
            head,
            pages(db, table, p.idColumn, maxId, p.pageRows),
            compress,
          );
      rows = written.rows;
      checksums[key] = written.checksum;
      // Fewer rows than the snapshot held means a repeated id was skipped or rows went away mid-dump: not a backup.
      const expected = Number(first?.n ?? 0);
      if (rows !== expected)
        throw new Error(
          `d1-dump: ${table} paged ${rows} rows but held ${expected} when the dump began`,
        );
    } else {
      const body = JSON.stringify({ exported_at: exportedAt, table, rows: results });
      checksums[key] = compress
        ? await putChecked(bucket, key, await gzipText(body), GZIP_TYPE)
        : await putChecked(bucket, key, body, JSON_TYPE);
      rows = results.length;
    }
    keys.push(key);
    tables.push({ name: table, rows, key });
    // Dropped as soon as it is written, so one serialized table is alive at a time.
    if (snapshot[i]) snapshot[i] = { results: [] };
  }

  const schemaKey = `${runPrefix}${SCHEMA_SIDECAR}`;
  checksums[schemaKey] = await putChecked(
    bucket,
    schemaKey,
    JSON.stringify({ exported_at: exportedAt, schema: plan.schema } satisfies SchemaSidecar),
    JSON_TYPE,
  );
  keys.push(schemaKey);
  for (const [file, value] of Object.entries(sidecarsOf(options))) {
    const key = `${runPrefix}${file}`;
    checksums[key] = await putChecked(
      bucket,
      key,
      JSON.stringify({ exported_at: exportedAt, ...(value as object) }),
      JSON_TYPE,
    );
    keys.push(key);
  }

  const result: DumpResult = {
    run_id: runId,
    prefix: runPrefix,
    exported_at: exportedAt,
    keys,
    tables,
    fts: plan.fts,
    excluded: exclude,
    checksums,
    shadow_skipped: plan.shadow,
    complete: false,
  };
  if (options.markComplete ?? true) await writeCompleteMarker(bucket, result);
  return result;
}

// Writes the run's _complete.json, listing every object the run wrote, and marks the
// result complete. For a dump made with markComplete: false once the caller's own
// checks pass. Refuses a result already marked.
export async function writeCompleteMarker(bucket: R2Like, result: DumpResult): Promise<string> {
  if (result.complete) throw new Error(`d1-dump: ${result.prefix} is already marked complete`);
  const key = `${result.prefix}${COMPLETE_MARKER}`;
  const marker: CompleteMarker = {
    exported_at: result.exported_at,
    keys: [...result.keys],
    tables: result.tables,
    fts: result.fts,
    excluded: result.excluded,
    checksums: result.checksums,
  };
  await putSmall(bucket, key, JSON.stringify(marker), JSON_TYPE);
  result.keys.push(key);
  result.complete = true;
  await advancePointer(bucket, result);
  return key;
}

export async function pointedRun(bucket: R2Like, key: string): Promise<string | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  try {
    const id = (JSON.parse(await obj.text()) as Partial<LatestPointer>).run_id;
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

// Points the prefix's pointer at this run, unless it already names a newer one (two runs that overlapped finishing out of
// order). Run ids sort as their times do. A pointer naming a run stamped beyond the clock's skew is a clock error, not a newer
// run, so it is replaced. The write is conditional on the pointer being as read, so two runs finishing together cannot leave
// the older one last: the loser reads again and decides again.
async function advancePointer(bucket: R2Like, result: DumpResult): Promise<void> {
  const base = result.prefix.slice(0, result.prefix.length - result.run_id.length - 1);
  const key = latestPointerKey(base);
  const pointer: LatestPointer = { run_id: result.run_id, exported_at: result.exported_at };
  for (let attempt = 0; attempt < 8; attempt++) {
    const obj = await bucket.get(key);
    let named: string | null = null;
    if (obj) {
      try {
        const id = (JSON.parse(await obj.text()) as Partial<LatestPointer>).run_id;
        named = typeof id === "string" && id ? id : null;
      } catch {
        named = null;
      }
    }
    if (named && named > result.run_id && !(runTimeOf(named) > Date.now() + CLOCK_SKEW_MS)) return;
    const onlyIf = obj?.etag
      ? { etagMatches: obj.etag }
      : obj
        ? undefined
        : { etagDoesNotMatch: "*" };
    const written = await putSmall(bucket, key, JSON.stringify(pointer), {
      ...JSON_TYPE,
      ...(onlyIf ? { onlyIf } : {}),
    });
    if (written !== null) return;
  }
  throw new Error(`d1-dump: the pointer ${key} kept changing under this run; it was not advanced`);
}

function sidecarsOf(options: DumpOptions): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(options.sidecars ?? {})) {
    if (!/^[a-z0-9-]+$/.test(name))
      throw new Error(`d1-dump: sidecar name ${name} must be lowercase letters, digits and dashes`);
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new Error(`d1-dump: sidecar ${name} must be an object`);
    const file = `_${name}.json`;
    if (file === COMPLETE_MARKER || file === SCHEMA_SIDECAR)
      throw new Error(`d1-dump: sidecar name ${name} is reserved`);
    out[file] = value;
  }
  return out;
}
