---
"@dustinedwards/d1-dump": patch
---

A table that fits one part is written with one R2 put instead of a three-call multipart upload (create, part, complete). The bytes and checksum are the same, so restore and the drill are unchanged, and a database of a hundred small tables dumps in about a third of the R2 round trips. A table over one part still streams as a multipart upload. This was the bulk of a 125 to 244 second nightly dump on txasm against its five-minute budget.
