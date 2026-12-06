import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { assertScratchName, type Scratch } from "./drill.js";
import type { D1Like, D1Statement } from "./types.js";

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
