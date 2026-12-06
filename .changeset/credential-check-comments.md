---
"@dustinedwards/d1-dump": patch
---

The credential-column check reads a CREATE statement the way SQLite does. A comma in a comment between two columns, or a parenthesis in a default string, no longer hides a later column such as `token` from the check. README: the drill runs eight checks, not seven; the restoreFiles resume path has a test.
