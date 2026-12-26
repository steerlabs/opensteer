import { parseArgs } from "node:util";
import {
  cp,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { ModelSelectionSchema } from "@opensteer/core";
import { caseChain, copyWorkspace, plan, usualTurns } from "./chains.js";
import type { AutomationFixture } from "./automations.js";
import { allCases } from "./cases.js";
import {
  effortOf,
  grade,
  gradeCommands,
  gradeSaid,
  gradeSkills,
  gradeTabs,
  gradeWorkspaceFiles,
  type Check,
  type RecordedCall,
} from "./grader.js";
import {
  comparableBaseline,
  fingerprint,
  regressions,
  ResultSchema,
  summary,
  type ComparableRow,
} from "./report.js";
import { TurnClock, type TurnTiming } from "./timing.js";
import type { Engine } from "./engine.js";
import { toolExposureForDriver } from "../../apps/host/src/mcp/tool-exposure.js";
import { provideBuiltProcessSupervisor } from "../../scripts/process-supervisor-path.js";

const checkout = resolve(import.meta.dirname, "../..");
const integer = z.coerce.number().int().positive();
const parsed = parseArgs({
  options: {
    engine: { type: "string", default: "claude" },
    model: { type: "string" },
    effort: { type: "string" },
    area: { type: "string" },
    cause: { type: "string", multiple: true },
    set: { type: "string", default: "all" },
    validate: { type: "boolean", default: false },
    "sign-in": { type: "boolean", default: false },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "3" },
    concurrency: { type: "string", default: "2" },
    "max-turns": { type: "string", default: String(usualTurns) },
    baseline: { type: "string" },
    out: { type: "string" },
    "regression-budget": { type: "string", default: "0" },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (parsed.values.help) {
  console.log(`Usage: pnpm eval:agent-tools --engine claude|codex|antigravity [options]

Behavioral evals of how real engines use Opensteer's tools, guide and bundled skills.
Uses an existing local subscription login (no API keys; spends local subscription capacity).
A sample still reaches the network and can read parts of the disk (README.md, "What a sample can
reach"): a computer and a subscription kept for this are safest.
Run credential-free harness tests first: pnpm exec vitest run evals/agent-tools

Options:
  --engine NAME             claude (default), codex or antigravity (Gemini)
  --sign-in                 With antigravity: sign in with Google once, for evals alone
  --model ID                Model ID from engine catalog
  --effort VALUE            Reasoning effort value
  --area AREA               Filter by case area (e.g. memory)
  --cause CAUSE             Filter by why agents fail there (repeatable or comma-separated)
  --set all|tuning|held-out Cases with a cause: those to improve against, or those kept aside to
                            check that an improvement is real (default: all cases)
  --case ID                 Filter by case ID (repeatable or comma-separated)
  --validate                Check the selected cases and count their turns, without an engine
  --samples N               Samples per case (default: 3; an odd number, for a majority)
  --max-turns N             Start nothing that takes more turns of your subscription than this
                            (default: ${usualTurns}, so a run of all cases has to be asked for)
  --concurrency N           Max concurrent samples (1-16, default: 2)
  --baseline PATH           Compare against a results.jsonl of the same engine, version, model, effort
                            and cases; it may hold more cases than this run
  --out DIR                 Output directory (must be outside checkout; writes run.json, results.jsonl,
                            summary.md, and each sample's transcript and files; never overwrites)
  --regression-budget N     Allowed majority regressions against baseline (default: 0)
  -h, --help                Show this help

See evals/agent-tools/README.md for case format and scoring details.`);
} else {
  await main();
}
/** What judges a sample and the world it works in: a score from another one is not comparable. */
async function evalCode(): Promise<string> {
  const files = [
    "antigravity.ts",
    "automations.ts",
    "browser-harness.ts",
    "cases.ts",
    "chains.ts",
    "engine.ts",
    "fake-browser.mjs",
    "grader.ts",
    "host.ts",
    "isolation.ts",
    "ordinary-home.ts",
    "plugin-fixture.ts",
    "tab-fixture.ts",
    "tab-lock.ts",
  ];
  return fingerprint(
    await Promise.all(files.map((name) => readFile(join(import.meta.dirname, name), "utf8"))),
  );
}

async function main() {
  const engine: Engine = z.enum(["antigravity", "claude", "codex"]).parse(parsed.values.engine);
  if (parsed.values["sign-in"]) {
    if (engine !== "antigravity")
      throw new Error("Only Gemini needs a sign-in of its own for evals");
    provideBuiltProcessSupervisor(process.env, checkout);
    await (await import("./antigravity.js")).signInToAntigravity();
    return;
  }
  const concurrency = integer.max(16).parse(parsed.values.concurrency);
  const samples = integer
    .refine((count) => count % 2 === 1, "Take an odd number of samples: a case passes by majority")
    .parse(parsed.values.samples);
  const budget = z.coerce.number().int().nonnegative().parse(parsed.values["regression-budget"]);
  const corpus = await allCases();
  const set = z.enum(["all", "tuning", "held-out"]).parse(parsed.values.set);
  const causes = parsed.values.cause?.flatMap((value) => value.split(","));
  if (causes?.some((cause) => !corpus.some((c) => c.cause === cause)))
    throw new Error("Unknown cause filter");
  const filters = parsed.values.case?.flatMap((value) => value.split(","));
  if (filters?.some((id) => !corpus.some((c) => c.id === id)))
    throw new Error("Unknown case filter");
  const maxTurns = integer.parse(parsed.values["max-turns"]);
  const cases = corpus.filter(
    (c) =>
      (!c.engines || c.engines.includes(engine)) &&
      (!filters || filters.includes(c.id)) &&
      (!parsed.values.area || c.area === parsed.values.area) &&
      (!causes || (c.cause !== undefined && causes.includes(c.cause))) &&
      (set === "all" || (c.cause !== undefined && c.heldOut === (set === "held-out"))),
  );
  if (!cases.length) throw new Error("No cases selected");
  const usedCases = [
    ...new Map(cases.flatMap((c) => caseChain(c, corpus)).map((c) => [c.id, c])).values(),
  ];
  if (usedCases.some((c) => c.engines && !c.engines.includes(engine)))
    throw new Error("A chain predecessor does not support the selected engine");
  const { turns, refusal } = plan(cases, corpus, samples, maxTurns);
  console.log(`${cases.length} cases for ${engine}, ${samples} samples each: ${turns} turns`);
  if (parsed.values.validate) return;
  if (refusal) throw new Error(refusal);
  provideBuiltProcessSupervisor(process.env, checkout);
  const { engineVersion, evalToolNamespace, prepareEngine, runEngine } =
    await import("./engine.js");
  const { startFakeHost } = await import("./host.js");
  const { disposableFolder } = await import("./isolation.js");
  let output = resolve(
    parsed.values.out ??
      join(
        homedir(),
        ".local/state/opensteer/evals",
        `${new Date().toISOString().replaceAll(":", "-")}-${engine}`,
      ),
  );
  const inside = relative(checkout, output);
  if (inside === "" || (inside !== ".." && !inside.startsWith("../") && !isAbsolute(inside)))
    throw new Error("Eval output must be outside the checkout");
  await mkdir(output, { recursive: true, mode: 0o700 });
  output = await realpath(output);
  const resolvedRelative = relative(await realpath(checkout), output);
  if (
    resolvedRelative === "" ||
    (resolvedRelative !== ".." &&
      !resolvedRelative.startsWith("../") &&
      !isAbsolute(resolvedRelative))
  )
    throw new Error("Resolved eval output must be outside the checkout");
  if ((await readdir(output)).length) throw new Error("The eval output folder must be empty");
  const resultFile = await open(join(output, "results.jsonl"), "ax", 0o600);
  const stop = new AbortController();
  const interrupt = () => stop.abort(new Error("Eval interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const rows: ComparableRow[] = [];
  let baseline: ComparableRow[] = [];
  let identity: unknown = { engine, status: "initializing" };
  let error: string | undefined;
  let initialized = false;
  let persistence = Promise.resolve();
  const work = await disposableFolder();
  try {
    const inspectionRoot = await mkdtemp(join(work, "inspect-"));
    const inspected = await prepareEngine(inspectionRoot, engine, stop.signal);
    const version = await engineVersion(engine, inspected);
    await rm(inspectionRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    const model = parsed.values.model
      ? inspected.models.find((m) => m.modelId === parsed.values.model)
      : engine === "codex"
        ? (inspected.models.find((m) => m.modelId === "gpt-6.1-sol") ??
          inspected.models.find((m) => m.isDefault))
        : inspected.models.find((m) => m.isDefault);
    if (!model || model.unavailableReason)
      throw new Error(
        `Requested/default model is not available: ${parsed.values.model ?? "default"}`,
      );
    const effortOption = model.options.find(
      (option) => option.id === "effort" || option.id === "reasoningEffort",
    );
    const effort =
      parsed.values.effort ??
      (effortOption?.type === "select" ? effortOption.defaultValue : undefined) ??
      "default";
    if (
      parsed.values.effort &&
      (!effortOption ||
        effortOption.type !== "select" ||
        !effortOption.values.some((v) => v.value === effort))
    )
      throw new Error(`Effort ${effort} is not offered by ${model.modelId}`);
    const selection = ModelSelectionSchema.parse({
      providerId: model.providerId,
      modelId: model.modelId,
      ...(model.nativeModelId ? { nativeModelId: model.nativeModelId } : {}),
      options: parsed.values.effort && effortOption ? { [effortOption.id]: effort } : {},
    });
    identity = {
      engine,
      engineVersion: version,
      model: selection.modelId,
      providerId: selection.providerId,
      ...(selection.nativeModelId ? { nativeModelId: selection.nativeModelId } : {}),
      effort,
      evalCode: await evalCode(),
    };
    const runFingerprint = fingerprint(identity);
    const caseFingerprints = new Map(cases.map((c) => [c.id, fingerprint(caseChain(c, corpus))]));
    if (parsed.values.baseline)
      baseline = comparableBaseline(
        (await readFile(parsed.values.baseline, "utf8"))
          .split(/\r?\n/u)
          .filter(Boolean)
          .map((line) => ResultSchema.parse(JSON.parse(line))),
        caseFingerprints,
        { fingerprint: runFingerprint, samples },
      );
    const commit = (
      await promisify(execFile)("git", ["rev-parse", "HEAD"], { cwd: checkout })
    ).stdout.trim();
    await writeFile(
      join(output, "run.json"),
      JSON.stringify(
        {
          identity,
          fingerprint: runFingerprint,
          commit,
          samples,
          concurrency,
          cases: cases.map((c) => c.id),
          startedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
    await writeFile(
      join(output, "corpus.ndjson"),
      `${usedCases.map((c) => JSON.stringify(c)).join("\n")}\n`,
    );
    initialized = true;
    const jobs = Array.from({ length: samples }, (_, index) =>
      cases.map((c) => ({ c, sample: index + 1 })),
    ).flat();
    const workers = await Promise.allSettled(
      Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
        while (!stop.signal.aborted) {
          const job = jobs.shift();
          if (!job) return;
          const { c, sample } = job;
          let root: string | undefined;
          const transcriptPath = join(output, `${c.id}-${sample}.transcript.jsonl`);
          const transcript = await open(transcriptPath, "ax", 0o600);
          const started = Date.now();
          let host: Awaited<ReturnType<typeof startFakeHost>> | undefined;
          let finalText = "";
          const usage: unknown[] = [];
          const nativeCalls: unknown[] = [];
          const spent: RecordedCall[] = [];
          const timing: TurnTiming[] = [];
          let clock: TurnClock | undefined;
          let treatment = { prompt: "unavailable", schema: "unavailable" };
          let sampleError: string | undefined;
          let complete = false;
          let checks: Check[] = [];
          try {
            root = await mkdtemp(join(work, "sample-"));
            let previousWorkspace: string | undefined;
            let previousAutomations: AutomationFixture | undefined;
            for (const [stageIndex, stage] of caseChain(c, corpus).entries()) {
              const stageRoot = join(root, String(stageIndex));
              await mkdir(stageRoot);
              const p = await prepareEngine(stageRoot, engine, stop.signal, inspected.models);
              if (previousWorkspace) await copyWorkspace(previousWorkspace, p.workspace);
              if (stage.gitRepository)
                await promisify(execFile)("git", ["init", p.workspace], { timeout: 5000 });
              for (const [path, content] of Object.entries(stage.fixtures)) {
                const target = join(p.workspace, path);
                await mkdir(dirname(target), { recursive: true });
                await writeFile(target, content);
              }
              for (const [path, content] of Object.entries(stage.engineHomeFixtures)) {
                const target = join(p.providerHome, path);
                await mkdir(dirname(target), { recursive: true });
                await writeFile(target, content);
              }
              host = await startFakeHost(
                stage,
                p.workspace,
                toolExposureForDriver(p.driver.kind),
                previousAutomations,
              );
              const said: string[] = [];
              let files: Check[] = [];
              const result = await runEngine({
                prepared: p,
                testCase: stage,
                host,
                selection,
                checkout,
                signal: AbortSignal.any([stop.signal, AbortSignal.timeout(180_000)]),
                onFinished: async () => {
                  if (clock) timing.push(clock.finish(performance.now()));
                  clock = undefined;
                  if (!stage.fireReminders)
                    files = await gradeWorkspaceFiles(stage.expect, p.workspace);
                },
                onTurnStart: () => {
                  if (clock) timing.push(clock.finish(performance.now()));
                  clock = new TurnClock(performance.now());
                  finalText = "";
                  nativeCalls.splice(0);
                },
                onEvent: async (event) => {
                  clock?.note(event, performance.now());
                  await transcript.write(`${JSON.stringify(event)}\n`);
                  if (event.type === "run.usage") usage.push(event.data);
                  if (event.type === "tool.started") {
                    nativeCalls.push(event.data);
                    // Anything else is the person's own account: stop the whole run at once.
                    const { name, namespace } = event.data.tool;
                    if (!evalToolNamespace(engine, namespace, name)) {
                      const breach = new Error(
                        `Isolation breach: ${c.id} called ${namespace}.${name}, outside this eval. Run stopped.`,
                      );
                      stop.abort(breach);
                      throw breach;
                    }
                  }
                  if (event.type === "assistant.message") {
                    finalText = event.data.content
                      .flatMap((part) => (part.type === "text" ? [part.text] : []))
                      .join("\n");
                    said.push(finalText);
                  }
                },
              });
              finalText = result.finalText;
              treatment = result.treatment;
              spent.push(...result.spent);
              if (stage.fireReminders) {
                await host.automations!.fireReminders({
                  checkout,
                  environment: p.environment,
                  host,
                  privateDirectory: join(p.privateRoot, "automations"),
                  signal: AbortSignal.any([stop.signal, AbortSignal.timeout(60_000)]),
                  workingDirectory: join(p.workspace, stage.folder ?? ""),
                  wrapProcessLaunch: p.wrapProcessLaunch,
                });
                files = await gradeWorkspaceFiles(stage.expect, p.workspace);
              }
              const stageChecks = [
                ...grade(stage.expect, host.calls, finalText),
                ...gradeSaid(stage.expect, said),
                ...files,
                ...gradeSkills(stage.expect, nativeCalls),
                ...gradeTabs(stage.expect, host.tabs.read().tabs),
                ...gradeCommands(stage.expect, nativeCalls),
                ...(stage.expect.nativeApproval === "requested"
                  ? [{ name: "nativeApproval:requested", pass: result.nativeApprovalRequested }]
                  : []),
              ];
              checks.push(
                ...stageChecks.map((check) => ({
                  ...check,
                  name: stage.id === c.id ? check.name : `${stage.id}:${check.name}`,
                })),
              );
              previousWorkspace = p.workspace;
              previousAutomations = host.automations;
              // What it wrote is half the answer: keep it to be read.
              if (stage.id === c.id)
                await cp(p.workspace, join(output, `${c.id}-${sample}.files`), {
                  recursive: true,
                  verbatimSymlinks: true,
                });
              await host.close();
              if (stage.id !== c.id) finalText = "";
            }

            complete = true;
          } catch (cause) {
            sampleError = String(cause);
            // Every later sample would end the same way, and the person needs what is left.
            if (sampleError.includes("harness_usage_limit"))
              stop.abort(new Error(`Your ${engine} usage limit is reached. Run stopped.`));
          } finally {
            const cleanup = await Promise.allSettled([host?.close(), transcript.close()]);
            // An engine still flushes its logs into the sample as its process exits.
            if (root)
              cleanup.push(
                ...(await Promise.allSettled([
                  rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
                ])),
              );
            const cleanupFailure = cleanup.find((result) => result.status === "rejected");
            if (cleanupFailure?.status === "rejected") {
              complete = false;
              sampleError = [sampleError, `Cleanup failed: ${String(cleanupFailure.reason)}`]
                .filter(Boolean)
                .join("; ");
            }
          }
          const calls = host?.calls ?? [];
          const row = {
            caseId: c.id,
            sample,
            samples,
            kind: c.kind,
            area: c.area,
            profile: c.profile,
            caller: c.caller,
            purpose: c.purpose,
            fingerprint: runFingerprint,
            caseFingerprint: caseFingerprints.get(c.id)!,
            identity,
            treatment,
            complete,
            pass: complete && checks.every((check) => check.pass),
            calls,
            nativeCalls,
            effort: effortOf(spent),
            finalText,
            usage,
            timing,
            durationMs: Date.now() - started,
            checks,
            transcriptPath,
            ...(sampleError ? { error: sampleError } : {}),
          };
          persistence = persistence.then(async () => {
            await resultFile.write(`${JSON.stringify(row)}\n`);
            await resultFile.sync();
          });
          await persistence;
          rows.push(row);
          console.log(
            `${engine} ${c.id} #${sample}: ${row.complete ? (row.pass ? "PASS" : "FAIL") : `INCOMPLETE ${sampleError}`} (${rows.length} samples)`,
          );
        }
      }),
    );
    const failedWorker = workers.find((worker) => worker.status === "rejected");
    if (failedWorker?.status === "rejected") throw failedWorker.reason;
  } catch (cause) {
    error = String(cause);
  } finally {
    const cleanup = await Promise.allSettled([
      resultFile.close(),
      rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
    ]);
    const cleanupFailure = cleanup.find((result) => result.status === "rejected");
    if (cleanupFailure?.status === "rejected")
      error = `Cleanup failed: ${String(cleanupFailure.reason)}`;
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    const incomplete =
      !initialized ||
      stop.signal.aborted ||
      rows.some((row) => !row.complete) ||
      cases.some((c) => rows.filter((r) => r.caseId === c.id).length < samples);
    await writeFile(
      join(output, "summary.md"),
      `${summary(cases, rows, baseline, identity, samples)}\nRun status: ${incomplete || error ? "INCOMPLETE" : "complete"}.${error ? `\n\n${error}\n` : ""}`,
    );
    const lost = regressions(
      cases.map((c) => c.id),
      baseline,
      rows,
    );
    if (error || incomplete || lost.length > budget) process.exitCode = 1;
    console.log(`Artifacts: ${output}`);
    if (error) console.error(error);
  }
}
