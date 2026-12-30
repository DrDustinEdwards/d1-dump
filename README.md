# d1-dump

A per-table D1 dump into a site's own R2 bucket, with a restore and a backup-age reading for health. It exists because `wrangler d1 export` cannot give a restore for a database that holds an FTS5 table: it refuses (`D1 Export error: cannot export databases with Virtual Tables (fts5)`) unless you pass `--compatibility sqlite3_cli_only` (Cloudflare changelog, 2026-11-12), and that dump targets the SQLite CLI only and cannot be imported back into D1.

Each site installs it. D1 Time Travel already restores any minute of the last 30 days in place. This covers what Time Travel does not: a restore into a copy you can inspect first, history past 30 days, and a copy you can take outside the account.

## Install

Installed by git tag, never from a registry. Use the newest tag on the [releases page](https://github.com/DrDustinEdwards/d1-dump/releases):

```sh
npm install --save-exact github:DrDustinEdwards/d1-dump#v<latest release>
```

**Node.** This is a library, so `engines.node` is a range (`>=24.14.1`) that any site on a current Node can install; `.nvmrc` pins the exact version (26.13.1) this repository's own tests and builds run on.

npm builds `dist/` on install through the `prepare` script. It needs no Cloudflare type package and no `nodejs_compat`.

## Dump nightly

```ts
import { runCheckedBackup } from "@dustinedwards/d1-dump";

export default {
  async scheduled(_event, env) {
    // The site's own D1 and R2 bindings. Refuses a credential column before it writes, marks the run complete,
    // then prunes: 14 daily, 8 weekly, 6 monthly; the newest complete run always kept.
    await runCheckedBackup(env.DB, env.BACKUPS, { exclude: ["session"] });
  },
};
```

Each run writes `backups/json/<run id>/<table>.json` (`{exported_at, table, rows}`) for every table, `_schema.json` (the CREATE statements), and then `_complete.json`. The marker is written last, so a run without it did not finish. It lists every object's SHA-256 under `checksums` (`sha256:<hex>`, or S3's composite `sha256-<chunks>:<hex>` for an object over 8 MiB, hashed as it streams). A single-chunk object is also sent with its SHA-256, so R2 refuses an upload that arrived damaged. `restoreDump`, `readDumpJson(bucket, key, missing, marker.checksums)` and the drill check them on read, so a table changed or cut short after the dump fails even with its row count intact. This catches damage, not a writer who can also rewrite the marker. A run written before 0.16.0 has no checksums: `restoreDump` refuses it unless the caller passes `allowUnchecked`, and the drill fails it. The tables are read from `sqlite_master`, so a table added by a migration is dumped with no list to edit.

- **FTS5.** Shadow tables are never dumped. An external-content FTS5 table (`content='posts'`) is rebuilt from its content table on restore. An internal-content one is dumped through its columns with its rowid. A contentless one (`content=''`) holds no text, so it is restored empty and reported. Any other virtual table fails the run.
- **Paging.** Every table is read in keyset pages and streamed to R2 as one multipart object per table, so no table is ever wholly in memory. The pages are keyed on the table's INTEGER primary key, the whole primary key of a WITHOUT ROWID table, or the rowid, and each query seeks past the last key read, so a page costs its own rows however deep the table is. The first page is 20 rows (D1 refuses a result over 50 MB and a row over 2 MB, so 20 rows always fit); each later page is sized from the rows already read to about 4 MiB of JSON, never over 5,000 rows. At those sizes a Worker (1,000 D1 queries per invocation on the paid plan, 50 on free, per [D1's limits](https://developers.cloudflare.com/d1/platform/limits/)) dumps about 4 GB (200 MB free) of table in one run. The object is the same `{exported_at, table, rows}` file as before, so restore, the drill and `readDumpJson` read it unchanged. Restore still holds one table file in memory (see Largest table it can restore), so paging the dump lifts the limit on dumping, not on restoring inside a Worker.
- **One instant.** One D1 batch (one transaction) fixes where each table ends. The pages then read up to that end, so rows added after the dump began are left out. The pages are separate queries, so a table that changes while it is dumped (edited or pruned in place) is still dumped, and the run does not fail: a row deleted before its page is read is absent, a row updated is read before or after the update, and a key is never read twice unless the primary key itself is updated mid-run, which the restore then refuses as a duplicate. The dump is therefore valid and restorable but not exact to one instant across tables. A table that must be exact can be read whole inside the batch with `paged: { settings: false }`; that holds it in memory and fails past D1's 50 MB result cap, so it is for small tables only. A table given an `idColumn` is also held to its snapshot row count, which fails the run on a key that repeats (and on a delete mid-run), because a repeated key makes a page skip rows.
- **Options.** `prefix`, `paged` (an override per table: `{ idColumn, pageRows }` to change the key or fix the page size, or `false` to read it whole), `exclude` (a name that is not a table fails the run; the table's rows are left out but its CREATE statement stays in `_schema.json`, so a restore creates it empty), `sidecars` (extra `_<name>.json` objects written before the marker), `compress`, and `maxTableBytes` (with `compress`, the largest table JSON a run accepts; see Restore, Size limit).
- **Compression.** With `compress: true` each table is written as `<table>.json.gz`, the same JSON gzipped (several times smaller; each table is compressed as it streams). `_schema.json`, the sidecars and `_complete.json` stay plain, and the marker lists the `.gz` keys. `restoreDump` and the drill read both kinds, so a bucket can hold plain and compressed runs while the old ones age out. A bucket object read through `get` needs `arrayBuffer()` to read a `.gz` key (an R2 binding has it). `readDumpJson(bucket, key, missing, checksums?, maxBytes?)` reads one table of either kind. To restore by hand, `gunzip` the table files.
- **BLOBs** are written as D1 returns them, an array of byte values, which D1 stores back as a BLOB. Integers beyond 2^53 lose precision, as they do everywhere in D1's JavaScript API.

## Report its age

```ts
import { backupHealth } from "@dustinedwards/d1-dump";

// In GET /health: { last_ok, age_hours, warning? }, the shape Capsid's /health uses
// and the Capsid console reads as backup.age_hours.
const backup = await backupHealth(env.BACKUPS);
```

It warns past 26 hours by default (`staleHours`), and never throws. It lists nothing: each marker write also points the pointer beside the prefix (`backups/json_latest.json` for the default `backups/json/`) at its run, and `latestDump` reads that pointer and the marker it names, two gets. A list is a Class A operation in R2 and a get Class B, and a health route on a custom domain is read from many data centers, so the Cache API cannot hold one listing for all of them. The pointer is outside the prefix because it is the one object a run overwrites, and a bucket lock rule on the prefix would refuse that (error 10069) on every run after the first. Only when the pointer is missing (runs written before 0.13.2) or names a run whose marker is gone does it list the bucket once, grouped by run (`delimiter: "/"`), and read the newest runs' markers.

## One call for a site's whole backup

A site's backup module is the same three functions: the nightly checked dump, a files pass per bucket, and the status `/health` and the operator API read. `createSiteBackup` holds that wiring, so a site states only its tables and its buckets:

```ts
import { createSiteBackup } from "@dustinedwards/d1-dump";

export const backup = createSiteBackup<Env>({
  dump: { exclude: ["session"], required: ["posts"], credentials: true }, // runCheckedBackup's options
  files: [
    { name: "media", source: (env) => env.MEDIA, timeBudgetMs: 180_000 },
    { name: "covers", source: (env) => env.COVERS },
  ],
});

await backup.runBackup(env); // the checked dump; throws BackupIncomplete
await backup.runFilesBackup(env); // every files pass; or runFilesBackup(env, ["covers"]) for one
const status = await backup.status(env); // { last_ok, age_hours, files: { media, covers }, warning? }
```

The database and bucket default to `env.DB` and `env.BACKUPS`; pass `db` and `bucket` to read others. Each files option is `backupFiles`' (`name`, `prefix`, `maxObjects`, `timeBudgetMs`, `keepDeletedDays`) plus `source`. `runBackup(env, now?)` and `runFilesBackup(env, names?, now?)` take the run's clock for a cron that hands one. `status` is `backupHealth` with each pass's `filesHealth` under `files` by its name, the same shape on every site; `warning` joins the dump's and each stale pass's (`media files: ...`) with `; `. It never throws. Two passes with one name throw when the backup is created, not at 03:00.

## Back up files

A site's media and upload buckets are backed up into its backups bucket, beside the dumps, by the same nightly job:

```ts
import { backupFiles, filesHealth } from "@dustinedwards/d1-dump";

await backupFiles(env.MEDIA, env.BACKUPS, { name: "media" }); // copies under files/media/<key>
const files = await filesHealth(env.BACKUPS, { name: "media" }); // in /health, beside backup
```

`prefix` limits a backup to the source keys that start with it, so one bucket's irreplaceable part can be backed up without the rest: `backupFiles(env.MEDIA, env.BACKUPS, { name: "journal", prefix: "journal/" })`. A copy keeps the whole key (`files/journal/journal/<rest>`), and copies under `files/<name>/` outside the prefix are neither checked nor removed. Give a backup a new name when its prefix changes, since its progress and `_complete.json` belong to the old one.

Each object is copied to `files/<name>/<key>` with its `httpMetadata` and `customMetadata`, its body streamed from the source's `get` to the backup's `put`, never held whole. The copy carries the source's etag in its customMetadata (`d1-dump-source-etag`), so the next pass skips an object whose etag has not changed and copies one that has. The comparison is etag to etag, so it holds for a multipart object too, whose etag is not a digest of its bytes. An object listed in the source and gone before it is read is counted in `gone`, not an error.

The source is walked in key order beside the backup's copies, so a copy with no source object is found in the same walk. It is kept for `keepDeletedDays` (default 30) from the pass that first saw it gone, then removed. An object that comes back before then stops the clock. A `keepDeletedDays` that is not a number of days, 0 or more, throws. A pass that finds the source listing nothing while the backup holds copies also throws, marking nothing gone and writing no `_complete.json`, because a wrong binding or prefix looks the same as an emptied bucket; `allowEmptySource: true` says the source really is empty.

**One run, one budget.** A run stops after `maxObjects` copies and removals (default 1000) or `timeBudgetMs` (default 5 minutes), whichever comes first, and saves the last key it handled in `files/<name>/_progress.json`. The next run goes on from that key. A key is used rather than R2's list cursor, which is not documented to outlive the run that made it. A Worker's limits are at developers.cloudflare.com/workers/platform/limits: 10,000 subrequests per invocation on Workers Paid, 30 seconds of CPU for a cron more often than hourly, and 15 minutes of wall time. A copy streams, so its CPU is small.

**Complete.** The run that reaches the end of the walk writes `files/<name>/_complete.json` (`started_at`, `finished_at`, and the pass's counts: `objects`, `copied`, `skipped`, `gone`, `kept_deleted`, `removed`, `locked`, `reserved`). `filesHealth` reads it into the same `{ last_ok, age_hours, warning? }` as `backupHealth`, and warns past 26 hours (`staleHours`). A first pass over a large bucket can take several nights, and health warns until it finishes. A source key named `_progress.json` or `_complete.json` cannot be copied, since those are the backup's own names; it is returned in `reserved` and the pass is not marked complete.

**Bucket locks.** R2 refuses to delete or overwrite an object a lock rule still holds (error 10069). A removal or a re-copy that a lock refuses is counted in `locked` and tried again by the next pass; the run goes on. Any other failure throws, and the next run resumes from the last saved key.

## Restore files

```ts
import { restoreFiles } from "@dustinedwards/d1-dump";

const plan = await restoreFiles(env.BACKUPS, env.MEDIA, { name: "media", prefix: "img/2026/" }); // a dry run
const done = await restoreFiles(env.BACKUPS, env.MEDIA, {
  name: "media",
  prefix: "img/2026/",
  apply: true,
});
```

`restoreFiles(backup, target, { name, prefix, apply, overwrite })` copies a files backup back into a bucket: `files/<name>/<key>` to `<key>`, with the `httpMetadata` and `customMetadata` it was backed up with (less `d1-dump-source-etag`), each body streamed. **It is a dry run unless `apply` is true**: nothing is written, and the result says what would be. `prefix` limits it to keys that start with it, as the source named them (`""`, the default, is the whole backup).

Each copy is compared with the target, which is listed once beside the backup in key order rather than read per key: a key the target lacks is `missing` and is restored; one at the copy's version is `same`; one with other bytes `differs` and is left alone unless `overwrite` is set, so a restore into the live bucket puts back only what was lost. The result has the counts (`objects`, `missing`, `same`, `differs`, `written`) and the first 100 keys of each list (`restore`, `differ`). Like `backupFiles`, a run stops at `maxObjects` writes or `timeBudgetMs` and returns `complete: false` with `after`; pass it back as `after` to go on. The backup holds the newest version of each file and keeps a deleted one for `keepDeletedDays` (30) after the pass that first saw it gone, so a file deleted longer ago than that, or an older version of one since replaced, is not in it.

**The files drill.** `npx d1-dump drill-files --bucket <backups bucket> [--name <files backup>]... [--sample 5]` proves a files backup restores: for each files backup in the bucket (every `files/<name>/`, unless named), it downloads a sample of copies spread evenly over its keys through the R2 REST API, restores them with `restoreFiles` (`apply: true`) into a scratch directory, never a bucket, and checks each restored file against its copy: the same length and SHA-256, and the MD5 the API's etag names when it is a single-part etag. A backup with no `_complete.json` yet is drilled with a note. A backup whose last complete pass counted no source objects passes (there is nothing to restore); one with no copies and no such pass fails. A key or backup name that would land outside the scratch directory (a `..`, an absolute name) stops the drill with exit 3 before it is written. It needs only R2 read (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`) and exits 0 passed, 1 a check failed or a named backup holds no copy, 3 could not run; a bucket with no files backup passes with nothing to drill. devkit's `restore-drill.yml` runs it after the D1 drill.

From a seat with no Worker, one file goes back with wrangler: `npx wrangler r2 object get <backups bucket>/files/<name>/<key> --file <local file> --remote`, then `npx wrangler r2 object put <bucket>/<key> --file <local file> --content-type <type> --remote`.

## Restore

```ts
import { latestDump, restoreDump } from "@dustinedwards/d1-dump";

const latest = await latestDump(env.BACKUPS);
await restoreDump(env.SCRATCH_DB, env.BACKUPS, latest.prefix); // into an EMPTY database; it throws on one that has a table
```

`restoreDump` runs each `_schema.json` entry only if it is the one CREATE its type names, and creates the tables, refuses any table whose rows do not carry exactly the columns its `CREATE` statement in `_schema.json` has (a column missing from every row is caught, not only one missing from some), inserts the rows parents first, rebuilds external FTS5 indexes, and only then creates indexes, triggers and views, so no trigger fires on restored rows. It checks every table's count against the marker and throws on a mismatch. A table that `_schema.json` creates must have rows in the marker, be an FTS5 table, or be named in the marker's `excluded`; any other is refused before anything is written, since it would restore empty.

**AUTOINCREMENT counters.** `_schema.json` carries the rows of `sqlite_sequence`, and the restore sets each counter once the rows are in, so an id deleted before the dump is not given out again. A run written before the counters were dumped holds none and still restores: each counter is then the largest id restored, so an id deleted from the end of a table can be reused.

**Foreign keys.** Tables may reference each other in any cycle, and a table may reference itself. Each batch turns `PRAGMA defer_foreign_keys` on for its inserts and off before it commits, which [D1 documents](https://developers.cloudflare.com/d1/sql-api/foreign-keys/) as dropping the batch's open violations, so a row can go in before the row it links to. Once every row is in, `PRAGMA foreign_key_check` runs on each table that has a foreign key, and a link to a missing row throws, naming the two tables and the count. Rows written after the restore are held to their foreign keys as usual.

**Size limit.** `restoreDump` reads one table's file whole (paging applies only to the dump), so a table file over about 40 MB will not restore inside a Worker. A gzip table file is read up to 64 MiB decoded (`MAX_TABLE_BYTES`) and refused past that, and a dump with `compress` fails, writing no marker, when a table's JSON is over the same figure, so a complete compressed run is one the default restore can read. To keep a larger table compressed, set `maxTableBytes` on the dump and the same or more on the restore (`restoreDump(db, bucket, prefix, { maxTableBytes })`, or `--max-table-bytes` on the drill). Restore a file that large from Node, against a local D1 through Miniflare as the tests do. The figures are under "Largest table it can restore" below.

## Complete only after your own checks

`runCheckedBackup` is the nightly job every site runs: dump without the marker, check, mark complete, prune.

```ts
import { runCheckedBackup } from "@dustinedwards/d1-dump";

await runCheckedBackup(env.DB, env.BACKUPS, {
  exclude: ["session"], // credential tables, which a backup must never carry
  required: ["posts", "journal"], // what exists nowhere else
  counted: ["posts"], // required too, and its dumped rows must equal a live count
  check: (dump) => [], // the site's own checks, one message per failure
  excludeIfPresent: ["account"], // excluded while it exists; a migration may already have dropped it
  credentials: { allow: { "posts.token_count": "a count, not a token" } }, // or true; on unless `credentials: false`
});
```

`excludeIfPresent` is for a credential table a migration is dropping: it is excluded when it exists and skipped when it does not, so the run passes whether the deploy or the migration lands first (a name in `exclude` that is not a table fails the run). `credentials` refuses a dump that carries a column whose name says it holds a credential (`CREDENTIAL_COLUMN`: password, passphrase, secret, token, API, access, encryption, signing or private key, a refresh token's, one-time code's or recovery code's hash; `pattern` replaces it): exclude the table, rename the column, or list it in `allow` as `"table.column"` with the reason it is safe. It is on unless `credentials: false`, and it runs before anything is written, so a refused run leaves no object in the bucket (`BackupIncomplete.dump.keys` is empty). It reads FTS5 columns too; `sidecars` are the caller's JSON and are not scanned. `credentialProblems` and `columnNames` are the same check on their own.

The standard checks refuse an empty dump, an excluded table in the dump and a missing required one. Each `counted` table is counted again straight after the dump and must match what was dumped, and the run is refused if every counted table dumped empty, since an emptied database matches its own counts. Count only tables the operator writes: a reader's write between the dump and the count fails the night. A failed check throws `BackupIncomplete` (with `dump` and `problems`), leaves the run without its marker and prunes nothing, so the scheduled run fails and the health age keeps growing. `standardProblems` is the same checks on their own. For a different order, call the pieces yourself:

```ts
import { dumpDatabase, writeCompleteMarker } from "@dustinedwards/d1-dump";

const dump = await dumpDatabase(env.DB, env.BACKUPS, { markComplete: false });
if (await looksHealthy(env.DB)) await writeCompleteMarker(env.BACKUPS, dump);
```

A run left without its marker keeps its objects as evidence of what the database held that day. It is never the newest dump `latestDump` returns, and it holds no slot in the retention policy. It is deleted once it falls outside the daily window.

## Restore drill

A backup is proven by restoring it. The drill restores a dump into a scratch database it creates, checks the copy, and deletes the scratch database whatever the outcome. It has two backends: **sqlite**, a local SQLite file that needs no credential, for the weekly run; and **d1**, a scratch D1 database, for a run by hand.

```ts
import { runRestoreDrill } from "@dustinedwards/d1-dump";

const result = await runRestoreDrill(env.BACKUPS, {
  createScratch: async (name) => ({ db: scratchDb(name), delete: () => dropDb(name) }), // name is restore-drill-<date>-<pid>
});
if (!result.ok)
  throw new Error(
    result.checks
      .filter((c) => !c.ok)
      .map((c) => `${c.name}: ${c.detail}`)
      .join("; "),
  );
```

From Node or CI, against a dump downloaded to a directory (`<dir>/backups/json/<run id>/...`):

```sh
npx d1-dump drill --dir ./dump                                  # sqlite, no credential
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npx d1-dump drill --dir ./dump --backend d1
```

From a bucket, which is how every site's CI runs the weekly drill:

```sh
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npx d1-dump drill --bucket <bucket name> [--prefix backups/json/]
```

`--bucket` lists the bucket through Cloudflare's R2 REST API, downloads complete runs under `--prefix` (default `backups/json/`) and nothing else: the newest run every week, held to `--max-age-hours`, and with it one older run, this week's turn in a rotation through the newest run of each older week and month the bucket holds (so the backup you would restore today is proved every week, a month or two of weekly drills reaches every older run, and rot in an old backup is found; `--newest` drills the newest only). The older run's age is not checked, and its lines end the output, the first marked `[rotation]`; if only the older run fails, its lines come first. Each run is downloaded (the objects its marker lists, then the marker) into a temporary directory and drilled with sqlite. The token needs only R2 read on the bucket. It is sent only as the Authorization header and never printed. The directory is removed afterwards. The first line says what happened, and the exit code matches it: 0 `restore drill PASSED`, 1 `restore drill FAILED` (a check failed, including no complete run in the bucket), 3 `restore drill could not run` (no credentials, or the API refused or failed). `--backend d1` and `--max-age-hours` work as they do with `--dir`.

With `--dir` and no `--backend`, the drill uses sqlite even when the Cloudflare variables are set, and its first output line says which ran and why. `--backend d1` without the variables is an error. The sqlite backend uses `node:sqlite`, built into Node (unflagged since 22.13; this package already requires Node 24.14.1), so it adds no dependency. Its scratch file lives in its own temporary directory, named `restore-drill-<date>-<pid>`, and the `scratch` check fails if the directory is still there after the delete. A batch is one transaction, as D1's is, and a BLOB comes back as a BLOB.

The d1 backend's token needs to create and delete D1 databases, and that permission covers every database in the account, so keep it out of scheduled CI. It is read from the environment, sent only as the Authorization header, and never printed. `--prefix backups/json/<run id>/` pins a run (the newest complete one is used otherwise) and `--max-age-hours off` skips the freshness check. The exit code is 1 when any check fails.

Eight checks run, and each reports what it read, so "ok" cannot mean "read nothing":

| Check        | Fails when                                                                                                                                                                                                                                                 |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dump`       | no complete run, or its marker is more than 26 hours old                                                                                                                                                                                                   |
| `restore`    | `restoreDump` throws, which includes its own count, checksum and foreign key checks                                                                                                                                                                        |
| `checksums`  | an object the marker lists has no checksum in it, or a sidecar does not match its checksum (the tables and the schema are checked by `restore`)                                                                                                            |
| `counts`     | a table, counted again after the restore, differs from the marker, or the copy holds no rows                                                                                                                                                               |
| `fts`        | an external FTS5 index holds fewer documents than its content table (counted through `_docsize`, because `COUNT(*)` on an external-content FTS5 table reads through to the content table and cannot disagree), or an internal one fewer than the dump held |
| `search`     | a word taken from a restored row is not found through the index, or the database has FTS5 tables but none held a word to search for (a database with no FTS5 table passes and says so)                                                                     |
| `statements` | any statement sent was over D1's 100,000 byte cap, or none was sent                                                                                                                                                                                        |
| `scratch`    | the scratch database was not deleted; the detail names it                                                                                                                                                                                                  |

**No statement over the cap is ever sent.** Every statement passes through `guardStatements`, which measures the SQL text in UTF-8 bytes and throws on one over 100,000 before it reaches the database. Rows go in as short `INSERT ... VALUES (?1, ?2, ...)` statements with the values bound, so a row of any size is a short statement. `wrangler d1 export` once wrote a 141 KB paper as one literal `INSERT`, which D1 refused. `test/drill.test.ts` restores a 141 KB value with newlines, quotes and carriage returns, and a 1.5 MB value, byte for byte, and reads the longest statement and the largest bound value from the guard. The same test shows the cap is live in the test runtime by sending a 141 KB value as a literal, which is refused.

**Does D1 cap a single bound value?** Yes, at the row. D1's limits page lists "Maximum string, BLOB or table row size: 2,000,000 bytes (2 MB)" and "Maximum SQL statement length: 100,000 bytes", and does not say whether bound values count toward the second. Measured against the D1 that Miniflare 4.20260701.0 runs (workerd): a 141,000 character bound value is accepted, so is a 2,100,000 character one, and a 5,000,000 character one is refused with `string or blob too big: SQLITE_TOOBIG`. The same 141,000 characters as a literal in the statement is refused with `statement too long: SQLITE_TOOBIG`. So locally bound values do not count toward the 100 KB statement length, and they are capped by the string size instead. Not yet measured against Cloudflare's remote D1: the first d1 drill over a dump that holds a value over 100 KB is that measurement. A value over 2 MB cannot be in a dump, because D1 would not have accepted it.

**Batches.** A batch is cut at 100 rows or at about 1 MB of bound text and BLOB, whichever comes first (`batchRows`, `batchBytes`), so a table of large rows is not sent a hundred rows to a request. A row over 1 MB is a batch of its own.

**Largest table it can restore.** `restoreDump` holds one table file as a string and as parsed rows at the same time. Measured in Node 24 (V8, as a Worker runs it) on a 20 MB file: the parsed rows took 1.18 times the file's size for many small rows and 1.0 times for a few large strings, so the string and the rows together are about 2.2 times the file. The R2 body that `text()` decodes can be live beside them, which makes 3 times the file the safe figure. A Worker isolate has 128 MB for the JavaScript heap and WebAssembly together (developers.cloudflare.com/workers/platform/limits), so budget about 40 MB for one table file inside a Worker, and never more than about 58 MB (128 / 2.2) before the runtime's own use. That is the table's JSON file, not the database: tables are restored one at a time, so the largest table sets the limit. From Node (the CLI) the limit is the heap, 4.5 GB by default on Node 24 (`v8.getHeapStatistics().heap_size_limit`), and the longest string V8 will build, 536,870,888 characters, so a table file over about 512 MB cannot be read at all. Neither figure has been run against a real dump of that size.

**What the sqlite backend cannot prove.** The checks are the same on both backends, and the 100,000 byte statement guard runs on both, but on sqlite it enforces the documented number against SQLite, not against D1. So sqlite does not show that D1 accepts every statement and value the restore sends: D1's remote bound-value cap (measured only against Miniflare's D1, above), its request and batch size limits, the REST API's own limits, or any difference between D1's SQLite build and Node's (FTS5 version, compile options). It is enough for a weekly check because the weekly question is whether this dump rebuilds into the right rows, a consistent FTS5 index and a working search, and none of that depends on D1's platform limits. Every row in a dump was accepted by D1 when it was written, and the restore sends values bound, never as literals. The d1 backend answers the platform question, and is run by hand, quarterly and after any change to the restore.

**Over REST.** The d1 backend cannot bind a BLOB through the REST API, so a table holding one fails the `restore` check with a message saying so. The sqlite backend restores BLOBs. To drill such a database against D1 itself, run the drill from a Worker with a binding.

**Running the d1 backend by hand.** It needs a token and creates a database, so it is run from the seat's machine, not scheduled. The token needs R2 read and D1 edit:

```sh
CLOUDFLARE_ACCOUNT_ID=<account id> CLOUDFLARE_API_TOKEN=<token> npx d1-dump drill --bucket <bucket> --backend d1
```

A d1 drill that dies before its `finally` leaves a database named `restore-drill-<date>-<pid>`. List them with `npx wrangler d1 list` and delete with `npx wrangler d1 delete <name>`.

**Measured against a local D1 (31 Oct 2026).** The drill's restore and checks were run with a scratch database on the D1 that `wrangler d1 --local` runs (Miniflare 4.20260730.0, workerd's D1), rather than on Node's SQLite, through `runRestoreDrill` with `createScratch` handing it a fresh Miniflare D1, as `test/drill.test.ts` does at a small size:

| Database                                                              | Tables | Rows   | Dump size | Dump  | Restore and checks | Result                                                                                                                  |
| --------------------------------------------------------------------- | ------ | ------ | --------- | ----- | ------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| a copy of a site's local database (dustinedwards.info), 3 FTS5 tables | 35     | 1,422  | 8.3 MB    | 1.4 s | 18.9 s             | all seven checks passed; 1,637 statements in 28 batches, the longest 1,589 bytes, the largest bound value 141,043 bytes |
| synthetic: one table of 2 KB rows with an external FTS5 index         | 1      | 20,000 | 38 MB     | 2.0 s | 2 min 55 s         | all seven checks passed                                                                                                 |

So the restore's statements and bound values are accepted by D1's own engine, the 141 KB value included, and on this machine the restore took 2 to 5 seconds a megabyte of dump. What this does not prove: Cloudflare's remote D1 and its REST API limits, which only the d1 backend above measures, and that run still needs a token that can create a database. That number, with a timed D1 Time Travel restore, is still owed: neither has been run against a remote database.

## Tests

`npm test` runs every check against real D1 and R2 in Miniflare, including a dump restored into a scratch database and compared row for row, and the restore drill on both backends (`test/drill.test.ts`, `test/sqlite.test.ts`).

## Retention

`pruneDumps` keeps the newest complete run of each of the last 14 UTC days, each of the last 8 ISO weeks (Monday to Sunday) and each of the last 6 calendar months, counting the current day, week and month. The three sets overlap, so a daily history leaves about 25 runs and reaches back six months. The newest complete run is never deleted, and nothing is deleted while the bucket holds no complete run, which is what a wrong or emptied bucket looks like.

Pass another policy per caller:

```ts
await pruneDumps(env.BACKUPS, { policy: { daily: 7, weekly: 4, monthly: 12 } });
```

Passing `retentionDays` or `minKept` asks for the older flat rule instead: a run older than `retentionDays` (default 90) is deleted, except that the `minKept` (default 14) newest complete runs are kept whatever their age.

`selectStaleRuns(runs, options)` is the same rule without a bucket: give it `{ id, complete }` for each run (run ids as `runIdFor` makes them) and it returns the ids retention would delete, newest first. `pruneDumps` is `selectStaleRuns` over the runs under a prefix, then a delete. A caller that holds its runs another way, such as a directory of run folders, uses it to apply the same rule instead of copying it.

**Bucket locks.** An R2 bucket lock rule makes R2 refuse to delete an object younger than the rule's age, with error 10069 (`ObjectLockedByBucketPolicy`, developers.cloudflare.com/r2/api/error-codes/). `pruneDumps` deletes each stale run on its own, its `_complete.json` first and then the rest, so a run that is only partly deleted is never left looking complete. A run whose delete is refused by a lock is left in place and counted in the result's `locked` (`kept + pruned + locked` is every run under the prefix), and the prune goes on to the next run; a later prune selects it again and deletes it once the lock has aged off it. Any other delete failure still throws. A lock shorter than the daily window (13 days for the default 14) only ever refuses a run retention deletes young: a second run on the same UTC day, whose older copy is stale at once.
