import { resetDb } from "@dustinedwards/devkit/d1";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  BackupIncomplete,
  COMPLETE_MARKER,
  CREDENTIAL_COLUMN,
  columnNames,
  backupFiles,
  createSiteBackup,
  filesHealth,
  latestDump,
  restoreFiles,
  runCheckedBackup,
  runIdFor,
  type D1Like,
  type R2FilesLike,
  type R2Like,
} from "../src/index.js";
import { SITE_ROWS, SITE_SCHEMA, bytesSource, exec, faultsOnce, sandbox } from "./helpers.js";

let src: D1Like;
let bucket: R2Like;
let media: R2FilesLike;
let dispose: () => Promise<void>;

beforeEach(async () => {
  ({ src, bucket, media, dispose } = await sandbox());
  await exec(src, [...SITE_SCHEMA, ...SITE_ROWS]);
});
afterEach(async () => dispose());

const NOW = new Date("2026-10-20T03:17:00.000Z");

async function hasMarker(runId: string): Promise<boolean> {
  return (await bucket.get(`backups/json/${runId}/${COMPLETE_MARKER}`)) !== null;
}

test("a dump that passes every check is marked complete and pruned, though R2 refuses the pointer write once for each reason that passes", async () => {
  let refused = 0;
  const refusals = [
    "Reduce your concurrent request rate for the same object. (10058)",
    "We encountered an internal error. Please try again. (10001)",
    "Service temporarily unavailable. (10043)",
  ];
  const limited = {
    put: async (key: string, value: string | Uint8Array, options?: object) => {
      if (key.endsWith("_latest.json") && refused < refusals.length)
        throw new Error(`put: ${refusals[refused++]}`);
      return bucket.put(key, value, options);
    },
    get: (key: string) => bucket.get(key),
    list: (options: Parameters<R2Like["list"]>[0]) => bucket.list(options),
    delete: (keys: string | string[]) => bucket.delete(keys),
    createMultipartUpload: (key: string, options?: object) =>
      bucket.createMultipartUpload(key, options),
  } as R2Like;
  const { dump, pruned } = await runCheckedBackup(src, limited, {
    now: NOW,
    exclude: ["settings"],
    required: ["posts", "comments"],
  });
  expect(refused).toBe(3);
  expect(await hasMarker(dump.run_id)).toBe(true);
  expect((await latestDump(bucket))?.run_id).toBe(dump.run_id);
  expect(pruned).toEqual({ kept: 1, pruned: 0, locked: 0 });
});

test("a missing required table leaves the run without its marker and throws", async () => {
  const err = await runCheckedBackup(src, bucket, {
    now: NOW,
    required: ["posts", "journal"],
  }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(BackupIncomplete);
  expect((err as BackupIncomplete).problems).toEqual(["journal is missing from the dump"]);
  expect(await hasMarker(runIdFor(NOW))).toBe(false);
  expect(await latestDump(bucket)).toBeNull();
});

test("an emptied database is refused, though it dumps cleanly", async () => {
  // hits is contentless FTS5, which refuses DELETE; a database emptied of everything else is still refused.
  await resetDb(src, { keep: ["hits"] });
  const err = (await runCheckedBackup(src, bucket, { now: NOW }).catch(
    (e: unknown) => e,
  )) as BackupIncomplete;
  expect(err.problems).toEqual([expect.stringMatching(/ and 0 rows$/)]);
});

test("the site's own check runs after the standard ones and can refuse the run", async () => {
  const seen: string[] = [];
  const err = (await runCheckedBackup(src, bucket, {
    now: NOW,
    check: (dump) => {
      seen.push(dump.run_id);
      return dump.tables.find((t) => t.name === "posts")?.rows === 2
        ? ["posts dumped 2 rows but has 3"]
        : [];
    },
  }).catch((e: unknown) => e)) as BackupIncomplete;
  expect(seen).toEqual([runIdFor(NOW)]);
  expect(err.problems).toEqual(["posts dumped 2 rows but has 3"]);
  expect(await hasMarker(runIdFor(NOW))).toBe(false);
});

test("a failing night prunes nothing, so older complete runs survive it", async () => {
  const old = await runCheckedBackup(src, bucket, { now: new Date("2026-09-01T03:17:00.000Z") });
  await runCheckedBackup(src, bucket, { now: NOW, required: ["nope"] }).catch(() => undefined);
  expect(await hasMarker(old.dump.run_id)).toBe(true);
  expect((await latestDump(bucket))?.run_id).toBe(old.dump.run_id);
});

test("a counted table must match its live count, and all counted tables empty is refused", async () => {
  // A row written between the dump and the count, as a lost row would look.
  let counting = false;
  const racing: D1Like = {
    prepare: (sql) => (
      (counting ||= sql.startsWith("SELECT COUNT(*) AS n FROM")),
      src.prepare(sql)
    ),
    batch: async (statements) => {
      if (counting)
        await exec(src, ["INSERT INTO comments (id, post_id, text) VALUES (4, 2, 'late')"]);
      return src.batch(statements);
    },
  };
  const err = (await runCheckedBackup(racing, bucket, {
    now: NOW,
    counted: ["posts", "comments"],
  }).catch((e: unknown) => e)) as BackupIncomplete;
  expect(err.problems).toEqual(["comments dumped 3 rows but has 4"]);
  expect(await hasMarker(runIdFor(NOW))).toBe(false);

  await exec(src, ["DELETE FROM comments", "DELETE FROM posts"]);
  const empty = (await runCheckedBackup(src, bucket, {
    now: NOW,
    counted: ["posts", "comments"],
  }).catch((e: unknown) => e)) as BackupIncomplete;
  expect(empty.problems).toEqual(["every counted table dumped empty"]);
  expect(
    (await runCheckedBackup(src, bucket, { now: NOW, counted: ["settings"] })).dump.run_id,
  ).toBe(runIdFor(NOW));
});

test("files are copied once, re-copied when changed, and a deleted one is kept for its window, then removed", async () => {
  const backup = bucket as unknown as R2FilesLike;
  const source = bytesSource(media);
  const photo = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251);
  await media.put("a.txt", "first", {
    httpMetadata: { contentType: "text/plain" },
    customMetadata: { alt: "a note" },
  });
  await media.put("img/photo.jpg", photo, { httpMetadata: { contentType: "image/jpeg" } });

  // A run that reaches its budget saves where it was, and the next carries the pass on.
  const first = await backupFiles(source, backup, { name: "media", now: day(0), maxObjects: 1 });
  expect([first.complete, first.counts.copied]).toEqual([false, 1]);
  expect(await filesHealth(backup, { name: "media", now: day(0) })).toMatchObject({
    last_ok: null,
  });
  const rest = await backupFiles(source, backup, { name: "media", now: day(0) });
  expect([rest.complete, rest.counts.copied]).toEqual([true, 2]);
  const copy = await backup.get("files/media/a.txt");
  expect([await copy?.text(), copy?.httpMetadata?.contentType, copy?.customMetadata?.alt]).toEqual([
    "first",
    "text/plain",
    "a note",
  ]);
  expect(
    new Uint8Array(
      await new Response(
        (await backup.get("files/media/img/photo.jpg"))?.body as ReadableStream,
      ).arrayBuffer(),
    ),
  ).toEqual(photo);

  expect((await backupFiles(source, backup, { name: "media", now: day(1) })).counts).toMatchObject({
    objects: 2,
    copied: 0,
    skipped: 2,
  });

  await media.put("a.txt", "second");
  await media.delete("img/photo.jpg");
  expect((await backupFiles(source, backup, { name: "media", now: day(2) })).counts).toMatchObject({
    copied: 1,
    skipped: 0,
    kept_deleted: 1,
  });
  expect(await (await backup.get("files/media/a.txt"))?.text()).toBe("second");

  // A bucket lock refuses the removal: counted, kept, and tried again by the next pass.
  const lock: R2FilesLike = {
    list: (o) => backup.list(o),
    get: (k) => backup.get(k),
    put: (k, v, o) => backup.put(k, v, o),
    delete: async () => {
      throw new Error("delete: Object is locked by bucket policy (10069)");
    },
  };
  expect((await backupFiles(source, lock, { name: "media", now: day(32) })).counts).toMatchObject({
    removed: 0,
    locked: 1,
  });
  expect((await backupFiles(source, backup, { name: "media", now: day(33) })).counts).toMatchObject(
    { objects: 1, removed: 1, locked: 0 },
  );
  expect(await backup.get("files/media/img/photo.jpg")).toBeNull();
  expect(await filesHealth(backup, { name: "media", now: day(34) })).toEqual({
    last_ok: day(33).toISOString(),
    age_hours: 24,
  });
});

const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

test("a gone file named constructor or __proto__ is kept for its window like any other, then removed", async () => {
  const backup = bucket as unknown as R2FilesLike;
  const source = bytesSource(media);
  for (const key of ["constructor", "__proto__", "stays.txt"]) await media.put(key, key);
  await backupFiles(source, backup, { name: "media", now: day(0) });
  await media.delete(["constructor", "__proto__"]);
  const held = () =>
    Promise.all(["constructor", "__proto__"].map((k) => backup.get(`files/media/${k}`))).then(
      (copies) => copies.map((c) => c !== null),
    );
  // Seen gone on day 1, so the 30 days run to day 31, across passes.
  for (const n of [1, 2, 30]) {
    const pass = await backupFiles(source, backup, { name: "media", now: day(n) });
    expect([n, pass.counts.kept_deleted, pass.counts.removed]).toEqual([n, 2, 0]);
  }
  expect(await held()).toEqual([true, true]);
  expect((await backupFiles(source, backup, { name: "media", now: day(31) })).counts.removed).toBe(
    2,
  );
  expect(await held()).toEqual([false, false]);
});

test("a keepDeletedDays that is not a number of days is refused, and nothing is removed", async () => {
  const backup = bucket as unknown as R2FilesLike;
  const source = bytesSource(media);
  await media.put("a.txt", "a");
  await media.put("b.txt", "b");
  await backupFiles(source, backup, { name: "media", now: day(0) });
  await media.delete("a.txt");
  for (const keepDeletedDays of [Number.NaN, -1, "30" as unknown as number])
    await expect(
      backupFiles(source, backup, { name: "media", now: day(1), keepDeletedDays }),
    ).rejects.toThrow(/keepDeletedDays is a number of days, 0 or more/);
  expect(await backup.get("files/media/a.txt")).not.toBeNull();
  // 0 is a figure: a gone copy is removed by the pass that sees it gone.
  const pass = await backupFiles(source, backup, {
    name: "media",
    now: day(1),
    keepDeletedDays: 0,
  });
  expect(pass.counts.removed).toBe(1);
});

test("a source that lists nothing while the backup holds copies starts no delete clock and marks no pass complete", async () => {
  const backup = bucket as unknown as R2FilesLike;
  const source = bytesSource(media);
  await media.put("a.txt", "a");
  await backupFiles(source, backup, { name: "media", now: day(0) });
  await media.delete("a.txt");
  const progress = async () => (await backup.get("files/media/_progress.json"))?.text();
  const before = await progress();
  await expect(backupFiles(source, backup, { name: "media", now: day(1) })).rejects.toThrow(
    /the source of media lists no objects, but the backup holds copies/,
  );
  expect(await progress()).toBe(before);
  expect((await filesHealth(backup, { name: "media", now: day(1) })).last_ok).toBe(
    day(0).toISOString(),
  );
  // Told the source really is empty, the pass runs and the copy's window starts.
  const pass = await backupFiles(source, backup, {
    name: "media",
    now: day(1),
    allowEmptySource: true,
  });
  expect([pass.complete, pass.counts.kept_deleted]).toEqual([true, 1]);
  // A source and a backup that are both empty are an ordinary first pass.
  expect((await backupFiles(source, backup, { name: "other", now: day(1) })).complete).toBe(true);
});

// Miniflare's proxy drops a stream's length, which put needs, so a get here hands over the bytes.
function bytesOut(r2: R2FilesLike): R2FilesLike {
  return {
    list: (o) => r2.list(o),
    put: (k, v, o) => r2.put(k, v, o),
    delete: (k) => r2.delete(k),
    get: async (k) => {
      const o = await r2.get(k);
      if (!o) return null;
      const bytes = await new Response(o.body as ReadableStream).arrayBuffer();
      return {
        key: o.key,
        etag: o.etag,
        size: o.size,
        httpMetadata: o.httpMetadata,
        customMetadata: o.customMetadata,
        body: bytes,
        text: async () => "",
      };
    },
  };
}

test("a prefix backs up only the keys under it and leaves other copies alone, though each R2 call fails once with an internal error", async () => {
  const backup = bucket as unknown as R2FilesLike;
  await media.put("journal/2026/11/a.jpg", "picture");
  await media.put("reader/book/ch1.xhtml", "derived");
  await backup.put("files/part/reader/old.xhtml", "an earlier copy");

  const [read, written] = [new Set<string>(), new Set<string>()];
  const from = faultsOnce(bytesOut(media as unknown as R2FilesLike), read);
  const run = await backupFiles(from, faultsOnce(backup, written), {
    name: "part",
    prefix: "journal/",
    now: NOW,
  });
  expect([[...read].sort(), [...written].sort()]).toEqual([
    ["get", "list"],
    ["get", "list", "put"],
  ]);
  expect([run.complete, run.counts.objects, run.counts.copied, run.counts.kept_deleted]).toEqual([
    true,
    1,
    1,
    0,
  ]);
  expect(await (await backup.get("files/part/journal/2026/11/a.jpg"))?.text()).toBe("picture");
  expect(await backup.get("files/part/reader/book/ch1.xhtml")).toBeNull();
  expect(await (await backup.get("files/part/reader/old.xhtml"))?.text()).toBe("an earlier copy");
});

test("restoreFiles is a dry run by default, puts back what is missing, and overwrites a changed file only when asked", async () => {
  const backup = bytesOut(bucket as unknown as R2FilesLike);
  await media.put("a.txt", "first", {
    httpMetadata: { contentType: "text/plain" },
    customMetadata: { alt: "a note" },
  });
  await media.put("img/b.txt", "kept");
  await media.put("img/c.txt", "original");
  await backupFiles(bytesOut(media), backup, { name: "media", now: NOW });
  await media.delete("a.txt");
  await media.put("img/c.txt", "edited since");

  const dry = await restoreFiles(backup, media, { name: "media" });
  expect([dry.applied, dry.complete, dry.counts, dry.restore, dry.differ]).toEqual([
    false,
    true,
    { objects: 3, missing: 1, same: 1, differs: 1, written: 0 },
    ["a.txt"],
    ["img/c.txt"],
  ]);
  expect(await media.get("a.txt")).toBeNull();

  expect((await restoreFiles(backup, media, { name: "media", apply: true })).counts.written).toBe(
    1,
  );
  const back = await media.get("a.txt");
  expect([await back?.text(), back?.httpMetadata?.contentType, back?.customMetadata]).toEqual([
    "first",
    "text/plain",
    { alt: "a note" },
  ]);
  expect(await (await media.get("img/c.txt"))?.text()).toBe("edited since");

  const only = await restoreFiles(backup, media, {
    name: "media",
    prefix: "img/",
    apply: true,
    overwrite: true,
  });
  expect(only.counts).toEqual({ objects: 2, missing: 0, same: 1, differs: 1, written: 1 });
  expect(await (await media.get("img/c.txt"))?.text()).toBe("original");
});

test("restoreFiles stopped by its write budget goes on from `after` and restores every file once", async () => {
  const backup = bytesOut(bucket as unknown as R2FilesLike);
  for (const key of ["a.txt", "b.txt", "img/c.txt", "img/d.txt"])
    await media.put(key, `body ${key}`);
  await backupFiles(bytesOut(media), backup, { name: "media", now: NOW });
  for (const key of ["a.txt", "b.txt", "img/c.txt", "img/d.txt"]) await media.delete(key);

  let after: string | undefined;
  let written = 0;
  let runs = 0;
  for (;;) {
    const run = await restoreFiles(backup, media, {
      name: "media",
      apply: true,
      maxObjects: 1,
      after,
    });
    runs++;
    written += run.counts.written;
    if (run.complete) break;
    expect(run.after).not.toBeNull();
    after = run.after ?? undefined;
    expect(runs).toBeLessThan(10);
  }
  expect(written).toBe(4);
  for (const key of ["a.txt", "b.txt", "img/c.txt", "img/d.txt"])
    expect(await (await media.get(key))?.text()).toBe(`body ${key}`);
});

test("the credential pattern names passphrase, one-time code and key columns, not footprint", () => {
  for (const name of [
    "passphrase",
    "otp_hash",
    "otp",
    "access_key",
    "encryptionKey",
    "recovery_code",
  ])
    expect(CREDENTIAL_COLUMN.test(name), name).toBe(true);
  for (const name of ["footprint", "session_id"])
    expect(CREDENTIAL_COLUMN.test(name), name).toBe(false);
});

test("columnNames reads a CREATE the way SQLite does: comments, strings and quoted names split nothing", () => {
  // A comma in a comment used to end a column early and turn the next word into a "constraint", hiding `token`.
  expect(columnNames("CREATE TABLE t (\n id INTEGER, -- the id, unique\n token TEXT\n)")).toEqual([
    "id",
    "token",
  ]);
  expect(columnNames("CREATE TABLE t (id INTEGER, /* a, primary */ token TEXT)")).toEqual([
    "id",
    "token",
  ]);
  // A parenthesis or comma inside a default string.
  expect(columnNames("CREATE TABLE t (id INTEGER, note TEXT DEFAULT '(', token TEXT)")).toEqual([
    "id",
    "note",
    "token",
  ]);
  expect(columnNames("CREATE TABLE t (note TEXT DEFAULT 'a, b', token TEXT)")).toEqual([
    "note",
    "token",
  ]);
  // A string where the name belongs is the column's name; D1 creates the column.
  expect(
    columnNames("CREATE TABLE t ('password' TEXT, note TEXT DEFAULT 'token', 'api_key')"),
  ).toEqual(["password", "note", "api_key"]);
  // Quoted names, with a comma inside one.
  expect(columnNames('CREATE TABLE "a,b" ("x,y" TEXT, `q` TEXT, [s t] TEXT)')).toEqual([
    "x,y",
    "q",
    "s t",
  ]);
  // Constraints and FTS5 options are not columns; a generated column is.
  expect(
    columnNames(
      "CREATE TABLE t (a INTEGER, b TEXT GENERATED ALWAYS AS (a * 2), PRIMARY KEY (a, b), CONSTRAINT u UNIQUE (b))",
    ),
  ).toEqual(["a", "b"]);
  expect(columnNames("CREATE VIRTUAL TABLE f USING fts5(title, body, tokenize='porter')")).toEqual([
    "title",
    "body",
  ]);
});

test("a run with a credential column is refused by default, and credentials: false turns the check off", async () => {
  await exec(src, [
    "CREATE TABLE codes (id INTEGER PRIMARY KEY, otp_hash TEXT)",
    "INSERT INTO codes (otp_hash) VALUES ('x')",
  ]);
  await expect(runCheckedBackup(src, bucket, { now: NOW })).rejects.toBeInstanceOf(
    BackupIncomplete,
  );
  expect((await bucket.list({ prefix: "backups/" })).objects).toEqual([]);
  const off = await runCheckedBackup(src, bucket, { now: NOW, credentials: false });
  expect(off.dump.complete).toBe(true);

  // A column named in single quotes is read as SQLite reads it.
  await exec(src, [
    "DROP TABLE codes",
    "CREATE TABLE logins (id INTEGER PRIMARY KEY, 'password' TEXT)",
  ]);
  const quoted = (await runCheckedBackup(src, bucket, { now: NOW }).catch(
    (e: unknown) => e,
  )) as BackupIncomplete;
  expect(quoted.problems).toEqual([
    expect.stringMatching(/^logins has credential-looking column\(s\) password/),
  ]);
});

test("excludeIfPresent excludes a table only while it exists, and credentials refuses a credential column unless allowed", async () => {
  await exec(src, [
    "CREATE TABLE preview_links (id INTEGER PRIMARY KEY, token_hash TEXT)",
    "INSERT INTO preview_links (token_hash) VALUES ('sample')",
  ]);
  const kept = await runCheckedBackup(src, bucket, {
    now: NOW,
    excludeIfPresent: ["preview_links", "session"],
    credentials: true,
  });
  expect(kept.dump.excluded).toEqual(["preview_links"]);
  const err = (await runCheckedBackup(src, bucket, {
    now: new Date("2026-10-21T03:17:00.000Z"),
    credentials: true,
  }).catch((e: unknown) => e)) as BackupIncomplete;
  expect(err).toBeInstanceOf(BackupIncomplete);
  expect(err.problems).toEqual([
    expect.stringMatching(/^preview_links has credential-looking column\(s\) token_hash/),
  ]);
  // Refused before the write: the credential column never reached the bucket.
  expect(err.dump.keys).toEqual([]);
  expect(
    (
      await bucket.list({
        prefix: `backups/json/${runIdFor(new Date("2026-10-21T03:17:00.000Z"))}`,
      })
    ).objects,
  ).toEqual([]);
  const allowed = await runCheckedBackup(src, bucket, {
    now: new Date("2026-10-22T03:17:00.000Z"),
    credentials: { allow: { "preview_links.token_hash": "a sample reason" } },
  });
  expect(allowed.dump.complete).toBe(true);
});

test("createSiteBackup dumps, copies each bucket and reports one status", async () => {
  await media.put("a.txt", "hello");
  const source = bytesSource(media);
  const site = createSiteBackup<{ DB: D1Like; BACKUPS: R2Like & R2FilesLike; MEDIA: R2FilesLike }>({
    dump: { now: NOW, required: ["posts"] },
    files: [
      { name: "media", source: () => source },
      { name: "journal-revisions", source: (e) => e.BACKUPS, prefix: "journal/" },
    ],
  });
  const env = { DB: src, BACKUPS: bucket as R2Like & R2FilesLike, MEDIA: media };
  await site.runBackup(env);
  expect(await site.runFilesBackup(env, ["journal-revisions"], NOW)).toMatchObject({
    files: [{ name: "journal-revisions", complete: true }],
  });
  const before = await site.status(env, NOW);
  expect(before.files?.media?.warning).toContain("no complete files pass");
  expect(before.warning).toBe("media files: no complete files pass of media found");
  await site.runFilesBackup(env, undefined, NOW);
  const after = await site.status(env, NOW);
  expect(after.files).toMatchObject({
    media: { age_hours: expect.any(Number) },
    "journal-revisions": { age_hours: expect.any(Number) },
  });
  expect(after.warning).toBeUndefined();
  await expect(site.runFilesBackup(env, ["nope"])).rejects.toThrow("no files backup named nope");
});

test("restoreFiles throws, rather than report complete, when a listed copy cannot be read", async () => {
  const backup = bytesOut(bucket as unknown as R2FilesLike);
  await media.put("a.txt", "first");
  await media.put("b.txt", "second");
  await backupFiles(bytesOut(media), backup, { name: "media", now: NOW });
  await media.delete("a.txt");
  await media.delete("b.txt");
  const vanishing: R2FilesLike = {
    ...backup,
    get: async (key) => (key.endsWith("b.txt") ? null : backup.get(key)),
  };
  await expect(restoreFiles(vanishing, media, { name: "media", apply: true })).rejects.toThrow(
    /b\.txt was listed but could not be read; 1 written so far/,
  );
  expect(await (await media.get("a.txt"))?.text()).toBe("first");
});
