import {
  COMPLETE_MARKER,
  SCHEMA_SIDECAR,
  type CompleteMarker,
  type SchemaSidecar,
} from "./dump.js";
import { readDumpJson } from "./gzip.js";
import { countRows, quoteIdent, type SchemaEntry, type SequenceRow } from "./schema.js";
import type { D1Like, D1Statement, R2Like } from "./types.js";

// D1 binds at most 100 parameters to one statement.
const D1_MAX_PARAMS = 100;
const DEFAULT_BATCH_ROWS = 100;
// A batch is also cut by the size of the values it binds, so a table of large rows is
// not sent as one huge request. A single row over this is a batch of its own.
const DEFAULT_BATCH_BYTES = 1_000_000;

export interface RestoreOptions {
  // Rows inserted per D1 batch. Each batch is one transaction.
  batchRows?: number;
  // Bound text and BLOB size after which a batch is sent, whatever its row count.
  batchBytes?: number;
  // Restore a run written before 0.16.0, whose marker has no checksums, reading its objects
  // unchecked. Off: a marker without `checksums` is refused, so dropping the field from a current
  // marker cannot switch the checks off.
  allowUnchecked?: boolean;
  // Decoded bytes read from one compressed table file before the restore refuses it. Defaults to
  // MAX_TABLE_BYTES (64 MiB), what a Worker can hold; raise it from Node for a larger table.
  maxTableBytes?: number;
}

export interface RestoreResult {
  tables: Array<{ name: string; rows: number }>;
  // External-content FTS5 tables, rebuilt from their content tables.
  rebuilt: string[];
  // Contentless FTS5 tables, created empty: the dump held no text for them.
  empty: string[];
}

// Characters of a text value, bytes of a BLOB (an array of byte values), 8 for the rest.
// An estimate for batching, not a measurement.
function boundSize(v: unknown): number {
  return typeof v === "string" || Array.isArray(v) ? v.length : 8;
}

export const missing = (k: string) => `d1-dump: ${k} is missing from the dump`;

/** A run's marker and the schema it was dumped with, the schema checked against the marker's checksum. */
export async function readRun(
  bucket: R2Like,
  prefix: string,
): Promise<{ marker: CompleteMarker; schema: SchemaEntry[]; sequences: SequenceRow[] }> {
  const marker = await readDumpJson<CompleteMarker>(
    bucket,
    `${prefix}${COMPLETE_MARKER}`,
    missing,
  ).catch((err: Error) => {
    throw new Error(
      `d1-dump: ${prefix} has no readable ${COMPLETE_MARKER}, so it is not a complete dump (${err.message})`,
    );
  });
  const { schema, sequences = [] } = await readDumpJson<SchemaSidecar>(
    bucket,
    `${prefix}${SCHEMA_SIDECAR}`,
    missing,
    marker.checksums,
  );
  return { marker, schema, sequences };
}

// The columns the dump holds for a restored table, from the CREATE statement in _schema.json
// that was just run, and the ones an INSERT may name (a generated column is dumped by
// SELECT * but computed by SQLite on insert). An internal FTS5 table is dumped with its rowid too.
async function schemaColumns(
  db: D1Like,
  table: string,
  internalFts: boolean,
): Promise<{ dumped: string[]; insertable: string[] }> {
  const { results } = await db
    .prepare(`PRAGMA table_xinfo(${quoteIdent(table)})`)
    .all<{ name: string; hidden: number }>();
  // hidden: 0 plain, 1 virtual-table internals, 2 and 3 generated (virtual, stored).
  const plain = results.filter((c) => c.hidden === 0).map((c) => c.name);
  const generated = results.filter((c) => c.hidden >= 2).map((c) => c.name);
  if (plain.length === 0)
    throw new Error(`d1-dump: ${table} has no columns after its CREATE statement ran`);
  const insertable = internalFts ? ["rowid", ...plain] : plain;
  return { dumped: [...insertable, ...generated], insertable };
}

// Every row must carry exactly the schema's columns. Comparing to the first row instead
// would pass a column missing from all of them, which restores as NULL or as a default.
function checkColumns(
  table: string,
  columns: string[],
  rows: Array<Record<string, unknown>>,
): void {
  const expected = new Set(columns);
  for (let i = 0; i < rows.length; i++) {
    const keys = Object.keys(rows[i]);
    if (keys.length === columns.length && keys.every((k) => expected.has(k))) continue;
    const lacks = columns.filter((c) => !(c in rows[i]));
    const extra = keys.filter((k) => !expected.has(k));
    throw new Error(
      `d1-dump: ${table} row ${i} does not match the schema's columns (lacks: ${lacks.join(", ") || "none"}; not in the schema: ${extra.join(", ") || "none"})`,
    );
  }
}

// Each schema entry runs as stored, so it must be the one CREATE its type names and nothing
// else (an ATTACH, a DROP or an INSERT in `_schema.json` is refused).
const CREATE_STATEMENT: Record<SchemaEntry["type"], RegExp> = {
  table: /^\s*CREATE\s+(?:VIRTUAL\s+)?TABLE\b/i,
  index: /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i,
  trigger: /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i,
  view: /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?VIEW\b/i,
};

async function createEntry(db: D1Like, e: SchemaEntry): Promise<void> {
  if (!CREATE_STATEMENT[e.type]?.test(e.sql))
    throw new Error(
      `d1-dump: _schema.json holds a ${e.type} entry (${e.name}) that is not a CREATE ${e.type.toUpperCase()}`,
    );
  await db.prepare(e.sql).run();
}

// Throws when a restored row links to a row that is not there. One query per table that has a
// foreign key, so a large database is not checked in one long query.
async function checkLinks(db: D1Like, schema: SchemaEntry[]): Promise<void> {
  const broken = new Map<string, number>();
  let total = 0;
  for (const e of schema) {
    if (e.type !== "table" || !/\bREFERENCES\b/i.test(e.sql)) continue;
    const { results } = await db
      .prepare(`PRAGMA foreign_key_check(${quoteIdent(e.name)})`)
      .all<{ table: string; parent: string }>();
    total += results.length;
    for (const { table, parent } of results) {
      const link = `${table} to ${parent}`;
      broken.set(link, (broken.get(link) ?? 0) + 1);
    }
  }
  if (total > 0)
    throw new Error(
      `d1-dump: ${total} rows link to a row the dump does not hold (${[...broken].map(([link, n]) => `${link}: ${n}`).join(", ")})`,
    );
}

// Rebuilds one complete dump into `db`, which must be empty: it throws before writing when `db`
// already has a table, and a restore that fails leaves tables behind, so discard that database. Tables and FTS5 tables
// first, then the rows (parents before children), then the AUTOINCREMENT counters, then each external FTS5 index is
// rebuilt, then indexes, triggers and views, so no trigger fires on restored rows.
// Every table's count is checked against the marker, and so is every object's checksum when the marker has
// them; a mismatch throws, and so does a foreign key whose parent row is missing once every row is in.
export async function restoreDump(
  db: D1Like,
  bucket: R2Like,
  runPrefix: string,
  options: RestoreOptions = {},
): Promise<RestoreResult> {
  const prefix = runPrefix.endsWith("/") ? runPrefix : `${runPrefix}/`;
  const { marker, schema, sequences } = await readRun(bucket, prefix);
  if (!marker.checksums && !options.allowUnchecked)
    throw new Error(
      `d1-dump: ${prefix}${COMPLETE_MARKER} has no checksums, so its objects cannot be verified; pass allowUnchecked for a run written before 0.16.0`,
    );
  const batchRows = options.batchRows ?? DEFAULT_BATCH_ROWS;
  const batchBytes = options.batchBytes ?? DEFAULT_BATCH_BYTES;

  const { results: held } = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
    )
    .all<{ n: number }>();
  if (held[0]?.n)
    throw new Error("d1-dump: the target database is not empty; restore into a new database");
  // A table the schema creates must be one the marker holds rows for, an FTS5 table, or one it names as excluded:
  // any other would restore empty and pass every count. A marker without `excluded` is older and is not held to this.
  // Checked before the first write; an entry that is no CREATE TABLE is left for createEntry to refuse.
  const named = new Set([...marker.tables, ...marker.fts].map((t) => t.name));
  const unheld = schema
    .filter((s) => s.type === "table" && CREATE_STATEMENT.table.test(s.sql))
    .map((s) => s.name)
    .filter((name) => !named.has(name) && !marker.excluded?.includes(name));
  if (marker.excluded && unheld.length > 0)
    throw new Error(
      `d1-dump: ${prefix}${COMPLETE_MARKER} holds no rows for ${unheld.join(", ")} and does not name ${unheld.length > 1 ? "them" : "it"} as excluded, so the restore would leave ${unheld.length > 1 ? "them" : "it"} empty`,
    );
  for (const e of schema.filter((s) => s.type === "table")) await createEntry(db, e);
  const internalFts = new Set(marker.fts.filter((f) => f.mode === "internal").map((f) => f.name));

  const restored: RestoreResult["tables"] = [];
  for (const table of marker.tables) {
    const { rows } = await readDumpJson<{ rows: Array<Record<string, unknown>> }>(
      bucket,
      table.key,
      missing,
      marker.checksums,
      options.maxTableBytes,
    );
    if (rows.length !== table.rows)
      throw new Error(
        `d1-dump: ${table.key} holds ${rows.length} rows, the marker says ${table.rows}`,
      );
    if (rows.length > 0) {
      const { dumped, insertable: columns } = await schemaColumns(
        db,
        table.name,
        internalFts.has(table.name),
      );
      checkColumns(table.name, dumped, rows);
      if (columns.length > D1_MAX_PARAMS)
        throw new Error(
          `d1-dump: ${table.name} has ${columns.length} columns, over D1's ${D1_MAX_PARAMS} bound parameters`,
        );
      const sql = `INSERT INTO ${quoteIdent(table.name)} (${columns.map(quoteIdent).join(", ")}) VALUES (${columns.map((_, i) => `?${i + 1}`).join(", ")})`;
      let statements: D1Statement[] = [];
      let bytes = 0;
      const flush = async () => {
        if (statements.length === 0) return;
        // OFF before the commit drops the batch's open links (D1 docs, "Define foreign keys"), so a row may go in
        // before the one it links to, in this table or another. checkLinks looks at every link at the end.
        await db.batch([
          db.prepare("PRAGMA defer_foreign_keys = ON"),
          ...statements,
          db.prepare("PRAGMA defer_foreign_keys = OFF"),
        ]);
        statements = [];
        bytes = 0;
      };
      for (const row of rows) {
        const values = columns.map((c) => row[c]);
        statements.push(db.prepare(sql).bind(...values));
        bytes += values.reduce<number>((n, v) => n + boundSize(v), 0);
        if (statements.length >= batchRows || bytes >= batchBytes) await flush();
      }
      await flush();
    }
    const n = await countRows(db, table.name);
    if (n !== table.rows)
      throw new Error(`d1-dump: ${table.name} restored ${n} rows, the dump holds ${table.rows}`);
    restored.push({ name: table.name, rows: table.rows });
  }

  // The AUTOINCREMENT counters, so an id deleted before the dump is not given out again. Inserting the rows
  // set each counter to the largest id restored; the dump's figure only ever raises it. A run written before
  // the counters were dumped holds none, and its counters stay where the rows left them.
  const created = new Set(schema.filter((s) => s.type === "table").map((s) => s.name));
  for (const { name, seq } of sequences.filter((s) => created.has(s.name)))
    await db.batch([
      db
        .prepare(
          "INSERT INTO sqlite_sequence (name, seq) SELECT ?1, 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?1)",
        )
        .bind(name),
      db
        .prepare("UPDATE sqlite_sequence SET seq = ?2 WHERE name = ?1 AND seq < ?2")
        .bind(name, seq),
    ]);

  const rebuilt: string[] = [];
  const empty: string[] = [];
  for (const f of marker.fts) {
    if (f.mode === "external") {
      await db
        .prepare(`INSERT INTO ${quoteIdent(f.name)} (${quoteIdent(f.name)}) VALUES ('rebuild')`)
        .run();
      rebuilt.push(f.name);
    } else if (f.mode === "contentless") {
      empty.push(f.name);
    }
  }

  for (const type of ["index", "trigger", "view"] as const) {
    for (const e of schema.filter((s) => s.type === type)) await createEntry(db, e);
  }
  await checkLinks(db, schema);
  return { tables: restored, rebuilt, empty };
}
