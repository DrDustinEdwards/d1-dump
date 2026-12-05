# CLAUDE.md - d1-dump

A per-table D1 dump into a site's own R2 bucket, with restore (`@dustinedwards/d1-dump`). `README.md` is the reference, including Restore.

## Rules for this repo

- **Production.** Never deploy, tag, release or run production DDL from a session, except a table drop Dustin approved on a card with row counts; a merge deploys. Back up and restore D1 only with d1-dump.

## Commands

- `npm test`.
