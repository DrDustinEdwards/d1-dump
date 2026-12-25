import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test, vi } from "vitest";
import { cloudflareScratch } from "../src/cloudflare.js";
import { directoryBucket, drillFilesFromBucket, drillFromBucket, pathInside } from "../src/node.js";
import {
  D1_MAX_STATEMENT_BYTES,
  dumpDatabase,
  guardStatements,
  rotatedDump,
  rotationIds,
  runRestoreDrill,
  scratchName,
  type D1Like,
  type R2FilesLike,
  type R2Like,
} from "../src/index.js";
import {
  checkOf,
  exec,
  LATER,
  NOW,
  readText,
  rows,
  sandbox,
  statsOf,
  useSeededSandbox,
} from "./helpers.js";

let src: D1Like;
let dst: D1Like;
let bucket: R2Like;

useSeededSandbox((box) => ({ src, dst, bucket } = box));

// A scratch database that records whether the drill deleted it.
function scratchOf(db: D1Like) {
  const state = { names: [] as string[], deleted: 0 };
  return {
    state,
    createScratch: async (name: string) => {
      state.names.push(name);
      return {
        db,
        delete: async () => {
          state.deleted++;
        },
      };
    },
  };
}

// Passes every statement on, except that `rewrite` may swap one for another.
function tamper(db: D1Like, rewrite: (sql: string) => string): D1Like {
  return {
    prepare: (sql) => db.prepare(rewrite(sql)),
    batch: (statements) => db.batch(statements),
  };
}

test("a good dump passes every check, and the scratch database is deleted", async () => {
  await dumpDatabase(src, bucket, { now: NOW });
  const scratch = scratchOf(dst);
  const result = await runRestoreDrill(bucket, { ...scratch, now: LATER, pid: 4242 });
  expect(result.checks.filter((c) => !c.ok)).toEqual([]);
  expect(result.ok).toBe(true);
  expect(result.scratch).toBe("restore-drill-2026-09-27-4242");
  expect(scratch.state).toEqual({ names: ["restore-drill-2026-09-27-4242"], deleted: 1 });
  expect(result.checks.map((c) => c.name)).toEqual([
    "dump",
    "restore",
    "checksums",
    "counts",
    "fts",
    "search",
    "statements",
    "scratch",
  ]);
  // Each check says what it read, so "ok" cannot mean "read nothing".
  expect(checkOf(result, "counts").detail).toMatch(/4 tables, 9 rows/);
  expect(checkOf(result, "fts").detail).toMatch(/3 FTS5 tables, 4 indexed documents/);
  expect(checkOf(result, "search").detail).toMatch(/found 1 document/);
  expect(scratchName(NOW, 7)).toBe("restore-drill-2026-09-27-7");
});

// The case that broke dustinedwards-info #347 (merge b692758f): wrangler's SQL export wrote
// a 141 KB paper as one literal INSERT, over D1's 100 KB statement cap. The JSON dump
// binds each value, so the same row goes in as a short statement.
test(
  "a 141 KB value with newlines and quotes restores byte for byte, and no statement sent is over the cap",
  { timeout: 120_000 },
  async () => {
    const paper = (
      "Release summary: it's 'quoted' \"twice\"\nline two\r\nline three\\n\n" + "update ".repeat(40)
    ).repeat(420);
    expect(new TextEncoder().encode(paper).length).toBeGreaterThan(141_000);
    const big = "field note\n".repeat(140_000);
    await exec(src, ["CREATE TABLE papers (id INTEGER PRIMARY KEY, body TEXT)"]);
    await src.prepare("INSERT INTO papers (body) VALUES (?1)").bind(paper).run();
    await src.prepare("INSERT INTO papers (body) VALUES (?1)").bind(big).run();
    await dumpDatabase(src, bucket, { now: NOW });

    // The cap is live in this environment: the same 141 KB value as a literal is refused.
    await expect(
      dst.prepare(`INSERT INTO settings (k, v) VALUES ('x', '${"y".repeat(141_000)}')`).run(),
    ).rejects.toThrow(/statement too long|SQLITE_TOOBIG/);

    const result = await runRestoreDrill(bucket, { ...scratchOf(dst), now: LATER, pid: 1 });
    expect(result.checks.filter((c) => !c.ok)).toEqual([]);
    expect(await rows(dst, "SELECT id, body FROM papers ORDER BY id")).toEqual([
      { id: 1, body: paper },
      { id: 2, body: big },
    ]);
    const stats = statsOf(result);
    expect(stats.maxStatementBytes).toBeLessThan(D1_MAX_STATEMENT_BYTES);
    expect(stats.maxBoundValue).toBe(big.length);
    expect(stats.maxBoundValue).toBeGreaterThan(1_000_000);
    // Rows of that size are sent a batch each, not a hundred to a request.
    expect(stats.maxBatchBound).toBeLessThan(2 * big.length);
  },
);

test("the guard throws on a statement over the cap before it reaches the database", async () => {
  const sent: string[] = [];
  const spy: D1Like = {
    prepare: (sql) => (sent.push(sql), dst.prepare(sql)),
    batch: (s) => dst.batch(s),
  };
  const { db, stats } = guardStatements(spy);
  db.prepare("SELECT 1");
  expect(() => db.prepare(`SELECT '${"y".repeat(D1_MAX_STATEMENT_BYTES)}'`)).toThrow(
    /over D1's 100000 byte cap and was not sent/,
  );
  // Multi-byte text counts in bytes: 34,000 of 3 bytes is 102,000.
  expect(() => db.prepare(`SELECT '${"€".repeat(34_000)}'`)).toThrow(/was not sent/);
  expect(sent).toEqual(["SELECT 1"]);
  expect(stats.maxStatementBytes).toBe("SELECT 1".length);
});

test("a restore that loses a row fails the drill, and the scratch database is still deleted", async () => {
  await dumpDatabase(src, bucket, { now: NOW });
  const scratch = scratchOf(
    tamper(dst, (sql) =>
      sql.startsWith('INSERT INTO "comments"')
        ? 'INSERT INTO "comments" ("id", "post_id", "text") SELECT ?1, ?2, ?3 WHERE ?1 < 3'
        : sql,
    ),
  );
  const result = await runRestoreDrill(bucket, { ...scratch, now: LATER });
  expect(result.ok).toBe(false);
  expect(checkOf(result, "restore").detail).toMatch(/comments restored 2 rows, the dump holds 3/);
  expect(result.checks.map((c) => c.name)).not.toContain("counts");
  expect(scratch.state.deleted).toBe(1);
});

test("a dropped FTS5 rebuild fails the fts and search checks, though every table restored", async () => {
  await dumpDatabase(src, bucket, { now: NOW });
  const scratch = scratchOf(
    tamper(dst, (sql) => (sql.includes("VALUES ('rebuild')") ? "SELECT 1" : sql)),
  );
  const result = await runRestoreDrill(bucket, { ...scratch, now: LATER });
  expect(checkOf(result, "restore").ok).toBe(true);
  expect(checkOf(result, "counts").ok).toBe(true);
  expect(checkOf(result, "fts")).toMatchObject({ ok: false });
  expect(checkOf(result, "fts").detail).toMatch(/posts_fts indexes 0 documents, posts holds 2/);
  expect(checkOf(result, "search")).toMatchObject({ ok: false });
  expect(result.ok).toBe(false);
});

// A database with no FTS5 table must not fail "search", or a backup that restores could never pass.
test("a database with no FTS5 table passes search and says why", async () => {
  const plain = await sandbox();
  try {
    await exec(plain.src, [
      "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)",
      "INSERT INTO notes (body) VALUES ('sample text')",
    ]);
    await dumpDatabase(plain.src, plain.bucket, { now: NOW });
    const result = await runRestoreDrill(plain.bucket, { ...scratchOf(plain.dst), now: LATER });
    expect(checkOf(result, "search")).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/no FTS5 tables/),
    });
    expect(result.ok).toBe(true);
  } finally {
    await plain.dispose();
  }
});

test("a stale dump fails the drill, and maxAgeHours: null turns the check off", async () => {
  await dumpDatabase(src, bucket, { now: NOW });
  const late = new Date("2026-09-29T09:00:00.000Z");
  const stale = await runRestoreDrill(bucket, { ...scratchOf(dst), now: late });
  expect(checkOf(stale, "dump")).toMatchObject({ ok: false });
  expect(checkOf(stale, "dump").detail).toMatch(/48\.0h before the drill, over 26h/);
  // The stale drill still restored into dst, so the second run needs an empty database.
  const fresh = await sandbox();
  try {
    const off = await runRestoreDrill(bucket, {
      ...scratchOf(fresh.dst),
      now: late,
      maxAgeHours: null,
    });
    expect(off.ok).toBe(true);
  } finally {
    await fresh.dispose();
  }
});

test("a dump stamped in the future fails the drill instead of passing as fresh", async () => {
  await dumpDatabase(src, bucket, { now: NOW });
  const early = new Date("2026-09-27T01:00:00.000Z");
  const result = await runRestoreDrill(bucket, { ...scratchOf(dst), now: early });
  expect(checkOf(result, "dump")).toMatchObject({ ok: false });
  expect(checkOf(result, "dump").detail).toMatch(/from the future is a clock error/);
});

test("an empty bucket fails the drill without creating a scratch database", async () => {
  const scratch = scratchOf(dst);
  const result = await runRestoreDrill(bucket, { ...scratch, now: LATER });
  expect(result.ok).toBe(false);
  expect(result.checks).toEqual([{ name: "dump", ok: false, detail: "no complete dump found" }]);
  expect(scratch.state.names).toEqual([]);
});

test("a scratch database that cannot be deleted is reported by name", async () => {
  await dumpDatabase(src, bucket, { now: NOW });
  const result = await runRestoreDrill(bucket, {
    createScratch: async () => ({
      db: dst,
      delete: async () => Promise.reject(new Error("API 500")),
    }),
    now: LATER,
    pid: 9,
  });
  expect(checkOf(result, "scratch")).toEqual({
    name: "scratch",
    ok: false,
    detail: "restore-drill-2026-09-27-9 was NOT deleted, delete it by hand: API 500",
  });
});

test("a row lost after the restore's own count check fails the drill's recount", async () => {
  await dumpDatabase(src, bucket, { now: NOW });
  // The rebuild runs after every table's count is checked, so a row it deletes is one only the drill's recount can see.
  const scratch = scratchOf(
    tamper(dst, (sql) =>
      sql.includes("VALUES ('rebuild')") ? 'DELETE FROM "comments" WHERE "id" = 3' : sql,
    ),
  );
  const result = await runRestoreDrill(bucket, { ...scratch, now: LATER });
  expect(checkOf(result, "restore").ok).toBe(true);
  expect(checkOf(result, "counts")).toMatchObject({
    ok: false,
    detail: "comments has 2, the marker says 3",
  });
  expect(result.ok).toBe(false);
});

test("an object changed after the dump, with its row count intact, fails the restore on its checksum", async () => {
  const dumped = await dumpDatabase(src, bucket, { now: NOW });
  const key = dumped.tables.find((t) => t.name === "comments")?.key ?? "";
  const body = await readText(bucket, key);
  await bucket.put(key, body.replace("agreed", "AGREED"));
  const result = await runRestoreDrill(bucket, { ...scratchOf(dst), now: LATER });
  expect(checkOf(result, "restore").ok).toBe(false);
  expect(checkOf(result, "restore").detail).toMatch(/comments\.json does not match its checksum/);
  expect(result.ok).toBe(false);
});

// Copies a dump out of the bucket into a directory, as `wrangler r2 object get` would.
async function download(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "d1-dump-drill-"));
  for (const obj of (await bucket.list({ prefix: "backups/" })).objects) {
    const file = join(root, ...obj.key.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, await readText(bucket, obj.key));
  }
  return root;
}

test("a downloaded directory is a read-only bucket the drill runs from", async () => {
  const dumped = await dumpDatabase(src, bucket, { now: NOW });
  const dir = directoryBucket(await download());
  expect((await dir.list({ prefix: "backups/json/" })).objects.map((o) => o.key).sort()).toEqual(
    [...dumped.keys].sort(),
  );
  expect(await dir.get("backups/json/none/_complete.json")).toBeNull();
  await expect(dir.get("../outside.json")).rejects.toThrow(/outside/);
  await expect(dir.put("k", "v")).rejects.toThrow(/read only/);
  const result = await runRestoreDrill(dir, { ...scratchOf(dst), now: LATER });
  expect(result.checks.filter((c) => !c.ok)).toEqual([]);
});

// Cloudflare's D1 REST API, answered by the Miniflare database, so the adapter's requests
// are read by something that runs them. It does not enforce the real API's limits.
function fakeCloudflare(
  target: D1Like,
  calls: Array<{ method: string; path: string; auth: string | null; body: unknown }>,
): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({
      method: init.method ?? "GET",
      path,
      auth: new Headers(init.headers).get("authorization"),
      body,
    });
    const reply = (result: unknown, success = true, status = 200) =>
      new Response(
        JSON.stringify({ success, result, errors: success ? [] : [{ message: "nope" }] }),
        { status },
      );
    if (init.method === "POST" && path.endsWith("/d1/database"))
      return reply({ uuid: "scratch-uuid" });
    if (init.method === "DELETE") return reply({});
    const run = async (q: { sql: string; params?: unknown[] }) => ({
      results: (
        await target
          .prepare(q.sql)
          .bind(...(q.params ?? []))
          .all()
      ).results,
    });
    if (body.batch) {
      const out = [];
      for (const q of body.batch) out.push(await run(q));
      return reply(out);
    }
    return reply([await run(body)]);
  }) as unknown as typeof fetch;
}

test("the REST scratch adapter creates, fills and deletes a database named restore-drill-*", async () => {
  await exec(src, ["UPDATE posts SET cover = NULL"]);
  await dumpDatabase(src, bucket, { now: NOW });
  const calls: Array<{ method: string; path: string; auth: string | null; body: unknown }> = [];
  const create = cloudflareScratch("acct", "tok", fakeCloudflare(dst, calls));
  const result = await runRestoreDrill(bucket, { createScratch: create, now: LATER, pid: 5 });
  expect(result.checks.filter((c) => !c.ok)).toEqual([]);
  expect(calls[0]).toMatchObject({
    method: "POST",
    path: "/client/v4/accounts/acct/d1/database",
    auth: "Bearer tok",
    body: { name: "restore-drill-2026-09-27-5" },
  });
  expect(calls.at(-1)).toMatchObject({
    method: "DELETE",
    path: "/client/v4/accounts/acct/d1/database/scratch-uuid",
  });
  expect(calls.some((c) => c.path.endsWith("/scratch-uuid/query"))).toBe(true);
  expect((await rows(dst, "SELECT COUNT(*) AS n FROM comments"))[0].n).toBe(3);
});

test("the REST adapter refuses a name that is not a scratch name, and never echoes the token", async () => {
  const calls: Array<{ method: string; path: string; auth: string | null; body: unknown }> = [];
  const create = cloudflareScratch("acct", "secret-token", fakeCloudflare(dst, calls));
  await expect(create("production-db")).rejects.toThrow(/refusing to create "production-db"/);
  expect(calls).toEqual([]);
  const failing = cloudflareScratch(
    "acct",
    "secret-token",
    (async () =>
      new Response(
        JSON.stringify({ success: false, result: null, errors: [{ message: "bad token" }] }),
        { status: 403 },
      )) as unknown as typeof fetch,
  );
  const err = await failing("restore-drill-x").catch((e: Error) => e);
  expect((err as Error).message).toBe("d1-dump: POST /d1/database failed (403): bad token");
  expect((err as Error).message).not.toContain("secret-token");
});

test("a table holding a BLOB cannot be bound over REST, and says so", async () => {
  await dumpDatabase(src, bucket, { now: NOW });
  const scratch = await cloudflareScratch(
    "acct",
    "tok",
    fakeCloudflare(dst, []),
  )("restore-drill-b");
  expect(() => scratch.db.prepare("INSERT INTO posts (cover) VALUES (?1)").bind([0, 255])).toThrow(
    /cannot bind a BLOB/,
  );
});

// Cloudflare's R2 REST API in front of the Miniflare bucket: List Objects answers in the API's
// envelope a page at a time, Get Object with the raw bytes.
function fakeR2(bucket: R2Like, urls: string[]): typeof fetch {
  const base = "https://api.cloudflare.com/client/v4/accounts/acct/r2/buckets/site-backups/objects";
  return (async (input: string, init?: RequestInit) => {
    urls.push(input);
    if (new Headers(init?.headers).get("authorization") !== "Bearer tok")
      return new Response("{}", { status: 403 });
    const url = new URL(input);
    if (input.startsWith(`${base}?`)) {
      const page = await bucket.list({
        prefix: url.searchParams.get("prefix") ?? "",
        cursor: url.searchParams.get("cursor") ?? undefined,
      });
      const result_info = { is_truncated: page.truncated, cursor: page.cursor, per_page: 1000 };
      return Response.json({
        success: true,
        errors: [],
        result: page.objects.map((o) => ({ key: o.key })),
        result_info,
      });
    }
    const obj = await bucket.get(decodeURIComponent(input.slice(base.length + 1)));
    return obj
      ? new Response(await obj.text())
      : Response.json(
          { success: false, errors: [{ code: 10007, message: "not found" }] },
          { status: 404 },
        );
  }) as unknown as typeof fetch;
}

test("--bucket downloads the newest complete run, and only it, then drills it", async () => {
  const older = await dumpDatabase(src, bucket, { now: new Date("2026-09-26T09:00:00.000Z") });
  const newer = await dumpDatabase(src, bucket, { now: NOW });
  const urls: string[] = [];
  const run = (accountId?: string) =>
    drillFromBucket({
      accountId,
      apiToken: "tok",
      bucket: "site-backups",
      maxAgeHours: null,
      newest: true,
      fetchImpl: fakeR2(bucket, urls),
    });

  const { code, lines } = await run("acct");
  expect(code).toBe(0);
  expect(lines[0]).toMatch(
    new RegExp(`^restore drill PASSED: ${newer.prefix} into restore-drill-\\S+ \\(sqlite\\)$`),
  );
  expect(lines[1]).toBe(
    `downloaded ${newer.keys.length} objects of ${newer.prefix} from site-backups`,
  );
  expect(urls.filter((u) => u.includes(older.run_id))).toEqual([]);
  expect(await run(undefined)).toEqual({
    code: 3,
    lines: [
      "restore drill could not run: --bucket needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the environment",
    ],
  });
  const denied = await drillFromBucket({
    accountId: "acct",
    apiToken: "wrong-token",
    bucket: "site-backups",
    fetchImpl: fakeR2(bucket, []),
  });
  expect(denied.code).toBe(3);
  expect(denied.lines.join("\n")).not.toContain("wrong-token");

  const days = ["2026-11-24", "2026-11-17", "2026-11-10", "2026-10-31", "2026-10-30", "2026-09-30"];
  const all = [older.run_id, newer.run_id];
  for (const d of [...days].reverse())
    all.push((await dumpDatabase(src, bucket, { now: new Date(`${d}T09:00:00.000Z`) })).run_id);
  const turns = rotationIds(all);
  expect(turns.map((id) => id.slice(0, 10))).toEqual([
    ...days.slice(0, 4),
    "2026-09-30",
    "2026-09-27",
  ]);
  const week = 7 * 86_400_000;
  const drill = (at: Date, maxAgeHours: number | null) =>
    drillFromBucket({
      accountId: "acct",
      apiToken: "tok",
      bucket: "site-backups",
      now: at,
      maxAgeHours,
      fetchImpl: fakeR2(bucket, []),
    });
  // Every week drills the newest run and one older turn, and a run added each week does not hold the turn in place.
  const first = new Date("2026-11-25T12:00:00.000Z");
  let last = "";
  vi.useFakeTimers({ toFake: ["Date"] });
  for (let w = 0; w < 4; w++) {
    const at = new Date(first.getTime() + w * week);
    vi.setSystemTime(at);
    const added = await dumpDatabase(src, bucket, { now: new Date(at.getTime() - 3_600_000) });
    const { code, lines } = await drill(at, 48);
    expect(code).toBe(0);
    expect(lines[0]).toContain(added.prefix);
    const older = lines.filter((line) => line.endsWith("[rotation]"));
    expect(older).toHaveLength(1);
    expect(older[0]).not.toContain(added.prefix);
    expect(older[0]).not.toBe(last);
    last = older[0];
  }
  vi.useRealTimers();
  // With the runs as they stand, the weeks walk every older turn once before any comes round again.
  const olderTurns = rotationIds(
    (await bucket.list({ prefix: "backups/json/", delimiter: "/" })).delimitedPrefixes!.map(
      (p) => p.split("/")[2],
    ),
  ).slice(1);
  const walked = new Set<string>();
  for (let w = 0; w < olderTurns.length; w++) {
    const run = await rotatedDump(bucket, { now: new Date(first.getTime() + (10 + w) * week) });
    walked.add(run!.run_id);
  }
  expect([...walked].sort()).toEqual([...olderTurns].sort());
  const stale = await drill(new Date(first.getTime() + 10 * week), 48);
  expect(stale.code).toBe(1);
  expect(stale.lines[0]).toMatch(/^restore drill FAILED/);
  expect(stale.lines.join("\n")).toMatch(/FAIL dump: exported .* over 48h/);
});

test("only the node*.ts files import node:, so the package entry bundles into a Worker", () => {
  const dir = join(import.meta.dirname, "..", "src");
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
  expect(files.length).toBeGreaterThanOrEqual(11);
  const withNode = files.filter((f) => /from "node:/.test(readFileSync(join(dir, f), "utf8")));
  expect(withNode.sort()).toEqual(["node-bucket.ts", "node-sqlite.ts", "node.ts"]);
  expect(readFileSync(join(dir, "index.ts"), "utf8")).not.toMatch(
    /\.\/(cli|node(-bucket|-sqlite)?)\.js/,
  );
});

test("drill-files restores a sample of each files backup into scratch and checks the bytes against the copy and its etag", async () => {
  // A files backup as backupFiles leaves it: the copies under files/media/ and its marker.
  for (let i = 0; i < 8; i++)
    await (bucket as unknown as R2FilesLike).put(
      `files/media/img/${i}.bin`,
      new Uint8Array(Array.from({ length: 300 + i }, (_, j) => (i * 31 + j) % 256)),
    );
  await bucket.put("files/media/_complete.json", "{}");
  const base = "https://api.cloudflare.com/client/v4/accounts/acct/r2/buckets/site-backups/objects";
  // The REST API's list envelope and Get Object with the object's bytes and etag; `lie` names a key whose etag is wrong.
  const rest = (lie?: string) =>
    (async (input: string) => {
      if (input.startsWith(`${base}?`)) {
        const page = await bucket.list({ prefix: new URL(input).searchParams.get("prefix") ?? "" });
        return Response.json({
          success: true,
          errors: [],
          result: page.objects.map((o) => ({ key: o.key })),
          result_info: { is_truncated: false },
        });
      }
      const key = decodeURIComponent(input.slice(base.length + 1));
      const obj = (await (bucket as unknown as R2FilesLike).get(key)) as unknown as {
        etag: string;
        arrayBuffer(): Promise<ArrayBuffer>;
      } | null;
      if (!obj)
        return Response.json(
          { success: false, errors: [{ message: "not found" }] },
          { status: 404 },
        );
      return new Response(await obj.arrayBuffer(), {
        headers: { etag: `"${key.endsWith(lie ?? "-") ? "0".repeat(32) : obj.etag}"` },
      });
    }) as unknown as typeof fetch;
  const passed = await drillFilesFromBucket({
    accountId: "acct",
    apiToken: "tok",
    bucket: "site-backups",
    sample: 3,
    fetchImpl: rest(),
  });
  expect(passed.lines.join("\n")).toMatch(/files drill PASSED: media/);
  expect(passed.code).toBe(0);
  expect(passed.lines.filter((l) => /bytes match and the etag/.test(l))).toHaveLength(3);
  // A source that held no files leaves only its markers: a complete pass of nothing passes, an unfinished one does not.
  await bucket.put("files/empty/_complete.json", JSON.stringify({ objects: 0, copied: 0 }));
  await bucket.put("files/unfinished/_progress.json", "{}");
  const empty = await drillFilesFromBucket({
    accountId: "acct",
    apiToken: "tok",
    bucket: "site-backups",
    names: ["empty"],
    fetchImpl: rest(),
  });
  expect(empty.code).toBe(0);
  expect(empty.lines.join("\n")).toMatch(/ok\s+empty: the last complete pass found no files/);
  const none = await drillFilesFromBucket({
    accountId: "acct",
    apiToken: "tok",
    bucket: "site-backups",
    names: ["unfinished"],
    fetchImpl: rest(),
  });
  expect(none.code).toBe(1);
  expect(none.lines.join("\n")).toMatch(/FAIL unfinished: no copies/);
  const lied = await drillFilesFromBucket({
    accountId: "acct",
    apiToken: "tok",
    bucket: "site-backups",
    sample: 8,
    fetchImpl: rest("img/3.bin"),
  });
  expect(lied.code).toBe(1);
  expect(lied.lines.join("\n")).toMatch(/FAIL img\/3\.bin: MD5 \S+ is not the etag 0{32}/);
});

test("a stored key never reaches a path outside the folder it is written under", () => {
  const root = join(tmpdir(), "scratch");
  expect(pathInside(root, "files/media/a.bin")).toBe(join(root, "files", "media", "a.bin"));
  for (const key of ["../a.bin", "files/../../a.bin", "..", "/etc/a.bin", ""])
    expect(() => pathInside(root, key)).toThrow(/is outside/);
  expect(() => pathInside(join(root, "media"), "../media-x/a.bin")).toThrow(/is outside/);
});
