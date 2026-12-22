import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterEach, beforeEach } from "vitest";
import { checksumOf } from "../src/checksum.js";
import type { D1Like, DrillResult, R2FilesLike, R2Like, StatementStats } from "../src/index.js";

// Real D1 (SQLite with FTS5) and R2, in-process, as workerd runs them.
export async function sandbox(): Promise<{
  src: D1Like;
  dst: D1Like;
  bucket: R2Like;
  media: R2FilesLike;
  dispose: () => Promise<void>;
}> {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch() { return new Response('ok') } }",
      d1Databases: ["SRC", "DST"],
      r2Buckets: ["BUCKET", "MEDIA"],
    }),
  );
  const src = (await mf.getD1Database("SRC")) as unknown as D1Like;
  const dst = (await mf.getD1Database("DST")) as unknown as D1Like;
  const bucket = (await mf.getR2Bucket("BUCKET")) as unknown as R2Like;
  const media = (await mf.getR2Bucket("MEDIA")) as unknown as R2FilesLike;
  return { src, dst, bucket, media, dispose: () => mf.dispose() };
}

export const NOW = new Date("2026-09-27T09:00:00.000Z");
export const LATER = new Date("2026-09-27T10:00:00.000Z");

// A sandbox whose source database already holds the site's schema and rows.
export async function seededSandbox(): Promise<Awaited<ReturnType<typeof sandbox>>> {
  const box = await sandbox();
  await exec(box.src, [...SITE_SCHEMA, ...SITE_ROWS]);
  return box;
}

// A fresh seeded sandbox for each test, handed to `set` and disposed after it.
export function useSeededSandbox(set: (box: Awaited<ReturnType<typeof sandbox>>) => void): void {
  let dispose = async () => {};
  beforeEach(async () => {
    const box = await seededSandbox();
    dispose = box.dispose;
    set(box);
  });
  afterEach(() => dispose());
}

export async function exec(db: D1Like, statements: string[]): Promise<void> {
  for (const sql of statements) await db.prepare(sql).run();
}

export async function rows(db: D1Like, sql: string): Promise<Array<Record<string, unknown>>> {
  return (await db.prepare(sql).all()).results;
}

// A site-shaped schema: a parent and a child joined by a foreign key, an external-
// content FTS5 index kept in step by triggers, an internal-content FTS5 table, a
// contentless one, a WITHOUT ROWID table, a BLOB column, an index and a view.
export const SITE_SCHEMA = [
  "CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, body TEXT, cover BLOB, body_len INTEGER GENERATED ALWAYS AS (length(body)) VIRTUAL)",
  "CREATE TABLE comments (id INTEGER PRIMARY KEY, post_id INTEGER NOT NULL REFERENCES posts(id), text TEXT)",
  "CREATE VIRTUAL TABLE posts_fts USING fts5(body, content='posts', content_rowid='id')",
  "CREATE TRIGGER posts_ai AFTER INSERT ON posts BEGIN INSERT INTO posts_fts(rowid, body) VALUES (new.id, new.body); END",
  "CREATE VIRTUAL TABLE glossary USING fts5(term, meaning)",
  "CREATE VIRTUAL TABLE hits USING fts5(q, content='')",
  "CREATE TABLE settings (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID",
  "CREATE INDEX comments_post ON comments(post_id)",
  "CREATE VIEW post_counts AS SELECT post_id, COUNT(*) AS n FROM comments GROUP BY post_id",
];

export const SITE_ROWS = [
  "INSERT INTO posts (slug, body, cover) VALUES ('first', 'getting started guide', X'00FF10')",
  "INSERT INTO posts (slug, body, cover) VALUES ('second', 'spring update notes', NULL)",
  "INSERT INTO comments (id, post_id, text) VALUES (1, 1, 'nice'), (2, 1, 'agreed'), (3, 2, 'hm')",
  "INSERT INTO glossary (rowid, term, meaning) VALUES (7, 'draft', 'a post not yet published'), (9, 'slug', 'the name in a link')",
  "INSERT INTO hits (q) VALUES ('guide')",
  "INSERT INTO settings (k, v) VALUES ('theme', 'dark'), ('lang', 'en')",
];

/** The drill's check of that name, or a throw naming the checks that did run. */
export function checkOf(result: DrillResult, name: string) {
  const c = result.checks.find((x) => x.name === name);
  if (!c) throw new Error(`no ${name} check ran: ${result.checks.map((x) => x.name).join(", ")}`);
  return c;
}

/** The drill's statement stats, or a throw: a drill that ran its restore records them. */
export function statsOf(result: DrillResult): StatementStats {
  if (!result.stats) throw new Error("the drill recorded no statement stats");
  return result.stats;
}

/** The key of a dumped table's file, or a throw naming the tables that were dumped. */
export function tableKey(
  dumped: { tables: Array<{ name: string; key: string }> },
  name: string,
): string {
  const t = dumped.tables.find((x) => x.name === name);
  if (!t)
    throw new Error(`no ${name} table was dumped: ${dumped.tables.map((x) => x.name).join(", ")}`);
  return t.key;
}

/** An object's text, or a throw naming the key. */
export async function readText(bucket: R2Like, key: string): Promise<string> {
  const obj = await bucket.get(key);
  if (!obj) throw new Error(`no object at ${key}`);
  return obj.text();
}

/** An object's bytes, or a throw naming the key. */
export async function readBytes(bucket: R2Like, key: string): Promise<ArrayBuffer> {
  const obj = await bucket.get(key);
  if (!obj?.arrayBuffer) throw new Error(`no object with bytes at ${key}`);
  return obj.arrayBuffer();
}

// Miniflare's proxy from Node back into workerd drops a stream's length, which a Worker's own R2
// body keeps and put requires, so a files backup is handed the bytes instead of the stream.
export function bytesSource(media: R2FilesLike): R2FilesLike {
  return {
    list: (o) => media.list(o),
    put: (k, v, o) => media.put(k, v, o),
    delete: (k) => media.delete(k),
    get: async (k) => {
      const o = await media.get(k);
      if (!o) return null;
      const body = await new Response(o.body as ReadableStream).arrayBuffer();
      return { ...o, body, text: async () => "" };
    },
  };
}

/**
 * Rewrites a dumped table file and re-seals the marker with the new bytes' checksum, as a writer who also
 * rewrote the marker would, so a test can reach the checks that run after the checksum one.
 */
export async function rewriteTable(
  bucket: R2Like,
  dumped: { prefix: string },
  key: string,
  change: (file: { rows: Array<Record<string, unknown>> }) => void,
): Promise<void> {
  const file = JSON.parse(await readText(bucket, key));
  change(file);
  const body = JSON.stringify(file);
  await bucket.put(key, body);
  const markerKey = `${dumped.prefix}_complete.json`;
  const marker = JSON.parse(await readText(bucket, markerKey));
  marker.checksums[key] = await checksumOf(new TextEncoder().encode(body));
  await bucket.put(markerKey, JSON.stringify(marker));
}

/** The bucket with the first call to each method, and to each method of an upload it opens, refused as R2 refuses on an internal error. `refused` collects their names. */
export function faultsOnce<B extends object>(bucket: B, refused: Set<string>): B {
  return new Proxy(bucket, {
    get(target, name) {
      const method: unknown = Reflect.get(target, name);
      if (typeof method !== "function" || name === "abort") return method;
      return async (...args: unknown[]) => {
        if (!refused.has(String(name))) {
          refused.add(String(name));
          throw new Error(
            `${String(name)}: We encountered an internal error. Please try again. (10001)`,
          );
        }
        const answer: unknown = await method.apply(target, args);
        return name === "createMultipartUpload" ? faultsOnce(answer as object, refused) : answer;
      };
    },
  });
}
