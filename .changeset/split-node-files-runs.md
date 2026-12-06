---
"@dustinedwards/d1-dump": patch
---

Internal split with no change to the public API or behaviour: the Node drill code is `node.ts` (the drills), `node-bucket.ts` (the directory bucket) and `node-sqlite.ts` (the SQLite scratch database); `restoreFiles` is in `restore-files.ts`; retention and `pruneDumps` are in `retention.ts`.
