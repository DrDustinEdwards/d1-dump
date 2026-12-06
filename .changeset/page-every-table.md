---
"@dustinedwards/d1-dump": minor
---

Page every table by default. `dumpDatabase` used to read each table not named in `paged` with one `SELECT *` inside a single batch, so every such table was in memory at once and a large one could exceed D1's 50 MB result cap or a Worker's memory. Every table is now read in keyset pages (its INTEGER primary key, a WITHOUT ROWID table's key, or its rowid; 20 rows first, then about 4 MiB a page, at most 5,000 rows) and streamed to R2 as one multipart object, so the dump format, restore and the drill are unchanged. One batch still fixes where each table ends and its row count, and the run fails unless the pages held exactly that count. `paged` is now an override: `{ idColumn, pageRows }` (both optional) or `false` to read a small table whole inside the snapshot batch. A row updated while the dump runs may be read before or after its change; use `false` for a small table that must be exact. README: Paging, One instant, and the Node range note.
