---
"@dustinedwards/d1-dump": patch
---

`restoreDump` restores tables that reference each other. Before, two tables with foreign keys to one another (or a table whose rows name its own later rows) stopped the restore with "FOREIGN KEY constraint failed", since each batch had to hold every row its rows linked to. Rows now go in whatever their order, and every foreign key is checked once all of them are in: a link to a missing row still fails the restore, and the error now names the tables.
