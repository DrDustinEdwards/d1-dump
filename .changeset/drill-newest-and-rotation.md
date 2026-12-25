---
"@dustinedwards/d1-dump": minor
---

The weekly `drill --bucket` restores the newest run every week and, with it, one older run of the rotation. Before, it restored one run a week chosen by the week number from a newest-first list, so each new week's run moved the list along with the count and the drill landed on the same old backup again and again: a site's recent backups were never restored. The older turn is now counted from the oldest run, so new runs do not hold it in place. `rotatedDump` returns that older run, or null when the bucket holds none; the newest run's age is checked by its own drill, so the separate `newest` line is gone.
