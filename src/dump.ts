import { GZIP_TYPE, MAX_TABLE_BYTES, gzipText } from "./gzip.js";
import { JSON_TYPE, putChecked, putJsonStreamed, putSmall, retried } from "./r2.js";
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

// Every table is paged by default (see DEFAULT_PAGE_* below), so this is only an override.
export interface PagedTable {
  // The column the pages are keyed on, which must be unique and is read in ascending order. A table
  // named with one is also held to its snapshot row count, which catches a key that is not unique. Defaults
  // to the primary key (a single INTEGER column, or every column of a WITHOUT ROWID table's key) or,
  // for any other table, its rowid. Name one only to page on a column the default would not choose,
  // such as an AUTOINCREMENT id on a table whose key is something else.
  idColumn?: string;
  // Rows in every page. Defaults to a size that adapts to the rows' bytes (DEFAULT_PAGE_BYTES).
  pageRows?: number;
}

// The first page of a table is this many rows, because nothing is known yet of how large its rows
// are. D1 refuses a query result over 50 MB and a row over 2 MB (developers.cloudflare.com/d1/platform/limits/),
// so 20 rows can never be refused, and every later page is sized from the rows already read.
const DEFAULT_FIRST_PAGE_ROWS = 20;
// Each later page aims at this many bytes of JSON, so a table is held in memory a page at a time, a
// small share of a Worker's 128 MB, and a Worker with 1,000 queries per invocation (50 on the free
// plan) reaches about 4 GB (200 MB free) of table in one run.
const DEFAULT_PAGE_BYTES = 4 * 1024 * 1024;
// A page never holds more rows than this, whatever their size.
const DEFAULT_MAX_PAGE_ROWS = 5000;

export interface DumpOptions {
  // Where runs are written: <prefix><run id>/<table>.json (.json.gz with compress). Defaults to backups/json/.
  prefix?: string;
  now?: Date;
  // Overrides for single tables. Every table is read in pages of its primary key (or rowid) and streamed to R2,
  // so none is ever wholly in memory. A table named here with a PagedTable changes its key or page size; one
  // named with false is read whole inside the snapshot batch instead, which makes it exact to the instant
  // but holds it in memory and fails if it is over D1's 50 MB result cap: for small tables only.
  paged?: Record<string, PagedTable | false>;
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
  // With compress, a table whose JSON is over this many bytes fails the run: a restore stops decompressing a table file
  // there. Defaults to MAX_TABLE_BYTES (64 MiB); a larger run restores only with RestoreOptions.maxTableBytes as large.
  maxTableBytes?: number;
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
  // The AUTOINCREMENT counters (Plan.sequences). Absent in a run written before they were dumped.
  sequences?: Array<{ name: string; seq: number }>;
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

interface KeyPlan {
  // SQL expressions in ORDER BY order, and the names their values come back under.
  exprs: string[];
  names: string[];
  // The column added to a page's rows to carry the rowid, which is removed again before writing.
  extra?: string;
  // The rowid is in SELECT * already (an internal FTS5 table is read with it).
  select: string;
}

const ROWID_ALIAS = "__d1dump_rowid";

interface ColumnInfo {
  name: string;
  type: string;
  pk: number;
}

// The key a table is paged on: the override, else its INTEGER PRIMARY KEY, else the primary key of a
// WITHOUT ROWID table, else the rowid.
function keyPlanFor(
  table: string,
  cols: ColumnInfo[],
  withoutRowid: boolean,
  internalFts: boolean,
  idColumn: string | undefined,
): KeyPlan {
  const q = quoteIdent;
  const keyed = (names: string[]): KeyPlan => ({
    exprs: names.map(q),
    names,
    select: internalFts ? `rowid AS "rowid", *` : "*",
  });
  if (idColumn !== undefined) {
    if (!cols.some((c) => c.name === idColumn))
      throw new Error(`d1-dump: ${table} has no column ${idColumn} to page on`);
    return keyed([idColumn]);
  }
  const pk = cols
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
  if (withoutRowid) return keyed(pk);
  if (pk.length === 1 && cols.find((c) => c.name === pk[0])?.type.toUpperCase() === "INTEGER")
    return keyed(pk);
  if (internalFts) return { exprs: ["rowid"], names: ["rowid"], select: `rowid AS "rowid", *` };
  // SQLite's three names for the rowid; a column of the same name shadows one.
  const taken = new Set(cols.map((c) => c.name.toLowerCase()));
  const alias = ["rowid", "_rowid_", "oid"].find((n) => !taken.has(n));
  if (!alias)
    throw new Error(
      `d1-dump: ${table} has columns hiding every name of its rowid; name an idColumn`,
    );
  return {
    exprs: [alias],
    names: [ROWID_ALIAS],
    extra: ROWID_ALIAS,
    select: `${alias} AS "${ROWID_ALIAS}", *`,
  };
}

const tuple = (items: string[]) => `(${items.join(", ")})`;

// The rows of `table` up to `upper` (the key of its last row when the snapshot was taken, so rows
// inserted since are left out), one keyset page at a time: each query seeks past the last key read, so no
// page costs more than its own rows however deep the table is.
async function* pages(
  db: D1Like,
  table: string,
  key: KeyPlan,
  upper: unknown[],
  fixedRows: number | undefined,
): AsyncGenerator<unknown[]> {
  const n = key.exprs.length;
  const order = key.exprs.join(", ");
  const atMost = `${tuple(key.exprs)} <= ${tuple(upper.map((_, i) => `?${i + 1}`))}`;
  const past = `${tuple(key.exprs)} > ${tuple(upper.map((_, i) => `?${n + i + 1}`))}`;
  let after: unknown[] | undefined;
  let limit = fixedRows ?? DEFAULT_FIRST_PAGE_ROWS;
  while (true) {
    const sql = `SELECT ${key.select} FROM ${quoteIdent(table)} WHERE ${atMost}${after ? ` AND ${past}` : ""} ORDER BY ${order} LIMIT ${limit}`;
    const { results } = await db
      .prepare(sql)
      .bind(...upper, ...(after ?? []))
      .all<Record<string, unknown>>();
    if (results.length === 0) return;
    const last = results[results.length - 1];
    after = key.names.map((name) => last[name]);
    if (key.extra) for (const row of results) delete row[key.extra];
    yield results;
    if (results.length < limit) return;
    if (fixedRows === undefined) {
      // The next page is as many rows as fit the byte target at this page's average row size.
      const bytes = results.reduce((sum, r) => sum + JSON.stringify(r).length, 0);
      limit = Math.max(
        1,
        Math.min(
          DEFAULT_MAX_PAGE_ROWS,
          Math.floor((DEFAULT_PAGE_BYTES * results.length) / Math.max(1, bytes)),
        ),
      );
    }
  }
}

// Dumps every table of `db` into `bucket`, one JSON object per table, which works on a
// database holding FTS5 tables where `wrangler d1 export` exits 1.
//
// Each table is read in keyset pages and streamed to R2 as one multipart object, so no table is wholly
// in memory. Where each table ends is fixed in one D1 batch, which is one transaction, so rows added
// after the dump began are left out. A table that changes while it is dumped is still dumped: a row
// deleted before its page is read is absent, one updated is read before or after the update, and each
// row is read at most once, so the object is valid and restorable but not one instant. A table named
// false in `paged` is read whole in that batch and is exact to the instant.
// Throws on any failure, and then writes no marker.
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
  const maxBytes = compress ? (options.maxTableBytes ?? MAX_TABLE_BYTES) : undefined;

  const internalFts = plan.fts.filter((f) => f.mode === "internal").map((f) => f.name);
  const dumpable = dumpableTables(plan);
  const known = new Set(dumpable);
  for (const name of [...exclude, ...Object.keys(paged)]) {
    if (!known.has(name))
      throw new Error(`d1-dump: ${name} is named in the options but is not a dumpable table`);
  }
  for (const [name, p] of Object.entries(paged)) {
    if (p === false) continue;
    if (p.pageRows !== undefined && (!Number.isInteger(p.pageRows) || p.pageRows < 1))
      throw new Error(`d1-dump: ${name} pageRows must be a whole number of at least 1`);
  }
  const targets = dumpable.filter((t) => !exclude.includes(t));
  for (const name of Object.keys(sidecarsOf(options))) {
    if (targets.includes(name.slice(1, -".json".length)))
      throw new Error(`d1-dump: sidecar ${name} would overwrite a table`);
  }

  const whole = (t: string) => paged[t] === false;
  const paging = targets.filter((t) => !whole(t));
  const infos = await db.batch<ColumnInfo>(
    paging.map((t) => db.prepare(`PRAGMA table_info(${quoteIdent(t)})`)),
  );
  const keys_: Record<string, KeyPlan> = {};
  paging.forEach((t, i) => {
    const override = paged[t] || undefined;
    const sql = plan.schema.find((e) => e.type === "table" && e.name === t)?.sql ?? "";
    keys_[t] = keyPlanFor(
      t,
      infos[i]?.results ?? [],
      /\bWITHOUT\s+ROWID\b/i.test(sql),
      internalFts.includes(t),
      override?.idColumn,
    );
  });

  const snapshot = await db.batch(
    targets.map((t) => {
      const k = keys_[t];
      // Where the table ends at this instant, and how many rows it holds, so the pages read afterwards
      // can be held to both.
      if (k)
        return db.prepare(
          `SELECT (SELECT COUNT(*) FROM ${quoteIdent(t)}) AS n, ${k.exprs.map((e, i) => `${e} AS k${i}`).join(", ")} FROM ${quoteIdent(t)} ORDER BY ${k.exprs.map((e) => `${e} DESC`).join(", ")} LIMIT 1`,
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
    const k = keys_[table];
    let rows: number;
    if (k) {
      const first = results[0] as Record<string, unknown> | undefined;
      const head = `{"exported_at":${JSON.stringify(exportedAt)},"table":${JSON.stringify(table)},"rows":[`;
      const upper = first ? k.exprs.map((_, j) => first[`k${j}`]) : undefined;
      const fixed = (paged[table] || undefined)?.pageRows;
      const written = await putJsonStreamed(
        bucket,
        key,
        head,
        upper ? pages(db, table, k, upper, fixed) : (async function* () {})(),
        compress,
        maxBytes,
      );
      rows = written.rows;
      checksums[key] = written.checksum;
      // A key the caller named may repeat, and a repeated key is skipped by the page after it, so only
      // then is the count held to the snapshot's. The default keys are unique: a keyset page never skips
      // a row, and a row deleted mid-dump is correctly absent, so the count may fall short of the snapshot's.
      const expected = Number(first?.n ?? 0);
      if (paged[table] && (paged[table] as PagedTable).idColumn !== undefined && rows !== expected)
        throw new Error(
          `d1-dump: ${table} paged ${rows} rows but held ${expected} when the dump began`,
        );
    } else {
      const body = JSON.stringify({ exported_at: exportedAt, table, rows: results });
      checksums[key] = compress
        ? await putChecked(bucket, key, await gzipText(body, key, maxBytes), GZIP_TYPE)
        : await putChecked(bucket, key, body, JSON_TYPE);
      rows = results.length;
    }
    keys.push(key);
    tables.push({ name: table, rows, key });
    // Dropped as soon as it is written, so one serialized table is alive at a time.
    if (snapshot[i]) snapshot[i] = { results: [] };
  }

  const sidecar: SchemaSidecar = {
    exported_at: exportedAt,
    schema: plan.schema,
    sequences: plan.sequences,
  };
  const schemaKey = `${runPrefix}${SCHEMA_SIDECAR}`;
  checksums[schemaKey] = await putChecked(bucket, schemaKey, JSON.stringify(sidecar), JSON_TYPE);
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
    const obj = await retried(() => bucket.get(key));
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
