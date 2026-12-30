import { createHash, randomBytes } from "node:crypto";
import { CHUNK_BYTES, checksumOf } from "../src/checksum.js";
import { expect, test } from "vitest";
import {
  COMPLETE_MARKER,
  dumpDatabase,
  readPlan,
  restoreDump,
  writeCompleteMarker,
  type D1Like,
  type D1Statement,
  type R2Like,
} from "../src/index.js";
import { sqliteScratch } from "../src/node.js";
import {
  exec,
  NOW,
  readBytes,
  readText,
  rewriteTable,
  rows,
  sandbox,
  tableKey,
  faultsOnce,
  useSeededSandbox,
} from "./helpers.js";

/** The bucket with some methods replaced. */
function bucketWith(b: R2Like, over: Partial<R2Like>): R2Like {
  return {
    get: (k) => b.get(k),
    list: (o) => b.list(o),
    delete: (k) => b.delete(k),
    put: (k, v, o) => b.put(k, v, o),
    createMultipartUpload: (k, o) => b.createMultipartUpload(k, o),
    ...over,
  };
}

let src: D1Like;
let dst: D1Like;
let bucket: R2Like;

useSeededSandbox((box) => ({ src, dst, bucket } = box));

test("every table is dumped, FTS5 shadow tables are not, and each FTS5 table is classified", async () => {
  const result = await dumpDatabase(src, bucket, { now: NOW });
  expect(result.tables.map((t) => [t.name, t.rows]).sort()).toEqual(
    [
      ["comments", 3],
      ["glossary", 2],
      ["posts", 2],
      ["settings", 2],
    ].sort(),
  );
  expect(result.fts).toEqual([
    { name: "posts_fts", mode: "external", content: "posts" },
    { name: "glossary", mode: "internal" },
    { name: "hits", mode: "contentless" },
  ]);
  // The shadow tables exist in the source, and none of them was written.
  expect(result.shadow_skipped.length).toBeGreaterThanOrEqual(12);
  for (const shadow of result.shadow_skipped)
    expect(result.keys.some((k) => k.endsWith(`/${shadow}.json`))).toBe(false);
  expect(result.keys.at(-1)).toBe(`backups/json/2026-09-27T09-00-00-000Z/${COMPLETE_MARKER}`);
});

test("a dump restored into a scratch database matches the source, row for row", async () => {
  const dumped = await dumpDatabase(src, bucket, { now: NOW });
  const restored = await restoreDump(dst, bucket, dumped.prefix);
  expect(restored.rebuilt).toEqual(["posts_fts"]);
  expect(restored.empty).toEqual(["hits"]);
  for (const sql of [
    "SELECT id, slug, body, hex(cover) AS cover FROM posts ORDER BY id",
    "SELECT * FROM comments ORDER BY id",
    "SELECT rowid, term, meaning FROM glossary ORDER BY rowid",
    "SELECT * FROM settings ORDER BY k",
    "SELECT * FROM post_counts ORDER BY post_id",
  ]) {
    expect(await rows(dst, sql)).toEqual(await rows(src, sql));
  }
  // Search works on the copy: the external index rebuilt, the internal one restored.
  expect(await rows(dst, "SELECT rowid FROM posts_fts WHERE posts_fts MATCH 'guide'")).toEqual([
    { rowid: 1 },
  ]);
  expect(await rows(dst, "SELECT rowid FROM glossary WHERE glossary MATCH 'published'")).toEqual([
    { rowid: 7 },
  ]);
  // Triggers were created after the rows, and work on new ones.
  await exec(dst, ["INSERT INTO posts (slug, body) VALUES ('third', 'annual report')"]);
  expect(await rows(dst, "SELECT rowid FROM posts_fts WHERE posts_fts MATCH 'annual'")).toEqual([
    { rowid: 3 },
  ]);
  // AUTOINCREMENT carried on from the restored ids rather than restarting.
  expect(await rows(dst, "SELECT id FROM posts WHERE slug = 'third'")).toEqual([{ id: 3 }]);
});

// 9.6 MB in six rows, over one 8 MiB part. Few large rows rather than many small ones,
// because Miniflare on Windows writes many rows slowly (1200 rows took a minute).
test(
  "a large append-only table is paged and streamed as a multipart object, and restores whole, though each R2 call fails once with an internal error",
  { timeout: 180_000 },
  async () => {
    await exec(src, ["CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, detail TEXT)"]);
    const detail = "x".repeat(1_600_000);
    for (let i = 0; i < 6; i++)
      await src.prepare("INSERT INTO audit (detail) VALUES (?1)").bind(detail).run();
    const refused = new Set<string>();
    const dumped = await dumpDatabase(src, faultsOnce(bucket, refused), {
      now: NOW,
      paged: { audit: { idColumn: "id", pageRows: 2 } },
    });
    expect([...refused].sort()).toEqual([
      "complete",
      "createMultipartUpload",
      "get",
      "put",
      "uploadPart",
    ]);
    expect(dumped.tables.find((t) => t.name === "audit")?.rows).toBe(6);
    const restored = await restoreDump(dst, bucket, dumped.prefix, { batchRows: 1 });
    expect(restored.tables.find((t) => t.name === "audit")?.rows).toBe(6);
    expect(
      await rows(
        dst,
        "SELECT MIN(id) AS lo, MAX(id) AS hi, SUM(length(detail)) AS bytes FROM audit",
      ),
    ).toEqual([{ lo: 1, hi: 6, bytes: 9_600_000 }]);
  },
);

// compress writes each table as gzip under a .gz key, whole tables and streamed ones alike, and
// the same restore reads it. The rows are random digits so the archive is not trivially small.
test(
  "a compressed dump is smaller, restores row for row, and sits beside a plain run",
  { timeout: 180_000 },
  async () => {
    await exec(src, ["CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, detail TEXT)"]);
    for (let i = 0; i < 40; i++)
      await src
        .prepare("INSERT INTO audit (detail) VALUES (?1)")
        .bind(`row ${i} ` + "0123456789".repeat(2000))
        .run();
    const paged = { audit: { idColumn: "id", pageRows: 7 } };
    const plain = await dumpDatabase(src, bucket, { now: NOW, paged });
    const packed = await dumpDatabase(src, bucket, {
      now: new Date("2026-09-28T09:00:00.000Z"),
      paged,
      compress: true,
    });

    expect(packed.tables.every((t) => t.key.endsWith(`/${t.name}.json.gz`))).toBe(true);
    expect(plain.tables.every((t) => t.key.endsWith(`/${t.name}.json`))).toBe(true);
    const size = async (key: string) => (await readBytes(bucket, key)).byteLength;
    const auditKey = (r: typeof plain) => tableKey(r, "audit");
    expect(await size(auditKey(packed))).toBeLessThan((await size(auditKey(plain))) / 4);
    // Gzip bytes, not JSON text, are what the object holds.
    expect(new Uint8Array(await readBytes(bucket, auditKey(packed))).slice(0, 2)).toEqual(
      new Uint8Array([0x1f, 0x8b]),
    );

    const restored = await restoreDump(dst, bucket, packed.prefix);
    expect(restored.rebuilt).toEqual(["posts_fts"]);
    for (const sql of [
      "SELECT id, slug, body, hex(cover) AS cover FROM posts ORDER BY id",
      "SELECT * FROM comments ORDER BY id",
      "SELECT * FROM audit ORDER BY id",
    ]) {
      expect(await rows(dst, sql)).toEqual(await rows(src, sql));
    }
    // The plain run still restores with the same code.
    const dst2 = (await sandbox()).dst;
    expect(
      (await restoreDump(dst2, bucket, plain.prefix)).tables.find((t) => t.name === "audit")?.rows,
    ).toBe(40);
  },
);

test("a table that fits one part is written with one put, with the checksum a multipart upload would give", async () => {
  let multipart = 0;
  const counting = bucketWith(bucket, {
    createMultipartUpload: (k, o) => {
      multipart++;
      return bucket.createMultipartUpload(k, o);
    },
  });
  const dumped = await dumpDatabase(src, counting, { now: NOW });
  expect(multipart).toBe(0);
  const keys = Object.keys(dumped.checksums);
  expect(keys.length).toBeGreaterThan(0);
  for (const key of keys) {
    const bytes = new Uint8Array(await readBytes(bucket, key));
    expect(dumped.checksums[key]).toBe(await checksumOf(bytes));
  }
  await restoreDump(dst, bucket, dumped.prefix);
  for (const sql of [
    "SELECT id, slug, body, hex(cover) AS cover FROM posts ORDER BY id",
    "SELECT * FROM comments ORDER BY id",
  ]) {
    expect(await rows(dst, sql)).toEqual(await rows(src, sql));
  }
});

// A part the bucket refuses while the gzip stream still has bytes to write must fail the run, not leave the write waiting on a
// reader that has stopped. Random digits do not compress, so 14 MB of rows is over one 8 MiB part gzipped.
test(
  "a refused part of a compressed streamed table fails the run, and the upload is aborted",
  { timeout: 60_000 },
  async () => {
    await exec(src, ["CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, detail TEXT)"]);
    for (let i = 0; i < 7; i++)
      await src
        .prepare("INSERT INTO audit (detail) VALUES (?1)")
        .bind(randomBytes(1_500_000).toString("base64"))
        .run();
    let aborted = 0;
    const refusing = bucketWith(bucket, {
      createMultipartUpload: async (k, o) => {
        const upload = await bucket.createMultipartUpload(k, o);
        return {
          ...upload,
          uploadPart: async () => {
            throw new Error("part refused");
          },
          abort: async () => {
            aborted++;
            await upload.abort();
          },
        };
      },
    });
    await expect(
      dumpDatabase(src, refusing, {
        now: NOW,
        compress: true,
        paged: { audit: { idColumn: "id", pageRows: 2 } },
      }),
    ).rejects.toThrow("part refused");
    expect(aborted).toBe(1);
  },
);

test("a failed write leaves no marker, so the run is not a complete dump", async () => {
  let puts = 0;
  const failing: R2Like = {
    ...bucket,
    get: (k) => bucket.get(k),
    list: (o) => bucket.list(o),
    delete: (k) => bucket.delete(k),
    createMultipartUpload: (k, o) => bucket.createMultipartUpload(k, o),
    put: async (key, value, opts) => {
      if (++puts === 2) throw new Error("planted R2 failure");
      return bucket.put(key, value, opts);
    },
  };
  await expect(dumpDatabase(src, failing, { now: NOW })).rejects.toThrow("planted R2 failure");
  const listed = (await bucket.list({ prefix: "backups/json/" })).objects.map((o) => o.key);
  expect(listed.length).toBeGreaterThan(0);
  expect(listed.some((k) => k.endsWith(COMPLETE_MARKER))).toBe(false);
  await expect(restoreDump(dst, bucket, "backups/json/2026-09-27T09-00-00-000Z/")).rejects.toThrow(
    /not a complete dump/,
  );
});

test("a restore whose table file lost rows is refused", async () => {
  const dumped = await dumpDatabase(src, bucket, { now: NOW });
  const key = tableKey(dumped, "comments");
  await rewriteTable(bucket, dumped, key, (file) => void file.rows.pop());
  await expect(restoreDump(dst, bucket, dumped.prefix)).rejects.toThrow(
    /comments\.json holds 2 rows, the marker says 3/,
  );
});

test("options that name no table are refused, so an exclude list cannot rot", async () => {
  await expect(dumpDatabase(src, bucket, { exclude: ["no_such_table"] })).rejects.toThrow(
    /no_such_table is named in the options/,
  );
  await expect(
    dumpDatabase(src, bucket, { paged: { gone: { idColumn: "id", pageRows: 10 } } }),
  ).rejects.toThrow(/gone is named/);
  const dumped = await dumpDatabase(src, bucket, { now: NOW, exclude: ["settings"] });
  expect(dumped.tables.map((t) => t.name)).not.toContain("settings");
});

test("a paged table must stream every row the snapshot held, and a page size must be at least 1", async () => {
  await exec(src, [
    "CREATE TABLE events (id INTEGER, body TEXT)",
    "INSERT INTO events VALUES (1, 'a'), (2, 'b'), (2, 'c'), (3, 'd')",
  ]);
  // id 2 repeats, so the page after (2, 'b') starts past it and (2, 'c') is never read.
  await expect(
    dumpDatabase(src, bucket, { now: NOW, paged: { events: { idColumn: "id", pageRows: 2 } } }),
  ).rejects.toThrow(/events paged 3 rows but held 4/);
  await expect(
    dumpDatabase(src, bucket, { now: NOW, paged: { events: { idColumn: "id", pageRows: 0 } } }),
  ).rejects.toThrow(/pageRows must be a whole number/);
  expect(
    await bucket
      .list({ prefix: "" })
      .then((l) => l.objects.filter((o) => o.key.endsWith(COMPLETE_MARKER))),
  ).toEqual([]);
});

test("sidecars are written before the marker and listed in it", async () => {
  const dumped = await dumpDatabase(src, bucket, {
    now: NOW,
    sidecars: { kv: { keys: { mode: "off" } } },
  });
  const marker = JSON.parse(await readText(bucket, `${dumped.prefix}${COMPLETE_MARKER}`));
  expect(marker.keys).toContain(`${dumped.prefix}_kv.json`);
  expect(JSON.parse(await readText(bucket, `${dumped.prefix}_kv.json`))).toEqual({
    exported_at: NOW.toISOString(),
    keys: { mode: "off" },
  });
  await expect(dumpDatabase(src, bucket, { sidecars: { complete: {} } })).rejects.toThrow(
    /reserved/,
  );
});

test("markComplete: false writes every object but the marker, and writeCompleteMarker completes the run once", async () => {
  const dumped = await dumpDatabase(src, bucket, { now: NOW, markComplete: false });
  expect(dumped.complete).toBe(false);
  expect(dumped.keys.some((k) => k.endsWith(COMPLETE_MARKER))).toBe(false);
  expect(await bucket.get(`${dumped.prefix}${COMPLETE_MARKER}`)).toBeNull();
  await expect(restoreDump(dst, bucket, dumped.prefix)).rejects.toThrow(/not a complete dump/);

  const key = await writeCompleteMarker(bucket, dumped);
  expect(key).toBe(`${dumped.prefix}${COMPLETE_MARKER}`);
  expect(dumped.complete).toBe(true);
  expect(dumped.keys.at(-1)).toBe(key);
  const marker = JSON.parse(await readText(bucket, key));
  expect(marker.keys).toEqual(dumped.keys.slice(0, -1));
  expect((await restoreDump(dst, bucket, dumped.prefix)).tables.length).toBe(dumped.tables.length);
  await expect(writeCompleteMarker(bucket, dumped)).rejects.toThrow(/already marked complete/);
});

test("the plan puts a parent table before the tables that reference it", async () => {
  await exec(src, [
    "CREATE TABLE a_child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES z_parent(id))",
    "CREATE TABLE z_parent (id INTEGER PRIMARY KEY)",
  ]);
  const { tables } = await readPlan(src);
  expect(tables.indexOf("z_parent")).toBeLessThan(tables.indexOf("a_child"));
});

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();

test("one chunk is plain SHA-256, more are S3's composite of the chunks' digests", async () => {
  const small = new TextEncoder().encode("rows");
  expect(await checksumOf(small)).toBe(`sha256:${sha(small).toString("hex")}`);
  expect(await checksumOf(new Uint8Array(0))).toBe(
    `sha256:${sha(new Uint8Array(0)).toString("hex")}`,
  );

  const big = new Uint8Array(CHUNK_BYTES + 5).fill(7);
  const joined = Buffer.concat([sha(big.subarray(0, CHUNK_BYTES)), sha(big.subarray(CHUNK_BYTES))]);
  expect(await checksumOf(big)).toBe(`sha256-2:${sha(joined).toString("hex")}`);
});

// Every table is paged by default, whatever its key, and the dump restores row for row.
test(
  "every table is paged by default on its own key, in several pages, and restores row for row",
  { timeout: 180_000 },
  async () => {
    await exec(src, [
      "CREATE TABLE notes (slug TEXT PRIMARY KEY, body TEXT)",
      "CREATE TABLE tags (post TEXT NOT NULL, tag TEXT NOT NULL, n INTEGER, PRIMARY KEY (post, tag)) WITHOUT ROWID",
      "CREATE TABLE big (id INTEGER PRIMARY KEY, detail TEXT)",
    ]);
    const detail = "y".repeat(50_000);
    for (let i = 1; i <= 120; i++) {
      await src
        .prepare("INSERT INTO big (id, detail) VALUES (?1, ?2)")
        .bind(i * 3, detail)
        .run();
    }
    const stmts: string[] = [];
    for (let i = 0; i < 60; i++) {
      stmts.push(`INSERT INTO notes VALUES ('s${59 - i}', 'body ${i}')`);
      stmts.push(`INSERT INTO tags VALUES ('p${i % 7}', 't${i}', ${i})`);
      stmts.push(
        `INSERT INTO glossary (rowid, term, meaning) VALUES (${100 + i * 2}, 'w${i}', 'm${i}')`,
      );
    }
    await exec(src, stmts);

    const limits: Array<[string, number]> = [];
    const spy: D1Like = {
      prepare(sql) {
        const m = /FROM "(\w+)" WHERE .* LIMIT (\d+)$/.exec(sql);
        if (m) limits.push([m[1], Number(m[2])]);
        return src.prepare(sql);
      },
      batch: (s) => src.batch(s),
    };
    const dumped = await dumpDatabase(spy, bucket, { now: NOW });
    const count = (t: string) => limits.filter(([name]) => name === t);
    // 20 rows first, then as many as 4 MiB holds at the rows' size, never the whole table at once.
    expect(count("big").length).toBeGreaterThan(2);
    expect(count("big")[0][1]).toBe(20);
    expect(Math.max(...count("big").map(([, n]) => n))).toBeLessThan(120);
    expect(count("notes").length).toBeGreaterThan(0);

    const restored = await restoreDump(dst, bucket, dumped.prefix);
    for (const t of dumped.tables)
      expect(restored.tables.find((r) => r.name === t.name)?.rows).toBe(t.rows);
    for (const sql of [
      "SELECT id, detail FROM big ORDER BY id",
      "SELECT * FROM notes ORDER BY slug",
      "SELECT * FROM tags ORDER BY post, tag",
      "SELECT rowid, term, meaning FROM glossary ORDER BY rowid",
      "SELECT id, slug, body FROM posts ORDER BY id",
    ])
      expect(await rows(dst, sql)).toEqual(await rows(src, sql));
  },
);

test("pageRows fixes the page size, and a table named false is read whole in the snapshot", async () => {
  await exec(src, ["CREATE TABLE seq (id INTEGER PRIMARY KEY, v TEXT)"]);
  for (let i = 1; i <= 11; i++) await src.prepare("INSERT INTO seq VALUES (?1, 'v')").bind(i).run();
  const limits: number[] = [];
  const spy: D1Like = {
    prepare(sql) {
      const m = /FROM "seq" WHERE .* LIMIT (\d+)$/.exec(sql);
      if (m) limits.push(Number(m[1]));
      return src.prepare(sql);
    },
    batch: (s) => src.batch(s),
  };
  const dumped = await dumpDatabase(spy, bucket, { now: NOW, paged: { seq: { pageRows: 4 } } });
  expect(limits).toEqual([4, 4, 4]);
  expect(dumped.tables.find((t) => t.name === "seq")?.rows).toBe(11);
  limits.length = 0;
  const whole = await dumpDatabase(spy, bucket, {
    now: new Date("2026-09-28T09:00:00.000Z"),
    paged: { seq: false, settings: false },
  });
  expect(limits).toEqual([]);
  expect(whole.tables.find((t) => t.name === "seq")?.rows).toBe(11);
  await expect(dumpDatabase(src, bucket, { paged: { seq: { idColumn: "nope" } } })).rejects.toThrow(
    /no column nope/,
  );
});

test("a table edited and pruned while it is dumped still dumps and restores", async () => {
  await exec(src, ["CREATE TABLE docs (id INTEGER PRIMARY KEY, v TEXT)"]);
  for (let i = 1; i <= 12; i++)
    await src.prepare("INSERT INTO docs VALUES (?1, 'old')").bind(i).run();
  let mutated = false;
  const spy: D1Like = {
    prepare(sql) {
      const stmt = src.prepare(sql);
      if (!/FROM "docs" WHERE/.test(sql)) return stmt;
      let bound = stmt;
      const hooked: D1Statement = {
        bind: (...v: unknown[]) => {
          bound = stmt.bind(...v);
          return hooked;
        },
        run: () => bound.run(),
        all: async <T>() => {
          const out = await bound.all<T>();
          if (!mutated) {
            mutated = true;
            // After the first page: prune a row ahead and one behind, edit one ahead, add one past the end.
            await exec(src, [
              "DELETE FROM docs WHERE id IN (1, 5)",
              "UPDATE docs SET v = 'new' WHERE id = 9",
              "INSERT INTO docs VALUES (100, 'late')",
            ]);
          }
          return out;
        },
      };
      return hooked;
    },
    batch: (s) => src.batch(s),
  };
  const dumped = await dumpDatabase(spy, bucket, { now: NOW, paged: { docs: { pageRows: 3 } } });
  expect(mutated).toBe(true);
  await restoreDump(dst, bucket, dumped.prefix);
  const got = await rows(dst, "SELECT id, v FROM docs ORDER BY id");
  // 1 was read before it was pruned, 5 was pruned before its page, 9 was read after its edit, 100 is past the end.
  expect(got.map((r) => r.id)).toEqual([1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12]);
  expect(got.find((r) => r.id === 9)?.v).toBe("new");
});

// Each cycle spans more than one batch: Foxing's clubs and club_polls (nullable, added by ALTER TABLE), three tables whose
// links are NOT NULL and declared deferred, so no row can go in without its link, and a table that names its own later rows.
const CYCLES = [
  "CREATE TABLE clubs (id TEXT PRIMARY KEY, name TEXT)",
  "CREATE TABLE club_polls (id TEXT PRIMARY KEY, club_id TEXT NOT NULL REFERENCES clubs(id) ON DELETE CASCADE)",
  "ALTER TABLE clubs ADD from_poll_id TEXT REFERENCES club_polls(id) ON DELETE SET NULL",
  "CREATE TABLE club_notes (id INTEGER PRIMARY KEY, club_id TEXT NOT NULL REFERENCES clubs(id))",
  "CREATE TABLE ring_a (id INTEGER PRIMARY KEY, b INTEGER NOT NULL REFERENCES ring_b(id) DEFERRABLE INITIALLY DEFERRED)",
  "CREATE TABLE ring_b (id INTEGER PRIMARY KEY, c INTEGER NOT NULL REFERENCES ring_c(id) DEFERRABLE INITIALLY DEFERRED)",
  "CREATE TABLE ring_c (id INTEGER PRIMARY KEY, a INTEGER NOT NULL REFERENCES ring_a(id) DEFERRABLE INITIALLY DEFERRED)",
  "CREATE TABLE chain (id INTEGER PRIMARY KEY, next_id INTEGER REFERENCES chain(id))",
];
const CYCLE_TABLES = ["clubs", "club_polls", "club_notes", "ring_a", "ring_b", "ring_c", "chain"];

async function seedCycles(db: D1Like): Promise<void> {
  await exec(db, CYCLES);
  const ids = [1, 2, 3, 4, 5];
  await db.batch(
    [
      "PRAGMA defer_foreign_keys = ON",
      ...ids.flatMap((i) => [
        `INSERT INTO clubs VALUES ('c${i}', 'club ${i}', 'p${6 - i}')`,
        `INSERT INTO club_polls VALUES ('p${i}', 'c${i}')`,
        `INSERT INTO club_notes VALUES (${i}, 'c${i}')`,
        `INSERT INTO ring_a VALUES (${i}, ${6 - i})`,
        `INSERT INTO ring_b VALUES (${i}, ${i})`,
        `INSERT INTO ring_c VALUES (${i}, ${i})`,
        `INSERT INTO chain VALUES (${i}, ${i < 5 ? i + 1 : 1})`,
      ]),
    ].map((sql) => db.prepare(sql)),
  );
}

const TARGETS: Array<[string, () => Promise<{ db: D1Like; delete(): Promise<void> }>]> = [
  ["D1", async () => ({ db: dst, delete: async () => {} })],
  ["the drill's SQLite file", () => sqliteScratch()("restore-drill-cycles")],
];

test.each(TARGETS)(
  "tables that reference each other restore into %s, and links are enforced afterwards",
  async (_name, target) => {
    await seedCycles(src);
    const dumped = await dumpDatabase(src, bucket, { now: NOW });
    const scratch = await target();
    try {
      await restoreDump(scratch.db, bucket, dumped.prefix, { batchRows: 2 });
      for (const table of CYCLE_TABLES)
        expect(await rows(scratch.db, `SELECT * FROM ${table} ORDER BY id`)).toEqual(
          await rows(src, `SELECT * FROM ${table} ORDER BY id`),
        );
      await expect(
        exec(scratch.db, ["INSERT INTO club_notes VALUES (99, 'nobody')"]),
      ).rejects.toThrow(/FOREIGN KEY constraint failed/);
    } finally {
      await scratch.delete();
    }
  },
);

test.each(TARGETS)(
  "a dump whose row links to a missing one is refused by %s, naming the tables",
  async (_name, target) => {
    await seedCycles(src);
    const dumped = await dumpDatabase(src, bucket, { now: NOW });
    await rewriteTable(bucket, dumped, tableKey(dumped, "clubs"), (file) => {
      file.rows[0].from_poll_id = "gone";
      file.rows[1].from_poll_id = "gone too";
    });
    await rewriteTable(bucket, dumped, tableKey(dumped, "ring_c"), (file) => {
      file.rows[0].a = 77;
    });
    const scratch = await target();
    try {
      await expect(restoreDump(scratch.db, bucket, dumped.prefix)).rejects.toThrow(
        /3 rows link to a row the dump does not hold \((?=.*clubs to club_polls: 2)(?=.*ring_c to ring_a: 1)/,
      );
    } finally {
      await scratch.delete();
    }
  },
);

// posts is AUTOINCREMENT: its third id was given out and deleted, so the next id is 4 in the source.
async function useUpPostId(db: D1Like): Promise<void> {
  await exec(db, [
    "INSERT INTO posts (slug, body) VALUES ('gone', 'deleted before the dump')",
    "DELETE FROM posts WHERE slug = 'gone'",
    "CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, detail TEXT)",
    "INSERT INTO audit (detail) VALUES ('a'), ('b')",
    "DELETE FROM audit",
  ]);
}

const nextIds = async (db: D1Like) => {
  await exec(db, [
    "INSERT INTO posts (slug, body) VALUES ('after', 'written after the restore')",
    "INSERT INTO audit (detail) VALUES ('after')",
  ]);
  return rows(
    db,
    "SELECT (SELECT id FROM posts WHERE slug = 'after') AS post, (SELECT id FROM audit) AS audit",
  );
};

test.each(TARGETS)(
  "an AUTOINCREMENT counter is restored by %s, so a deleted id is not given out again",
  async (_name, target) => {
    await useUpPostId(src);
    const dumped = await dumpDatabase(src, bucket, { now: NOW });
    const scratch = await target();
    try {
      await restoreDump(scratch.db, bucket, dumped.prefix);
      // audit restored empty, and its counter is still past the two ids it gave out.
      expect(await nextIds(scratch.db)).toEqual([{ post: 4, audit: 3 }]);
    } finally {
      await scratch.delete();
    }
  },
);

test("a dump written before the counters were dumped still restores, with each counter at its largest id", async () => {
  await useUpPostId(src);
  const dumped = await dumpDatabase(src, bucket, { now: NOW });
  const schemaKey = `${dumped.prefix}_schema.json`;
  await rewriteTable(bucket, dumped, schemaKey, (file) => {
    delete (file as { sequences?: unknown }).sequences;
  });
  expect(Object.keys(JSON.parse(await readText(bucket, schemaKey)))).toEqual([
    "exported_at",
    "schema",
  ]);
  const restored = await restoreDump(dst, bucket, dumped.prefix);
  expect(restored.tables.find((t) => t.name === "posts")?.rows).toBe(2);
  expect(await rows(dst, "SELECT id, slug FROM posts ORDER BY id")).toEqual(
    await rows(src, "SELECT id, slug FROM posts ORDER BY id"),
  );
  expect(await nextIds(dst)).toEqual([{ post: 3, audit: 1 }]);
});

// 40 rows of 20,000 digits are about 800,000 bytes of JSON and a few thousand gzipped.
async function seedLargeTable(db: D1Like): Promise<void> {
  await exec(db, ["CREATE TABLE audit (id INTEGER PRIMARY KEY, detail TEXT)"]);
  for (let i = 0; i < 40; i++)
    await db
      .prepare("INSERT INTO audit (detail) VALUES (?1)")
      .bind("0123456789".repeat(2000))
      .run();
}

test.each([
  ["streamed", undefined],
  ["read whole", { audit: false as const }],
])(
  "a compressed dump refuses a %s table over what a restore reads, and writes no marker",
  { timeout: 60_000 },
  async (_how, paged) => {
    await seedLargeTable(src);
    const options = { now: NOW, compress: true, paged };
    await expect(dumpDatabase(src, bucket, { ...options, maxTableBytes: 500_000 })).rejects.toThrow(
      /audit\.json\.gz is over 500000 bytes of JSON, more than a restore reads/,
    );
    expect((await bucket.list({})).objects.map((o) => o.key)).not.toContainEqual(
      expect.stringMatching(/audit|_complete/),
    );
    // A plain run has no such cap: it is read without decompressing.
    const plain = await dumpDatabase(src, bucket, { now: NOW, paged, maxTableBytes: 500_000 });
    expect(plain.complete).toBe(true);
  },
);

test(
  "a restore stops at its cap on a compressed table, and a larger maxTableBytes reads it",
  { timeout: 60_000 },
  async () => {
    await seedLargeTable(src);
    const dumped = await dumpDatabase(src, bucket, { now: NOW, compress: true });
    const scratch = await sqliteScratch()("restore-drill-cap");
    try {
      await expect(
        restoreDump(scratch.db, bucket, dumped.prefix, { maxTableBytes: 500_000 }),
      ).rejects.toThrow(/audit\.json\.gz expands past 500000 bytes; .*maxTableBytes/);
    } finally {
      await scratch.delete();
    }
    const restored = await restoreDump(dst, bucket, dumped.prefix, { maxTableBytes: 900_000 });
    expect(restored.tables.find((t) => t.name === "audit")?.rows).toBe(40);
  },
);

test("a table the schema creates but the marker neither holds nor names as excluded is refused", async () => {
  const dumped = await dumpDatabase(src, bucket, { now: NOW, exclude: ["settings"] });
  const markerKey = `${dumped.prefix}${COMPLETE_MARKER}`;
  const marker = JSON.parse(await readText(bucket, markerKey));
  const without = {
    ...marker,
    tables: marker.tables.filter((t: { name: string }) => t.name !== "comments"),
  };
  await bucket.put(markerKey, JSON.stringify(without));
  const scratch = await sqliteScratch()("restore-drill-unheld");
  try {
    await expect(restoreDump(scratch.db, bucket, dumped.prefix)).rejects.toThrow(
      /holds no rows for comments and does not name it as excluded/,
    );
  } finally {
    await scratch.delete();
  }

  // The marker as written: settings is named as excluded, so it restores empty.
  await bucket.put(markerKey, JSON.stringify(marker));
  await restoreDump(dst, bucket, dumped.prefix);
  expect(await rows(dst, "SELECT COUNT(*) AS n FROM settings")).toEqual([{ n: 0 }]);
  expect(await rows(dst, "SELECT COUNT(*) AS n FROM comments")).toEqual([{ n: 3 }]);
});
