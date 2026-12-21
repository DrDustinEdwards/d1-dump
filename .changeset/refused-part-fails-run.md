---
"@dustinedwards/d1-dump": patch
---

A part R2 refuses while a compressed table is still streaming now fails the run and aborts the upload. Before, the write waited on a reader that had stopped, so the dump hung until the Worker was cut off.
