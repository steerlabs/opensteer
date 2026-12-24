/**
 * Copy a plugin catalog feed into a directory that serves as the same feed from any base URL.
 *
 *   pnpm catalog:snapshot --out <dir> (--feed <index.json URL> | --offline) [--cache <dir>]
 *                         [--rules <rules.json>] [--artifacts <dir>] [--previous <snapshot>]
 *                         [--concurrency <n>]
 *
 * Downloads go to the cache (default `<out>.download`) exactly as served, one file per document,
 * so an interrupted run resumes where it stopped and `--offline` rebuilds from the cache alone, for
 * example with new rules. The cache belongs to one version of the feed: when the feed's index has
 * changed since, the run stops and asks for a new cache.
 *
 * Output, cache and staging are resolved through symlinks and must lie outside the repository and
 * apart from each other. The snapshot is built in a new directory beside `<out>`, checked as
 * written, and only then swapped in; an earlier snapshot stays until the swap has succeeded.
 * Every document goes through the engine's shared rewrite (`rewriteUpstreamSource`), then
 * `--rules`, a JSON rule file of the catalog's own edits (see rewrite.ts); the detailed report goes
 * to `<out>.rewrites.json`, beside the snapshot and never in it.
 *
 * Our own plugins come from this repository: `first-party.json` names the ones the Home runs, and
 * `plugins/defaults.lock.json` the ones a Mac runs, whose built apps `--artifacts` holds. Each
 * snapshot gets a new epoch and no signature: `pnpm catalog:sign` signs it before it is published.
 * An app the catalog served stays in it for good, so the snapshot takes over those of `--previous`,
 * the live one; `pnpm catalog:publish` refuses one that lacks any.
 *
 * Everything downloaded is data: it is parsed as JSON or stored as bytes, never executed.
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const defaultFirstParty = resolve(import.meta.dirname, "first-party.json");
const defaultLocal = resolve(import.meta.dirname, "../../plugins/defaults.lock.json");

const usage = `Usage:
  pnpm catalog:snapshot --out <dir> (--feed <index.json URL> | --offline)
                        [--cache <dir>] [--rules <rules.json>]
                        [--first-party <file> | --no-first-party]
                        [--artifacts <dir> | --no-local] [--previous <snapshot>]
                        [--concurrency <n>]

Options:
  --out <dir>          Output snapshot directory (must lie outside this repo)
  --feed <url>         Source index.json URL (required unless --offline; no default)
  --offline            Rebuild from the download cache alone (e.g. with new rules)
  --cache <dir>        Download cache directory (default: <out>.download; outside repo)
  --rules <file>       JSON rewrite rules file (format in scripts/catalog-snapshot/rewrite.ts)
  --first-party <file> First-party overlay file (default: scripts/catalog-snapshot/first-party.json)
  --no-first-party     Build without applying any first-party overlay
  --local <file>       Plugin lock with the Mac plugins to list (default: plugins/defaults.lock.json)
  --artifacts <dir>    The built Mac plugins that lock names, as <id>/app.zip
  --no-local           Build without any Mac plugin
  --previous <dir>     The live release's snapshot, whose apps stay in this one
  --concurrency <n>    Concurrent fetches (default: 8)
  -h, --help           Show this help

Writes rewrite report to <out>.rewrites.json (or <out>.rewrites.failed.json on error).
Holds lock file .<out>.lock while building and swaps <out> atomically.`;

const { values } = parseArgs({
  options: {
    out: { type: "string" },
    cache: { type: "string" },
    feed: { type: "string" },
    rules: { type: "string" },
    "first-party": { type: "string" },
    "no-first-party": { type: "boolean", default: false },
    local: { type: "string" },
    "no-local": { type: "boolean", default: false },
    artifacts: { type: "string" },
    previous: { type: "string" },
    concurrency: { type: "string" },
    offline: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (values.help) {
  console.log(usage);
  process.exit(0);
}
if (!values.out) throw new Error("--out <directory> is required (pass --help for usage)");
if (values["first-party"] !== undefined && values["no-first-party"])
  throw new Error("Pass either --first-party <file> or --no-first-party, not both");
const firstParty = values["no-first-party"]
  ? undefined
  : (values["first-party"] ?? defaultFirstParty);
// Imported after the help check, which then needs none of the engine.
const { takeSnapshot } = await import("./take.ts");
await takeSnapshot({
  out: values.out,
  cache: values.cache,
  feed: values.feed,
  rules: values.rules,
  firstParty,
  local: values["no-local"] ? undefined : (values.local ?? defaultLocal),
  artifacts: values.artifacts,
  previous: values.previous,
  concurrency: values.concurrency,
  offline: values.offline,
});
