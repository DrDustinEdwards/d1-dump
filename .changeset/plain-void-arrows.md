---
"@dustinedwards/d1-dump": patch
---

Scratch-database cleanup returns nothing through a plain block body, which Oxlint 1.96 requires (no meaningless `void`).
