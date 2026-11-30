---
"@dustinedwards/d1-dump": minor
---

The weekly `drill --bucket` rotates through the retained runs: each week it takes the next of the newest run, the newest of each older week and the newest of each older month, so rot in an older backup is caught. The newest run's freshness is still checked on its own line. `--newest` (`newest: true`) drills the newest run only. New exports `rotationIds` and `rotatedDump`.
