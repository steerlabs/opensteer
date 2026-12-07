/**
 * Check a served catalog feed against its snapshot's manifest: every file the manifest lists is
 * fetched without following redirects and must match exactly with its kind's `Cache-Control`, the
 * served files must pass the publisher's checks, every index response (the catalog client's too)
 * must be the manifest's, and the engine's catalog client must list and prepare entries from it.
 * With `--previous`, the previous snapshot's documents and icons must still be served. Fails when
 * any check does, or when a request or an icon leaves the feed's host.
 *
 *   pnpm catalog:verify --feed <index.json URL> --manifest <manifest.json>
 *                       [--previous <manifest.json>] [--entry <id>]... [--concurrency <n>]
 *
 * Without `--entry` it prepares the first OAuth entry and the first key-based entry.
 */
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const usage = `Usage:
  pnpm catalog:verify --feed <index.json URL> --manifest <manifest.json>
                      [--previous <manifest.json>] [--entry <id>]... [--concurrency <n>]

Options:
  --feed <url>          Served index.json URL (no redirects followed)
  --manifest <file>     Expected snapshot manifest.json
  --previous <file>     Previous snapshot manifest.json (verifies retained assets)
  --entry <id>          Catalog entry to prepare (repeatable; default: first OAuth + first key)
  --concurrency <n>     Concurrent fetches, 1-32 (default: 8)
  -h, --help            Show this help`;

const { values } = parseArgs({
  options: {
    feed: { type: "string" },
    manifest: { type: "string" },
    previous: { type: "string" },
    entry: { type: "string", multiple: true, default: [] },
    concurrency: { type: "string", default: "8" },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (values.help) {
  console.log(usage);
  process.exit(0);
}
if (!values.feed || !values.manifest)
  throw new Error(
    "--feed <index.json URL> and --manifest <manifest.json> are required (pass --help for usage)",
  );
const concurrency = Number(values.concurrency);
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32)
  throw new Error("--concurrency takes a whole number from 1 to 32");
const started = performance.now();
// Imported after the help check, which then needs none of the engine.
const { verifyServed } = await import("./served.ts");
const report = await verifyServed({
  feedUrl: values.feed,
  manifest: new Uint8Array(await readFile(values.manifest)),
  ...(values.previous ? { previous: new Uint8Array(await readFile(values.previous)) } : {}),
  entries: values.entry,
  concurrency,
});
console.log(
  JSON.stringify(
    { ...report, seconds: Math.round((performance.now() - started) / 100) / 10 },
    null,
    2,
  ),
);
if (report.problems.length > 0) process.exit(1);
