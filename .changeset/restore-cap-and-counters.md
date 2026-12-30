---
"@dustinedwards/d1-dump": minor
---

A dump with `compress` now fails, and writes no marker, when a table's JSON is over what a restore reads from a compressed table file (64 MiB, `MAX_TABLE_BYTES`), so a run can no longer be complete and unrestorable. `maxTableBytes` raises the figure on the dump, on `restoreDump` and, as `--max-table-bytes`, on the drill. The dump also writes the AUTOINCREMENT counters (`sqlite_sequence`) into `_schema.json` and the restore sets them, so an id deleted before the dump is not given out again; a run written before this still restores, with each counter at the largest id restored.
