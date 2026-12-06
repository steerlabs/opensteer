/**
 * Build every document of a catalog copy against the Host's framework and report what passes.
 *
 *   pnpm qualify:plugin-catalog <catalog directory> <report directory> [--concurrency 4] [--timeout 180] [--rewrite]
 *
 * The catalog directory holds `index.json` and the documents it lists (`{ package, files }`). Each
 * document is untrusted: it is built only through the engine's sandboxed build (`runtime.build`
 * with `retain: false`, compile and declaration inside workerd), never executed here. Builds link
 * the framework bundled with the Host, so the framework is never fetched; other declared packages
 * come from the npm registry as in a real install. Results append to `results.jsonl` in the report
 * directory, which must be outside this repository; a rerun skips documents already recorded, and
 * is refused when the folder's results came from another framework, catalog or rewrite setting.
 * `report.json` and `report.md` summarize them. `--rewrite` first rewrites each document with the
 * one rewriter of upstream's names (`rewriteUpstreamSource`), as the catalog will serve it.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: pnpm qualify:plugin-catalog CATALOG_DIR REPORT_DIR [--concurrency N] [--timeout SECONDS] [--rewrite]\nBuilds each catalog document in the engine sandbox and appends results to REPORT_DIR.",
  );
  process.exit(0);
}

// Imported after the help check, which then needs none of the engine.
const [
  { Effect, Result: Outcome, Schema },
  NodeServices,
  { Digest, SecureRandom },
  { CodeFiles, SourceFiles, splitSource, toEffectRuntime },
  { rewriteUpstreamSource },
  { startRuntimeCheck },
] = await Promise.all([
  import("effect"),
  import("@effect/platform-node/NodeServices"),
  import("effect/crypto"),
  import("@opensteer/plugin-engine-sdk/core"),
  import("@opensteer/plugin-engine-catalog"),
  import("./runtime-check.ts"),
]);

const repository = resolve(import.meta.dirname, "../..");
const [catalogArgument, reportArgument, ...flags] = process.argv.slice(2);
if (catalogArgument === undefined || reportArgument === undefined)
  throw new Error(
    "Usage: qualify-catalog <catalog directory> <report directory> [--concurrency N] [--timeout seconds]",
  );
const flag = (name: string, fallback: number) => {
  const index = flags.indexOf(`--${name}`);
  const value = index === -1 ? fallback : Number(flags[index + 1]);
  if (!Number.isInteger(value) || value < 1)
    throw new Error(`--${name} must be a positive integer`);
  return value;
};
const concurrency = flag("concurrency", 4);
const rewrite = flags.includes("--rewrite");
const timeoutSeconds = flag("timeout", 180);
const catalog = resolve(catalogArgument);
const reportDirectory = resolve(reportArgument);
if (!relative(repository, reportDirectory).startsWith(".."))
  throw new Error("The report directory must be outside the repository");

type Cause = "framework" | "dependency" | "source" | "timeout" | "other";
interface Result {
  readonly source: string;
  readonly framework: string;
  readonly ok: boolean;
  readonly ms: number;
  readonly cause?: Cause;
  readonly stage?: string;
  readonly dependency?: string;
  readonly message?: string;
}

const Index = Schema.Struct({
  apps: Schema.Array(Schema.Struct({ id: Schema.String, source: Schema.String })),
});
const Document = Schema.Struct({ files: SourceFiles });
const Manifest = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

/** Framework surface missing in the Host's version: an import or protocol the build cannot find. */
const frameworkMissing =
  /does not provide an export named|No matching export in "node_modules\/apps|is not a function|Could not resolve "apps\/|protocol|apps version/iu;

const classify = (error: unknown): Pick<Result, "cause" | "stage" | "dependency" | "message"> => {
  const record = (typeof error === "object" && error !== null ? error : {}) as Record<
    string,
    unknown
  >;
  const tag = typeof record._tag === "string" ? record._tag : undefined;
  const stage = typeof record.stage === "string" ? record.stage : undefined;
  const dependency = typeof record.dependency === "string" ? record.dependency : undefined;
  const message = (
    typeof record.message === "string" && record.message !== ""
      ? record.message
      : (tag ?? String(error))
  ).slice(0, 2000);
  const base = {
    ...(stage === undefined ? {} : { stage }),
    ...(dependency === undefined ? {} : { dependency }),
    message,
  };
  if (tag === "TimeoutError") return { cause: "timeout", ...base };
  if (tag === "RuntimeProtocolUnsupported") return { cause: "framework", ...base };
  if (stage === "dependencies" && dependency !== "apps") return { cause: "dependency", ...base };
  if (frameworkMissing.test(message)) return { cause: "framework", ...base };
  if (stage === "compile" || stage === "source") return { cause: "source", ...base };
  return { cause: "other", ...base };
};

const index = Schema.decodeUnknownSync(Index)(
  JSON.parse(await readFile(join(catalog, "index.json"), "utf8")),
);
const sources = [...new Set(index.apps.map((entry) => entry.source))].sort();
await mkdir(reportDirectory, { recursive: true });
// What the folder's results are results of. A result built by another framework, from another
// index or with another rewrite setting says nothing about this run.
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const identity = JSON.stringify({
  framework: sha256(await readFile(fileURLToPath(import.meta.resolve("apps/runtime.json")))),
  index: sha256(await readFile(join(catalog, "index.json"))),
  rewrite,
});
const identityFile = join(reportDirectory, "run.json");
const recorded = await readFile(identityFile, "utf8").catch(() => undefined);
if (recorded === undefined) await writeFile(identityFile, identity);
else if (recorded !== identity)
  throw new Error(
    `${reportDirectory} holds results for another framework, catalog or rewrite setting. Use a new report directory.`,
  );
const resultsFile = join(reportDirectory, "results.jsonl");
const done = new Map<string, Result>();
for (const line of (await readFile(resultsFile, "utf8").catch(() => "")).split("\n"))
  if (line.trim() !== "") {
    const result = JSON.parse(line) as Result;
    done.set(result.source, result);
  }
const pending = sources.filter((source) => !done.has(source));
console.log(`${sources.length} documents, ${done.size} recorded, ${pending.length} to build`);

const started = performance.now();
await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* startRuntimeCheck({ directory: join(reportDirectory, "work") });
      const runtime = toEffectRuntime(started.runtime, started.blobs);
      let completed = 0;
      yield* Effect.forEach(
        pending,
        (source) =>
          Effect.gen(function* () {
            const document = yield* Effect.tryPromise(() =>
              readFile(join(catalog, source), "utf8"),
            ).pipe(Effect.map((text) => Schema.decodeUnknownSync(Document)(JSON.parse(text))));
            const rewritten = rewrite ? rewriteUpstreamSource(document.files) : undefined;
            const split = splitSource(
              rewritten === undefined
                ? document.files
                : Schema.decodeUnknownSync(SourceFiles)(rewritten.files),
            );
            const manifest = split.code.find((file) => file.path === "package.json");
            const framework =
              (manifest === undefined
                ? undefined
                : Schema.decodeUnknownOption(Schema.fromJsonString(Manifest))(
                    manifest.content,
                  ).pipe((option) => (option._tag === "Some" ? option.value : undefined))
                    ?.dependencies?.apps) ?? "none";
            const begin = performance.now();
            // Source the rewriter could not rewrite exactly fails as the author's own source does.
            const outcome = rewritten?.problems.length
              ? Outcome.fail({
                  _tag: "VersionBuildFailed",
                  stage: "source",
                  message: rewritten.problems.join("\n"),
                })
              : yield* runtime
                  .build({
                    files: Schema.decodeUnknownSync(CodeFiles)(split.code),
                    public: split.public.map((file) => file.path.slice("ui/public/".length)),
                    retain: false,
                  })
                  .pipe(Effect.timeout(`${timeoutSeconds} seconds`), Effect.result);
            const result: Result = {
              source,
              framework,
              ms: Math.round(performance.now() - begin),
              ...(outcome._tag === "Success"
                ? { ok: true }
                : { ok: false, ...classify(outcome.failure) }),
            };
            yield* Effect.promise(() => appendFile(resultsFile, JSON.stringify(result) + "\n"));
            done.set(source, result);
            completed += 1;
            if (completed % 25 === 0 || !result.ok)
              console.log(
                `${completed}/${pending.length} ${source} ${result.ok ? "ok" : `${result.cause}: ${result.message?.split("\n")[0]}`}`,
              );
          }).pipe(
            // A document that cannot be read or decoded fails like any other: it is recorded.
            Effect.catchCause((cause) =>
              Effect.promise(async () => {
                const result: Result = {
                  source,
                  framework: "none",
                  ms: 0,
                  ok: false,
                  cause: "source",
                  stage: "source",
                  message: `Could not be read: ${String(cause).slice(0, 1900)}`,
                };
                await appendFile(resultsFile, JSON.stringify(result) + "\n");
                done.set(source, result);
                console.log(`${source} ${result.message?.split("\n")[0]}`);
              }),
            ),
          ),
        { concurrency, discard: true },
      );
    }),
  ).pipe(
    Effect.provide(NodeServices.layer),
    Effect.provide([Digest.layerWebCrypto, SecureRandom.layerWebCrypto]),
  ),
);
const wallMs = Math.round(performance.now() - started);

const unaccounted = sources.filter((source) => !done.has(source));
if (unaccounted.length > 0)
  throw new Error(
    `${unaccounted.length} listed documents have no result: ${unaccounted.slice(0, 8).join(", ")}`,
  );
// Only what this index lists: a result for a document it no longer lists is not part of the report.
const results = sources.map((source) => done.get(source)!);
const percentile = (values: number[], p: number) =>
  values.length === 0 ? 0 : values[Math.min(values.length - 1, Math.floor(values.length * p))]!;
const summarize = (subset: Result[]) => {
  const times = subset.map((result) => result.ms).sort((a, b) => a - b);
  const failures = subset.filter((result) => !result.ok);
  const byCause: Record<string, { count: number; reasons: Record<string, string[]> }> = {};
  for (const failure of failures) {
    const group = (byCause[failure.cause ?? "other"] ??= { count: 0, reasons: {} });
    group.count += 1;
    // Group by the first line with locations and quoted names removed.
    const reason = (failure.message ?? "")
      .split("\n")[0]!
      .replace(/[\w./-]+:\d+:\d+: /gu, "")
      .replace(/"[^"]*"/gu, '"…"')
      .slice(0, 200);
    (group.reasons[reason] ??= []).push(failure.source);
  }
  return {
    documents: subset.length,
    passed: subset.length - failures.length,
    failed: failures.length,
    byCause,
    buildMs: {
      total: times.reduce((sum, value) => sum + value, 0),
      median: percentile(times, 0.5),
      p90: percentile(times, 0.9),
      max: times.at(-1) ?? 0,
    },
  };
};
const versions = [...new Set(results.map((result) => result.framework))].sort();
const report = {
  catalog,
  concurrency,
  timeoutSeconds,
  rewrite,
  lastRunWallMs: wallMs,
  all: summarize(results),
  byFramework: Object.fromEntries(
    versions.map((version) => [
      version,
      summarize(results.filter((result) => result.framework === version)),
    ]),
  ),
};
await writeFile(join(reportDirectory, "report.json"), JSON.stringify(report, null, 2) + "\n");
const section = (title: string, summary: ReturnType<typeof summarize>) =>
  [
    `## ${title}`,
    "",
    `${summary.passed} of ${summary.documents} built; ${summary.failed} failed.`,
    `Build time per document: median ${summary.buildMs.median} ms, p90 ${summary.buildMs.p90} ms, max ${summary.buildMs.max} ms, sum ${summary.buildMs.total} ms.`,
    "",
    ...Object.entries(summary.byCause).flatMap(([cause, group]) => [
      `### ${cause}: ${group.count}`,
      "",
      ...Object.entries(group.reasons)
        .sort((a, b) => b[1].length - a[1].length)
        .map(
          ([reason, list]) =>
            `- ${list.length} × ${reason || "(no message)"}: ${list.slice(0, 8).join(", ")}${list.length > 8 ? ", …" : ""}`,
        ),
      "",
    ]),
  ].join("\n");
await writeFile(
  join(reportDirectory, "report.md"),
  [
    "# Catalog qualification against the Host's framework",
    "",
    `Catalog: ${catalog}${rewrite ? ", rewritten with upstream-names.json" : ""}. Concurrency ${concurrency}, timeout ${timeoutSeconds} s. Last run's wall time: ${wallMs} ms.`,
    "",
    section("All documents", report.all),
    ...versions.map((version) =>
      section(`Documents declaring apps ${version}`, report.byFramework[version]!),
    ),
  ].join("\n"),
);
console.log(JSON.stringify({ ...report.all, byCause: undefined }, null, 2));
console.log(`Report: ${join(reportDirectory, "report.md")}`);
