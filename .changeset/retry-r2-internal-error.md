---
"@dustinedwards/d1-dump": patch
---

A backup's R2 calls that fail with R2's internal error (10001, "please try again") are tried again after a pause, as a small write refused for its rate already was: writes, the parts of a large table, listings, reads and deletes. One passing R2 fault no longer fails a whole backup.
