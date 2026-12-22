---
"@dustinedwards/d1-dump": patch
---

A small write that R2 answers with its internal error (10001, "please try again") is tried again after a pause, as a write refused for its rate already was, so one passing R2 fault no longer fails a whole backup.
