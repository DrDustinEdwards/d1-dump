import {
  dumpDatabase,
  runStart,
  writeCompleteMarker,
  type DumpOptions,
  type DumpResult,
} from "./dump.js";
import { pruneDumps, type PruneResult, type RetentionPolicy } from "./retention.js";
import { countSql, dumpableTables, readPlan, type SchemaEntry } from "./schema.js";
import type { D1Like, R2Like } from "./types.js";

export interface BackupOptions extends Omit<DumpOptions, "markComplete"> {
  // Excluded when they exist, skipped when they do not: for a credential table a migration is
  // dropping, so the run passes whether the deploy or the migration lands first. A name in
  // `exclude` that is not a table still fails the run.
  excludeIfPresent?: string[];
  // Refuse a dump that carries a column whose name says it holds a credential (CREDENTIAL_COLUMN,
  // or `pattern`). Such a table is excluded, its column renamed, or the column listed in `allow`
  // as "table.column" with the reason it is safe to keep. On by default; `false` turns it off.
  // It runs before anything is written, so a refused run leaves no object behind.
  credentials?: boolean | { pattern?: RegExp; allow?: Record<string, string> };
  // Tables that must be in the dump: the ones that hold what exists nowhere else.
  required?: string[];
  // Tables counted live straight after the dump. Each must be dumped with exactly its live row
  // count, and the run is refused if every one dumped empty: an emptied database matches its own
  // counts. Name tables only the operator writes, since a reader's write between the dump and the
  // count would fail the night.
  counted?: string[];
  // The site's own checks, run after the standard ones. Each string is one failed check.
  check?: (dump: DumpResult) => string[] | Promise<string[]>;
  // Passed to pruneDumps. The default is its graduated retention.
  retention?: { policy?: RetentionPolicy; retentionDays?: number; minKept?: number };
}

export interface BackupResult {
  dump: DumpResult;
  pruned: PruneResult;
}

// A run that failed its checks. Its objects stay as evidence, without the marker, so it is
// never the newest dump and the health age keeps growing until a good run lands. A run refused
// for a credential column wrote nothing: `dump.keys` is empty.
export class BackupIncomplete extends Error {
  constructor(
    readonly dump: DumpResult,
    readonly problems: string[],
  ) {
    super(`dump ${dump.run_id} was left incomplete: ${problems.join("; ")}`);
    this.name = "BackupIncomplete";
  }
}

// The checks every site makes: something was dumped, no excluded table is in it, and every
// required table is. One message per failed check; empty means the dump may be marked complete.
export function standardProblems(
  dump: DumpResult,
  options: { exclude?: string[]; required?: string[] } = {},
): string[] {
  const problems: string[] = [];
  const names = new Set(dump.tables.map((t) => t.name));
  const rows = dump.tables.reduce((sum, t) => sum + t.rows, 0);
  if (dump.tables.length === 0 || rows === 0)
    problems.push(`the dump holds ${dump.tables.length} tables and ${rows} rows`);
  for (const name of options.exclude ?? [])
    if (names.has(name)) problems.push(`${name} is in the dump but must be excluded`);
  for (const name of options.required ?? [])
    if (!names.has(name)) problems.push(`${name} is missing from the dump`);
  return problems;
}

// A column name that says it holds a credential, camelCase included: a password, secret, token,
// API, access, encryption, signing or private key, a passphrase, or the hash of a refresh token,
// one-time code or recovery code.
export const CREDENTIAL_COLUMN =
  /password|passwd|passphrase|secret|token|(?:api|access|encryption|signing|private)_?key|credential|refresh_?hash|code_?hash|recovery_?code|(?:^|_)otp(?:_|$)|(?:^|_)jwt(?:_|$)/i;

// The column names a CREATE TABLE statement declares, constraints left out. The statement is read the way SQLite
// reads it: a comma or parenthesis inside a comment, a quoted string (a default) or a quoted name (an identifier)
// splits nothing, so a comment between two columns cannot hide the second one from the credential check.
export function columnNames(sql: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  scan: for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i);
      if (end < 0) break;
      i = end;
      continue;
    }
    if (sql.startsWith("/*", i)) {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      let j = i + 1;
      // A doubled quote is one quote inside the text.
      while (j < sql.length && (sql[j] !== close || (close !== "]" && sql[j + 1] === close)))
        j += sql[j] === close ? 2 : 1;
      // A string is dropped; a name is kept whole, quotes and all. A string where a column's name belongs is its
      // name, as SQLite reads it.
      if (depth > 0 && (ch !== "'" || (depth === 1 && !current.trim())))
        current += sql.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      if (depth === 1) continue;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) break scan;
    } else if (ch === "," && depth === 1) {
      parts.push(current);
      current = "";
      continue;
    }
    if (depth > 0) current += ch;
  }
  parts.push(current);
  const names: string[] = [];
  for (const part of parts) {
    const text = part.trim();
    // A constraint, or an FTS5 option such as tokenize='porter', is not a column.
    if (!text || /^(constraint|primary|unique|foreign|check)\b|^\w+\s*=/i.test(text)) continue;
    const match = /^(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|'([^']+)'|(\S+))/.exec(text);
    const name = match?.[1] ?? match?.[2] ?? match?.[3] ?? match?.[4] ?? match?.[5];
    if (name) names.push(name);
  }
  return names;
}

// Each dumped table with a credential-looking column not in `allow` ("table.column"), named.
export function credentialProblems(
  dump: { tables: Array<{ name: string }> },
  schema: SchemaEntry[],
  options: { pattern?: RegExp; allow?: Record<string, string> } = {},
): string[] {
  const pattern = options.pattern ?? CREDENTIAL_COLUMN;
  const held = new Set(dump.tables.map((t) => t.name));
  const problems: string[] = [];
  for (const entry of schema) {
    if (entry.type !== "table" || !held.has(entry.name)) continue;
    const found = columnNames(entry.sql).filter(
      (c) => pattern.test(c) && !options.allow?.[`${entry.name}.${c}`],
    );
    if (found.length > 0)
      problems.push(
        `${entry.name} has credential-looking column(s) ${found.join(", ")} and is in the dump; exclude the table, rename the column or allow it with a reason`,
      );
  }
  return problems;
}

// Each counted table that was dumped is counted again live; a missing one is named by the required check.
async function countProblems(db: D1Like, dump: DumpResult, counted: string[]): Promise<string[]> {
  if (counted.length === 0) return [];
  const dumped = new Map(dump.tables.map((t) => [t.name, t.rows]));
  const present = counted.filter((name) => dumped.has(name));
  const live =
    present.length > 0
      ? await db.batch<{ n: number }>(present.map((name) => db.prepare(countSql(name))))
      : [];
  const problems = present.flatMap((name, i) => {
    const n = live[i]?.results[0]?.n;
    return n === dumped.get(name) ? [] : [`${name} dumped ${dumped.get(name)} rows but has ${n}`];
  });
  if (counted.every((name) => (dumped.get(name) ?? 0) === 0))
    problems.push("every counted table dumped empty");
  return problems;
}

// The nightly backup: refuse a credential column before anything is written, dump without the
// marker, run the standard and the site's checks, then write the marker and prune. Prune runs
// only after a marker, so a failing night deletes nothing.
export async function runCheckedBackup(
  db: D1Like,
  bucket: R2Like,
  options: BackupOptions = {},
): Promise<BackupResult> {
  const {
    required,
    counted = [],
    check,
    retention,
    excludeIfPresent = [],
    credentials = true,
    ...dumpOptions
  } = options;
  const plan = await readPlan(db);
  const present = new Set([...plan.tables, ...plan.fts.map((f) => f.name)]);
  const exclude = [
    ...new Set([
      ...(dumpOptions.exclude ?? []),
      ...excludeIfPresent.filter((name) => present.has(name)),
    ]),
  ];
  if (credentials) {
    const dumped = dumpableTables(plan)
      .filter((name) => !exclude.includes(name))
      .map((name) => ({ name }));
    const refused = credentialProblems(
      { tables: dumped },
      plan.schema,
      credentials === true ? {} : credentials,
    );
    if (refused.length > 0) {
      throw new BackupIncomplete(
        {
          ...runStart(dumpOptions),
          keys: [],
          tables: [],
          fts: plan.fts,
          excluded: exclude,
          checksums: {},
          shadow_skipped: plan.shadow,
          complete: false,
        },
        refused,
      );
    }
  }
  const dump = await dumpDatabase(db, bucket, { ...dumpOptions, exclude, markComplete: false });
  const problems = [
    ...standardProblems(dump, {
      exclude: [...exclude, ...excludeIfPresent],
      required: [...new Set([...(required ?? []), ...counted])],
    }),
    ...(await countProblems(db, dump, counted)),
    ...((await check?.(dump)) ?? []),
  ];
  if (problems.length > 0) throw new BackupIncomplete(dump, problems);
  await writeCompleteMarker(bucket, dump);
  const pruned = await pruneDumps(bucket, {
    prefix: dumpOptions.prefix,
    now: dumpOptions.now,
    ...retention,
  });
  return { dump, pruned };
}
