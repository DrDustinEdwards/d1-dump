import { afterEach, beforeEach, expect, test } from "vitest";
import {
  COMPLETE_MARKER,
  backupHealth,
  latestDump,
  latestPointerKey,
  pruneDumps,
  runIdFor,
  selectStaleRuns,
  writeCompleteMarker,
  type R2Like,
} from "../src/index.js";
import { faultsOnce, sandbox } from "./helpers.js";

let bucket: R2Like;
let dispose: () => Promise<void>;
beforeEach(async () => ({ bucket, dispose } = await sandbox()));
afterEach(async () => dispose());

const P = "backups/json/";

// A run as the dump leaves it: one table file, and the marker when complete.
async function run(at: string, complete: boolean): Promise<string> {
  const id = runIdFor(new Date(at));
  await bucket.put(
    `${P}${id}/posts.json`,
    JSON.stringify({ exported_at: at, table: "posts", rows: [] }),
  );
  if (complete)
    await bucket.put(
      `${P}${id}/${COMPLETE_MARKER}`,
      JSON.stringify({ exported_at: at, keys: [], tables: [], fts: [], excluded: [] }),
    );
  return id;
}

// A complete marker for a run at `at`, which also points the pointer at it.
async function markRun(to: R2Like, at: string): Promise<void> {
  const run_id = runIdFor(new Date(at));
  await writeCompleteMarker(to, {
    run_id,
    prefix: `${P}${run_id}/`,
    exported_at: at,
    keys: [],
    tables: [],
    fts: [],
    excluded: [],
    checksums: {},
    shadow_skipped: [],
    complete: false,
  });
}

async function runIds(): Promise<string[]> {
  const keys = (await bucket.list({ prefix: P })).objects.map((o) => o.key);
  return [...new Set(keys.map((k) => k.slice(P.length).split("/")[0]))].sort();
}

test("backup health reports the newest complete dump in Capsid's /health shape, skips an incomplete newer run, and reads the pointer a marker write leaves", async () => {
  await run("2026-09-26T09:00:00.000Z", true);
  await run("2026-09-27T09:00:00.000Z", false);
  const now = new Date("2026-09-27T12:00:00.000Z");
  expect(await backupHealth(bucket, { now })).toEqual({
    last_ok: "2026-09-26T09:00:00.000Z",
    age_hours: 27,
    warning: "last complete dump was 27h ago, over the 26h threshold",
  });
  expect(await backupHealth(bucket, { now: new Date("2026-09-26T21:30:00.000Z") })).toEqual({
    last_ok: "2026-09-26T09:00:00.000Z",
    age_hours: 12.5,
  });
  expect((await latestDump(bucket))?.run_id).toBe("2026-09-26T09-00-00-000Z");
  // However many files each run holds, the runs are named by one list call.
  for (let i = 0; i < 5; i++) await bucket.put(`${P}2026-09-26T09-00-00-000Z/t${i}.json`, "{}");
  let lists = 0;
  // A bucket lock rule on the prefix, as every site's backups bucket has (backups-json-13d): R2
  // refuses to overwrite an object it holds, error 10069. The pointer lived under the prefix
  // until 0.13.2, so every run after the first failed writing it.
  const counted: R2Like = {
    ...bucket,
    list: (o) => (lists++, bucket.list(o)),
    get: (k) => bucket.get(k),
    put: async (k, v, o) => {
      if (k.startsWith(P) && (await bucket.get(k)))
        throw new Error("put: The object is locked by the bucket policy. (10069)");
      return bucket.put(k, v, o);
    },
  };
  expect((await latestDump(counted))?.run_id).toBe("2026-09-26T09-00-00-000Z");
  expect(lists).toBe(1);
  // Each marker write points the pointer beside the prefix at its run, and then the newest dump is found with no list.
  const marked = async (at: string) => {
    await markRun(counted, at);
    return runIdFor(new Date(at));
  };
  lists = 0;
  const newer = await marked("2026-09-28T09:00:00.000Z");
  // A run that finishes after a newer one leaves the pointer on the newer.
  await marked("2026-09-25T09:00:00.000Z");
  expect(await backupHealth(counted, { now: new Date("2026-09-28T12:00:00.000Z") })).toEqual({
    last_ok: "2026-09-28T09:00:00.000Z",
    age_hours: 3,
  });
  expect(lists).toBe(0);
  // A pointer whose run lost its marker is not trusted: the listing finds the newest complete run.
  await bucket.delete(`${P}${newer}/${COMPLETE_MARKER}`);
  expect((await latestDump(counted))?.run_id).toBe("2026-09-26T09-00-00-000Z");
  expect(lists).toBe(1);
  expect(await bucket.get(latestPointerKey(P))).not.toBeNull();
  expect((await bucket.list({ prefix: P, delimiter: "/" })).objects).toEqual([]);
});

test("a pointer that is not JSON is repaired by the next marker write", async () => {
  await bucket.put(latestPointerKey(P), "{not json");
  const run_id = runIdFor(new Date("2026-09-28T09:00:00.000Z"));
  await writeCompleteMarker(bucket, {
    run_id,
    prefix: `${P}${run_id}/`,
    exported_at: "2026-09-28T09:00:00.000Z",
    keys: [],
    tables: [],
    fts: [],
    excluded: [],
    checksums: {},
    shadow_skipped: [],
    complete: false,
  });
  expect(JSON.parse(await (await bucket.get(latestPointerKey(P)))!.text()).run_id).toBe(run_id);
});

test("backup health with no complete dump is a warning, not a missing field", async () => {
  expect(await backupHealth(bucket)).toEqual({
    last_ok: null,
    age_hours: null,
    warning: "no complete dump found",
  });
  await run("2026-09-27T09:00:00.000Z", false);
  expect(await backupHealth(bucket)).toEqual({
    last_ok: null,
    age_hours: null,
    warning: "no complete dump found",
  });
});

test("backup health that cannot read the bucket says so rather than throwing", async () => {
  const unbound = async () => {
    throw new Error("bucket unbound");
  };
  const broken = { ...bucket, list: unbound, get: unbound } as unknown as R2Like;
  expect(await backupHealth(broken)).toEqual({
    last_ok: null,
    age_hours: null,
    warning: "backup freshness unreadable: bucket unbound",
  });
});

test("flat prune (retentionDays or minKept given) keeps by age with a floor of the newest complete runs, and an incomplete run holds no slot", async () => {
  // Twenty daily complete runs, the newest 2026-09-20, plus two old incomplete ones.
  for (let d = 1; d <= 20; d++)
    await run(`2026-06-${String(d).padStart(2, "0")}T09:00:00.000Z`, true);
  await run("2026-05-01T09:00:00.000Z", false);
  await run("2026-06-21T09:00:00.000Z", false);
  // 2026-09-27 less 90 days is 2026-06-29: every run is past retention, so only the
  // floor survives: the 14 newest complete runs, 06-07 to 06-20.
  const result = await pruneDumps(bucket, {
    now: new Date("2026-09-27T12:00:00.000Z"),
    retentionDays: 90,
    minKept: 14,
  });
  expect(result).toEqual({ kept: 14, pruned: 8, locked: 0 });
  const left = await runIds();
  expect(left[0]).toBe("2026-06-07T09-00-00-000Z");
  expect(left.at(-1)).toBe("2026-06-20T09-00-00-000Z");
});

test("flat prune keeps a run inside retention even past the floor", async () => {
  for (let d = 1; d <= 20; d++)
    await run(`2026-09-${String(d).padStart(2, "0")}T09:00:00.000Z`, true);
  expect(
    await pruneDumps(bucket, {
      now: new Date("2026-09-27T12:00:00.000Z"),
      retentionDays: 90,
      minKept: 14,
    }),
  ).toEqual({ kept: 20, pruned: 0, locked: 0 });
});

test("prune deletes nothing while no complete run exists, which is what a wrong bucket looks like", async () => {
  await run("2026-01-01T09:00:00.000Z", false);
  expect(await pruneDumps(bucket, { now: new Date("2026-09-27T12:00:00.000Z") })).toEqual({
    kept: 1,
    pruned: 0,
    locked: 0,
  });
  expect(await runIds()).toEqual(["2026-01-01T09-00-00-000Z"]);
});

// Graduated retention (the default): 14 daily, 8 weekly (ISO, Monday to Sunday), 6 monthly.

// One complete run at 09:00 UTC on every day from `from` to `to`, both inclusive, except
// the days named in `skip`.
async function daily(from: string, to: string, skip: string[] = []): Promise<void> {
  for (
    let ms = Date.parse(`${from}T00:00:00.000Z`);
    ms <= Date.parse(`${to}T00:00:00.000Z`);
    ms += 86_400_000
  ) {
    const day = new Date(ms).toISOString().slice(0, 10);
    if (!skip.includes(day)) await run(`${day}T09:00:00.000Z`, true);
  }
}
const days = (ids: string[]) => ids.map((id) => id.slice(0, 10));

test("graduated prune keeps exactly the expected set over a 200 day history with a missing day and a second run in one day", async () => {
  // 2026-03-11 to 2026-09-27 is 200 days. 2026-09-27 is a Sunday. 2026-08-31 is missing,
  // so August's monthly copy falls to 08-30. 09-20 has an earlier run that must go.
  await daily("2026-03-11", "2026-09-27", ["2026-08-31"]);
  await run("2026-09-20T02:00:00.000Z", true);
  await pruneDumps(bucket, { now: new Date("2026-09-27T12:00:00.000Z") });
  const left = days(await runIds());
  expect(left).toEqual([
    "2026-04-30", // monthly, April
    "2026-05-31", // monthly, May
    "2026-06-30", // monthly, June
    "2026-07-31", // monthly, July
    "2026-08-09", // weekly, Monday 08-03
    "2026-08-16", // weekly, Monday 08-10
    "2026-08-23", // weekly, Monday 08-17
    "2026-08-30", // weekly, Monday 08-24, and August's monthly copy since 08-31 is missing
    "2026-09-06", // weekly, Monday 08-31
    "2026-09-13", // weekly, Monday 09-07
    ...Array.from({ length: 14 }, (_, k) => `2026-09-${String(14 + k).padStart(2, "0")}`), // the 14 dailies
  ]);
  expect(left).toHaveLength(24);
  // The 09-20 pair keeps the later run only.
  const keys = (await bucket.list({ prefix: P })).objects.map((o) => o.key);
  expect(keys.some((k) => k.includes("2026-09-20T02-00-00-000Z"))).toBe(false);
  expect(keys.some((k) => k.includes("2026-09-20T09-00-00-000Z"))).toBe(true);
});

test("graduated prune crosses a year boundary: December's copy and the week of New Year both survive", async () => {
  // 2027-01-03 is a Sunday, so its ISO week began Monday 2026-12-28.
  await daily("2026-06-01", "2027-01-03");
  await pruneDumps(bucket, { now: new Date("2027-01-03T12:00:00.000Z") });
  const left = days(await runIds());
  expect(left).toEqual([
    "2026-08-31", // monthly, August
    "2026-09-30", // monthly, September
    "2026-10-31", // monthly, October
    "2026-11-15", // weekly, Monday 11-09
    "2026-11-22", // weekly, Monday 11-16
    "2026-11-29", // weekly, Monday 11-23
    "2026-11-30", // monthly, November
    "2026-12-06", // weekly, Monday 11-30
    "2026-12-13", // weekly, Monday 12-07
    "2026-12-20", // weekly, Monday 12-14
    ...Array.from({ length: 11 }, (_, k) => `2026-12-${String(21 + k).padStart(2, "0")}`), // dailies, and December's copy 12-31
    "2027-01-01",
    "2027-01-02",
    "2027-01-03",
  ]);
  expect(left).toHaveLength(24);
});

test("graduated prune never removes the newest complete run, even when it is old, and ages out old incomplete runs only, though R2 refuses a listing and a delete once", async () => {
  await run("2026-01-05T09:00:00.000Z", true);
  await run("2026-01-04T09:00:00.000Z", false);
  await run("2026-09-26T09:00:00.000Z", false);
  const refused = new Set<string>();
  const result = await pruneDumps(faultsOnce(bucket, refused), {
    now: new Date("2026-09-27T12:00:00.000Z"),
  });
  expect([...refused]).toEqual(["list", "delete"]);
  // The only complete run is nine months old and is kept; the old incomplete run is not
  // in any window and goes; the incomplete run from yesterday is inside the daily window.
  expect(days(await runIds())).toEqual(["2026-01-05", "2026-09-26"]);
  expect(result).toEqual({ kept: 2, pruned: 1, locked: 0 });
});

test("graduated prune takes its windows from a policy the caller passes", async () => {
  await daily("2026-09-01", "2026-09-27");
  await pruneDumps(bucket, {
    now: new Date("2026-09-27T12:00:00.000Z"),
    policy: { daily: 3, weekly: 0, monthly: 0 },
  });
  expect(days(await runIds())).toEqual(["2026-09-25", "2026-09-26", "2026-09-27"]);
});
test("selectStaleRuns is the rule pruneDumps applies, over run ids alone and in any input order", () => {
  const now = new Date("2026-09-27T12:00:00.000Z");
  const id = (day: string) => `${day}T09-00-00-000Z`;
  const runs = [
    { id: id("2026-09-26"), complete: true }, // inside the daily window
    { id: id("2026-03-01"), complete: true }, // outside every window
    { id: id("2026-09-20"), complete: false }, // incomplete, inside the daily window: kept as evidence
    { id: id("2026-08-01"), complete: false }, // incomplete and old: ages out
    { id: id("2026-09-27"), complete: true }, // newest complete, never selected
  ];
  expect(selectStaleRuns(runs, { now })).toEqual([id("2026-08-01"), id("2026-03-01")]);
  expect(selectStaleRuns([...runs].reverse(), { now })).toEqual([
    id("2026-08-01"),
    id("2026-03-01"),
  ]);
  expect(
    selectStaleRuns(
      runs.filter((r) => !r.complete),
      { now },
    ),
    "no complete run, nothing selected",
  ).toEqual([]);
});

// A bucket whose delete refuses, as R2 does under a bucket lock rule (R2 error 10069,
// ObjectLockedByBucketPolicy), every key `locked` matches. The refusal is per call, as
// the binding's bulk delete is: one locked key fails the call.
function lockedBucket(
  inner: R2Like,
  locked: (key: string) => boolean,
  err?: Error,
): R2Like & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    put: (key, value, options) => inner.put(key, value, options),
    get: (key) => inner.get(key),
    list: (options) => inner.list(options),
    createMultipartUpload: (key, options) => inner.createMultipartUpload(key, options),
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      calls.push(list);
      if (list.some(locked)) {
        throw (
          err ??
          Object.assign(
            new Error(
              "delete: Object is protected by a bucket lock rule and cannot be modified or deleted. (10069)",
            ),
            { code: 10069 },
          )
        );
      }
      await inner.delete(keys);
    },
  };
}

test("prune skips a run whose delete a bucket lock refuses, counts it, and goes on to the other stale runs", async () => {
  const now = new Date("2026-09-27T12:00:00.000Z");
  const dup = await run("2026-09-27T02:00:00.000Z", true); // same-day duplicate: stale, and young
  await run("2026-09-27T09:00:00.000Z", true);
  const oldComplete = await run("2026-01-05T09:00:00.000Z", true); // outside every window
  const oldIncomplete = await run("2026-01-04T09:00:00.000Z", false);
  // A 13 day lock on the prefix: every object of a run from 09-14 on is refused.
  const locked = lockedBucket(bucket, (key) => key.slice(P.length, P.length + 10) >= "2026-09-14");
  const result = await pruneDumps(locked, { now });
  expect(result).toEqual({ kept: 1, pruned: 2, locked: 1 });
  const left = await runIds();
  expect(left).toContain(dup);
  expect(left).not.toContain(oldComplete);
  expect(left).not.toContain(oldIncomplete);
  // The refused run is whole: its marker was refused first, so nothing of it went.
  const keys = (await bucket.list({ prefix: P })).objects.map((o) => o.key);
  expect(keys).toContain(`${P}${dup}/${COMPLETE_MARKER}`);
  expect(keys).toContain(`${P}${dup}/posts.json`);
  // Next day, past the lock, the same run goes.
  expect(await pruneDumps(bucket, { now: new Date("2026-10-11T12:00:00.000Z") })).toMatchObject({
    locked: 0,
  });
  expect(await runIds()).not.toContain(dup);
});

test("prune deletes a run's marker before its tables, so a run the lock half refuses is no longer complete", async () => {
  const now = new Date("2026-09-27T12:00:00.000Z");
  await run("2026-09-27T09:00:00.000Z", true);
  const old = await run("2026-01-05T09:00:00.000Z", true);
  // The marker is old enough to delete and the table is not (a run that straddled the
  // lock's age): the marker goes, the run is counted locked, and it is left incomplete.
  const locked = lockedBucket(bucket, (key) => key === `${P}${old}/posts.json`);
  expect(await pruneDumps(locked, { now })).toEqual({ kept: 1, pruned: 0, locked: 1 });
  expect(locked.calls[0]).toEqual([`${P}${old}/${COMPLETE_MARKER}`]);
  const keys = (await bucket.list({ prefix: P })).objects.map((o) => o.key);
  expect(keys).not.toContain(`${P}${old}/${COMPLETE_MARKER}`);
  expect(keys).toContain(`${P}${old}/posts.json`);
  expect((await latestDump(bucket))?.run_id).toBe("2026-09-27T09-00-00-000Z");
});

test("prune still throws on a delete failure that is not a lock refusal", async () => {
  await run("2026-09-27T09:00:00.000Z", true);
  await run("2026-01-05T09:00:00.000Z", true);
  const broken = lockedBucket(bucket, () => true, new Error("delete: Internal Error (10001)"));
  await expect(pruneDumps(broken, { now: new Date("2026-09-27T12:00:00.000Z") })).rejects.toThrow(
    "Internal Error (10001)",
  );
});

test("a prune never empties the bucket or touches a folder that is not a run, and a future stamp is warned about", async () => {
  const only = await run("2026-01-05T04:00:00Z", true);
  await bucket.put(`${P}hold-before-migration/x.json`, "{}");
  const flat = await pruneDumps(bucket, { now: new Date("2026-11-07T00:00:00Z"), minKept: 0 });
  expect(flat.pruned).toBe(0);
  expect(await runIds()).toEqual([only, "hold-before-migration"].sort());

  await run("2099-01-01T00:00:00Z", true);
  const health = await backupHealth(bucket, { now: new Date("2026-11-07T00:00:00Z") });
  expect(health.warning).toMatch(/future/);
});

test("a dump stamped ahead of the clock is refused, and a future pointer does not hold the pointer once the clock is right", async () => {
  const future = new Date(Date.now() + 3 * 3_600_000);
  const { dumpDatabase } = await import("../src/index.js");
  const { sandbox: box } = await import("./helpers.js");
  const { src, dispose: done } = await box();
  try {
    await expect(dumpDatabase(src, bucket, { now: future })).rejects.toThrow(/ahead of the clock/);
    // A pointer left by a clock that was wrong: it names a run stamped hours ahead.
    const bogus = runIdFor(future);
    await bucket.put(
      latestPointerKey(P),
      JSON.stringify({ run_id: bogus, exported_at: future.toISOString() }),
    );
    const real = new Date();
    const run_id = runIdFor(real);
    await markRun(bucket, real.toISOString());
    expect(JSON.parse(await (await bucket.get(latestPointerKey(P)))!.text()).run_id).toBe(run_id);
  } finally {
    await done();
  }
});

test("two runs finishing together leave the pointer on the newer, whatever order they write in", async () => {
  const ids = ["2026-09-28T09:00:00.000Z", "2026-09-25T09:00:00.000Z"].map((at) => ({
    at,
    id: runIdFor(new Date(at)),
  }));
  // The older run reads the pointer first, the newer writes, then the older writes: a conditional write refuses it.
  let raceOnce = true;
  const racing: R2Like = {
    ...bucket,
    list: (o) => bucket.list(o),
    get: (k) => bucket.get(k),
    put: async (k, v, o) => {
      if (k === latestPointerKey(P) && raceOnce) {
        raceOnce = false;
        await bucket.put(k, JSON.stringify({ run_id: ids[0].id, exported_at: ids[0].at }));
      }
      return bucket.put(k, v, o);
    },
  };
  await markRun(racing, ids[1].at);
  expect(JSON.parse(await (await bucket.get(latestPointerKey(P)))!.text()).run_id).toBe(ids[0].id);
});
