---
"@dustinedwards/d1-dump": patch
---

A dump stamped more than ten minutes ahead of the clock is refused, a pointer naming such a run is replaced by the next real dump, and the drill fails a dump from the future instead of passing it as fresh. The pointer write is conditional on the pointer as it was read, so two runs finishing together cannot leave the older run last. `restoreFiles` throws when a copy it listed cannot be read, rather than report a complete restore, and lists a key only once it is written.
