---
"@dustinedwards/d1-dump": patch
---

Fold repeated internals into one copy each: R2 error matching, list paging, the run pointer read, run start, row counts, the run's marker and schema read, scratch-name and files-backup-name checks, and the CLI's drill report. No API change; restore and the drills behave as before.
