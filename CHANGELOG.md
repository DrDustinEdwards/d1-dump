# @dustinedwards/d1-dump

## 1.2.0

### Minor Changes

- A dump with `compress` now fails, and writes no marker, when a table's JSON is over what a restore reads from a compressed table file (64 MiB, `MAX_TABLE_BYTES`), so a run can no longer be complete and unrestorable. `maxTableBytes` raises the figure on the dump, on `restoreDump` and, as `--max-table-bytes`, on the drill. The dump also writes the AUTOINCREMENT counters (`sqlite_sequence`) into `_schema.json` and the restore sets them, so an id deleted before the dump is not given out again; a run written before this still restores, with each counter at the largest id restored.

### Patch Changes

- A files backup keeps a gone copy named `constructor` or `__proto__` for its window like any other, refuses a `keepDeletedDays` that is not a number of days, and refuses a pass whose source lists nothing while the backup holds copies (`allowEmptySource` allows it). The credential check reads a column named in single quotes. A restore refuses a table the schema creates when the marker neither holds its rows nor names it as excluded.

## 1.1.0

### Minor Changes

- The weekly `drill --bucket` restores the newest run every week and, with it, one older run of the rotation. Before, it restored one run a week chosen by the week number from a newest-first list, so each new week's run moved the list along with the count and the drill landed on the same old backup again and again: a site's recent backups were never restored. The older turn is now counted from the oldest run, so new runs do not hold it in place. `rotatedDump` returns that older run, or null when the bucket holds none; the newest run's age is checked by its own drill, so the separate `newest` line is gone.

## 1.0.3

### Patch Changes

- `restoreDump` restores tables that reference each other. Before, two tables with foreign keys to one another (or a table whose rows name its own later rows) stopped the restore with "FOREIGN KEY constraint failed", since each batch had to hold every row its rows linked to. Rows now go in whatever their order, and every foreign key is checked once all of them are in: a link to a missing row still fails the restore, and the error now names the tables.

## 1.0.2

### Patch Changes

- A backup's R2 calls that fail with R2's internal error (10001) or its unavailability (10043) are tried again after a pause, as a small write refused for its rate already was: writes, the parts of a large table, listings, reads and deletes. One passing R2 fault no longer fails a whole backup.

## 1.0.1

### Patch Changes

- A table that fits one part is written with one R2 put instead of a three-call multipart upload (create, part, complete). The bytes and checksum are the same, so restore and the drill are unchanged, and a database of a hundred small tables dumps in about a third of the R2 round trips. A table over one part still streams as a multipart upload. This was the bulk of a 125 to 244 second nightly dump on txasm against its five-minute budget.
- A part R2 refuses while a compressed table is still streaming now fails the run and aborts the upload. Before, the write waited on a reader that had stopped, so the dump hung until the Worker was cut off.

## 1.0.0

### Major Changes

- First stable release, 1.0.0. The public API is now stable: breaking changes from here on need a new major version. No code, token or class changes in this release.

## 0.20.0

### Minor Changes

- Page every table by default. `dumpDatabase` used to read each table not named in `paged` with one `SELECT *` inside a single batch, so every such table was in memory at once and a large one could exceed D1's 50 MB result cap or a Worker's memory. Every table is now read in keyset pages (its INTEGER primary key, a WITHOUT ROWID table's key, or its rowid; 20 rows first, then about 4 MiB a page, at most 5,000 rows) and streamed to R2 as one multipart object, so the dump format, restore and the drill are unchanged. One batch still fixes where each table ends. Tables that are edited or pruned while the dump runs are dumped without failing (a deleted row is absent, an updated one is read before or after); only a table given an `idColumn` is still held to its snapshot row count. `paged` is now an override: `{ idColumn, pageRows }` (both optional) or `false` to read a small table whole inside the snapshot batch. Use `false` for a small table that must be exact. README: Paging, One instant, and the Node range note.

### Patch Changes

- The credential-column check reads a CREATE statement the way SQLite does. A comma in a comment between two columns, or a parenthesis in a default string, no longer hides a later column such as `token` from the check. README: the drill runs eight checks, not seven; the restoreFiles resume path has a test.
- A dump stamped more than ten minutes ahead of the clock is refused, a pointer naming such a run is replaced by the next real dump, and the drill fails a dump from the future instead of passing it as fresh. The pointer write is conditional on the pointer as it was read, so two runs finishing together cannot leave the older run last. `restoreFiles` throws when a copy it listed cannot be read, rather than report a complete restore, and lists a key only once it is written.
- Internal split with no change to the public API or behavior: the Node drill code is `node.ts` (the drills), `node-bucket.ts` (the directory bucket) and `node-sqlite.ts` (the SQLite scratch database); `restoreFiles` is in `restore-files.ts`; retention and `pruneDumps` are in `retention.ts`.

## 0.19.1

### Patch Changes

- Scratch-database cleanup returns nothing through a plain block body, which Oxlint 1.96 requires (no meaningless `void`).

## 0.19.0

### Minor Changes

- The weekly `drill --bucket` rotates through the retained runs: each week it takes the next of the newest run, the newest of each older week and the newest of each older month, so rot in an older backup is caught. The newest run's freshness is still checked on its own line. `--newest` (`newest: true`) drills the newest run only. New exports `rotationIds` and `rotatedDump`.

## 0.18.1

### Patch Changes

- Fold repeated internals into one copy each: R2 error matching, list paging, the run pointer read, run start, row counts, the run's marker and schema read, scratch-name and files-backup-name checks, and the CLI's drill report. No API change; restore and the drills behave as before.

## 0.18.0

### Minor Changes

- Hardening from the 2026-11-25 audit. `runCheckedBackup` checks for credential columns before it writes anything and does it by default (`credentials: false` turns it off), and the name pattern covers passphrases, one-time and recovery codes, and access, encryption and signing keys, FTS5 columns included. `restoreDump` refuses a marker without checksums (`allowUnchecked` for a run from before 0.16.0), a schema entry that is not the CREATE its type names, and a target that is not empty. Gunzip stops at 64 MiB. `drill --dir` uses sqlite unless `--backend d1` is passed, the REST bucket client refuses dot segments, the scratch D1 client encodes the account id, and the search check no longer logs a word from a row.

## 0.17.1

### Patch Changes

- Restore tables with generated columns: the dump holds them, the restore leaves them to SQLite.

## 0.17.0

### Minor Changes

- Export `listAllKeys`, so a site lists every key under a prefix without copying it.

## 0.16.3

### Patch Changes

- A small object R2 refuses with error 10058, "Reduce your concurrent request rate for the same object", is written again after a pause (four tries, doubling from half a second). Overlapping runs write the same latest pointer and progress objects, and one refusal failed the whole backup (Carrel's CARREL-8).

## 0.16.2

### Patch Changes

- The files drill passes a files backup whose last complete pass found no files in its source, instead of failing it with "no copies".
