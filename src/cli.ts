#!/usr/bin/env node
import { cloudflareScratch } from "./cloudflare.js";
import { runRestoreDrill } from "./drill.js";
import {
  directoryBucket,
  drillFilesFromBucket,
  drillLines,
  drillFromBucket,
  pickBackend,
  sqliteScratch,
} from "./node.js";

const USAGE = `usage: d1-dump drill --dir <downloaded dump root> [--backend sqlite|d1] [--prefix <backups/json/run id/>] [--max-age-hours <n|off>] [--max-table-bytes <n>]
       d1-dump drill --bucket <bucket name> [--prefix <backups/json/>] [--backend sqlite|d1] [--max-age-hours <n|off>] [--max-table-bytes <n>] [--newest]
  --max-table-bytes reads a compressed table file up to n decoded bytes instead of 64 MiB, for a run dumped with a larger maxTableBytes
  --bucket downloads the newest run and one older run of the rotation (the older weekly and monthly runs in turn; --newest drills the newest only) through the R2 REST API with CLOUDFLARE_ACCOUNT_ID and
          CLOUDFLARE_API_TOKEN (R2 read), then drills it; exits 0 passed, 1 a check failed, 3 could not run
  sqlite  restores into a local SQLite file and needs no credential (the default when no Cloudflare credentials are set)
  d1      restores into a scratch D1 database over the REST API; needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN
          (create and delete D1 databases) in the environment
       d1-dump drill-files --bucket <bucket name> [--name <files backup>]... [--sample <n>]
  restores a sample of each files backup (files/<name>/, every one in the bucket unless named) into a scratch
  directory with restoreFiles and checks the bytes; R2 read is enough; exits 0 passed, 1 a check failed, 3 could not run`;

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

function maxAge(args: string[]): number | null | undefined {
  const age = arg(args, "--max-age-hours");
  return age === undefined ? undefined : age === "off" ? null : Number(age);
}

// A missing or unusable figure leaves the default cap in place.
function maxTableBytes(args: string[]): number | undefined {
  const n = Number(arg(args, "--max-table-bytes"));
  return n > 0 ? n : undefined;
}

async function main(args: string[]): Promise<number> {
  const dir = arg(args, "--dir");
  const bucket = arg(args, "--bucket");
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (args[0] === "drill-files" && bucket) {
    const names = args.flatMap((a, i) => {
      const next = args[i + 1];
      return a === "--name" && next ? [next] : [];
    });
    const sample = arg(args, "--sample");
    const { code, lines } = await drillFilesFromBucket({
      accountId,
      apiToken: token,
      bucket,
      names,
      sample: sample === undefined ? undefined : Number(sample),
    });
    for (const line of lines) console.log(line);
    return code;
  }
  if (args[0] === "drill" && bucket && !dir) {
    const { code, lines } = await drillFromBucket({
      accountId,
      apiToken: token,
      bucket,
      prefix: arg(args, "--prefix"),
      backend: arg(args, "--backend"),
      maxAgeHours: maxAge(args),
      maxTableBytes: maxTableBytes(args),
      newest: args.includes("--newest"),
    });
    for (const line of lines) console.log(line);
    return code;
  }
  const asked = arg(args, "--backend");
  const picked = pickBackend(asked, Boolean(accountId && token));
  if (args[0] !== "drill" || !dir || "error" in picked) {
    console.error(`${"error" in picked ? `d1-dump: ${picked.error}\n` : ""}${USAGE}`);
    return 2;
  }
  const { backend, why } = picked;
  console.log(`backend: ${backend} (${why})`);
  const result = await runRestoreDrill(directoryBucket(dir), {
    // pickBackend gives d1 only when both credentials are set.
    createScratch:
      backend === "d1" && accountId && token
        ? cloudflareScratch(accountId, token)
        : sqliteScratch(),
    prefix: arg(args, "--prefix"),
    maxAgeHours: maxAge(args),
    restore: { maxTableBytes: maxTableBytes(args) },
  });
  for (const line of drillLines(result, backend)) console.log(line);
  return result.ok ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`d1-dump: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
