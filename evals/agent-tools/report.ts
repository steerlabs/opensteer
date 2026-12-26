import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type { EvalCase } from "./cases.js";
import { majority } from "./grader.js";
import { timingLines, TurnTimingSchema } from "./timing.js";

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
export const ResultSchema = z.object({
  /** How many samples of each case the run was to make. */
  samples: z.number().int().positive(),
  caseId: z.string(),
  sample: z.number().int().positive(),
  pass: z.boolean(),
  complete: z.boolean(),
  /** Engine, version, model, effort and this eval's own code. */
  fingerprint: z.string(),
  /** The case as it ran, with those it continues. */
  caseFingerprint: z.string(),
  treatment: z.strictObject({ prompt: z.string(), schema: z.string() }),
  /** Opensteer calls and browser programs, and how many of them got the agent nothing. */
  effort: z.object({ calls: z.number(), failed: z.number() }).optional(),
  timing: z.array(TurnTimingSchema).optional(),
});
export type ComparableRow = z.infer<typeof ResultSchema>;

export function caseOutcome(rows: readonly ComparableRow[]): "pass" | "fail" | "incomplete" {
  const samples = [...rows].sort((a, b) => a.sample - b.sample);
  const expected = samples[0]?.samples;
  if (
    samples.length !== expected ||
    samples.some(
      (row, index) => !row.complete || row.sample !== index + 1 || row.samples !== expected,
    )
  )
    return "incomplete";
  return majority(samples.map((row) => row.pass)) ? "pass" : "fail";
}

/** The baseline's rows of the cases that ran now, or why the two cannot be compared. */
export function comparableBaseline(
  baseline: readonly ComparableRow[],
  /** The cases of this run, each with its fingerprint. */
  cases: ReadonlyMap<string, string>,
  expected: { readonly fingerprint: string; readonly samples: number },
): ComparableRow[] {
  const rows = baseline.filter((row) => cases.has(row.caseId));
  if (rows.some((row) => row.fingerprint !== expected.fingerprint))
    throw new Error("Baseline fingerprint differs (engine, version, model, effort or eval code)");
  for (const [id, caseFingerprint] of cases) {
    const samples = rows.filter((row) => row.caseId === id);
    if (!samples.length) throw new Error(`Baseline missing case: ${id}`);
    if (samples.some((row) => row.caseFingerprint !== caseFingerprint))
      throw new Error(`Baseline ran another version of case ${id}`);
    if (samples.some((row) => row.samples !== expected.samples))
      throw new Error(`Baseline has another number of samples of ${id}`);
    if (caseOutcome(samples) === "incomplete") throw new Error(`Baseline incomplete: ${id}`);
  }
  return rows;
}

/** Cases most samples passed before and most fail now. */
export function regressions(
  ids: readonly string[],
  baseline: readonly ComparableRow[],
  current: readonly ComparableRow[],
): string[] {
  const outcome = (rows: readonly ComparableRow[], id: string) =>
    caseOutcome(rows.filter((row) => row.caseId === id));
  return ids.filter((id) => outcome(baseline, id) === "pass" && outcome(current, id) === "fail");
}

/**
 * The mean of the cases' pass rates, so every case counts once, and the standard error that
 * sampling leaves in it. Undefined while a case is incomplete: a mean of the rest is of another
 * set. Each case's spread is read one pass and one failure towards the middle, because three
 * equal samples do not prove that a fourth would be equal; it errs on the side of a wide spread.
 */
export function score(
  ids: readonly string[],
  rows: readonly ComparableRow[],
): { readonly mean: number; readonly error: number } | undefined {
  const cases: { rate: number; variance: number }[] = [];
  for (const id of ids) {
    const samples = rows.filter((row) => row.caseId === id);
    if (caseOutcome(samples) === "incomplete") return undefined;
    const passed = samples.filter((row) => row.pass).length;
    const spread = (passed + 1) / (samples.length + 2);
    cases.push({
      rate: passed / samples.length,
      variance: (spread * (1 - spread)) / samples.length,
    });
  }
  if (!cases.length) return undefined;
  const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
  return {
    mean: sum(cases.map(({ rate }) => rate)) / cases.length,
    error: Math.sqrt(sum(cases.map(({ variance }) => variance))) / cases.length,
  };
}
const percent = (value: number) => (value * 100).toFixed(1);

/** `62.5% ± 4.1`, and with a baseline what changed and the spread of that change. */
export function scoreLine(
  ids: readonly string[],
  rows: readonly ComparableRow[],
  baseline: readonly ComparableRow[],
): string {
  const now = score(ids, rows);
  if (!now) return "incomplete";
  const line = `${percent(now.mean)}% ± ${percent(now.error)}`;
  const old = score(ids, baseline);
  return old
    ? `${line} (was ${percent(old.mean)}%, change ${percent(now.mean - old.mean)} ± ${percent(Math.hypot(now.error, old.error))})`
    : line;
}

/** Mean calls and failed calls a sample: what a passing agent still wastes shows here. */
function effortLine(
  ids: readonly string[],
  rows: readonly ComparableRow[],
  baseline: readonly ComparableRow[],
): string {
  const mean = (from: readonly ComparableRow[]) => {
    // A sample that ran out of time would leave the rest looking cheap.
    if (!score(ids, from)) return undefined;
    const efforts = from.flatMap((row) =>
      ids.includes(row.caseId) && row.complete && row.effort ? [row.effort] : [],
    );
    const of = (key: "calls" | "failed") =>
      (efforts.reduce((sum, effort) => sum + effort[key], 0) / efforts.length).toFixed(1);
    return efforts.length ? `${of("calls")} / ${of("failed")}` : undefined;
  };
  const [now, old] = [mean(rows), mean(baseline)];
  return `${now ?? "—"}${old ? ` (was ${old})` : ""}`;
}

/** One row per cause: failures to cure, and the guards against curing them too hard. */
function causeLines(
  cases: readonly EvalCase[],
  rows: readonly ComparableRow[],
  baseline: readonly ComparableRow[],
): string[] {
  const causes = [...new Set(cases.flatMap((c) => c.cause ?? []))].sort();
  if (!causes.length) return [];
  return [
    "",
    "| Cause | Failures | Guards | Calls / failed calls a sample |",
    "| --- | --- | --- | --- |",
    ...causes.map((cause) => {
      const of = (kind?: EvalCase["kind"]) =>
        cases.filter((c) => c.cause === cause && (!kind || c.kind === kind)).map((c) => c.id);
      const cell = (ids: string[]) => (ids.length ? scoreLine(ids, rows, baseline) : "—");
      return `| ${cause} | ${cell(of("bad"))} | ${cell(of("guard"))} | ${effortLine(of(), rows, baseline)} |`;
    }),
  ];
}

export function summary(
  cases: readonly EvalCase[],
  rows: readonly ComparableRow[],
  /** Only one `comparableBaseline` accepted. */
  baseline: readonly ComparableRow[],
  identity: unknown,
  /** How many samples each case was to have. */
  samples: number,
): string {
  const ids = cases.map((c) => c.id);
  const outcomes = new Map(ids.map((id) => [id, caseOutcome(rows.filter((r) => r.caseId === id))]));
  const lines = [
    "# Agent tool-use evaluation",
    "",
    `Identity: \`${JSON.stringify(identity)}\``,
    "",
    `Completed samples: ${rows.filter((row) => row.complete).length}/${cases.length * samples}. Case majority passes: ${[...outcomes.values()].filter((outcome) => outcome === "pass").length}/${cases.length}.`,
    "",
    `Regressions: ${baseline.length ? regressions(ids, baseline, rows).join(", ") || "none" : "not compared"}.`,
    "",
    `**Score: ${scoreLine(ids, rows, baseline)}** (mean of the cases' pass rates, ± one standard error)`,
    ...causeLines(cases, rows, baseline),
    "",
    "| Group | Outcome | Samples passed | Score |",
    "| --- | --- | ---: | ---: |",
  ];
  const groups = new Map<string, readonly string[]>([
    ...cases.map((c) => [`case:${c.id}`, [c.id]] as const),
    ...[...new Set(cases.map((c) => c.kind))].map(
      (kind) => [`kind:${kind}`, cases.filter((c) => c.kind === kind).map((c) => c.id)] as const,
    ),
    ...[...new Set(cases.map((c) => c.area))].map(
      (area) => [`area:${area}`, cases.filter((c) => c.area === area).map((c) => c.id)] as const,
    ),
  ]);
  for (const [name, members] of groups) {
    const group = rows.filter((row) => members.includes(row.caseId));
    const outcome = name.startsWith("case:")
      ? outcomes.get(members[0]!)
      : members.some((id) => outcomes.get(id) === "incomplete")
        ? "incomplete"
        : "complete";
    lines.push(
      `| ${name} | ${outcome} | ${group.filter((r) => r.complete && r.pass).length}/${members.length * samples} | ${scoreLine(members, rows, baseline)} |`,
    );
  }
  return `${[...lines, ...timingLines(rows)].join("\n")}\n`;
}
