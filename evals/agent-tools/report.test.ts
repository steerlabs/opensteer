import { expect, it } from "vitest";
import { parseCases } from "./cases.js";
import {
  caseOutcome,
  comparableBaseline,
  regressions,
  score,
  scoreLine,
  summary,
  type ComparableRow,
} from "./report.js";

const row = (patch: Partial<ComparableRow> = {}): ComparableRow => ({
  caseId: "one",
  samples: 1,
  sample: 1,
  pass: true,
  complete: true,
  fingerprint: "engine",
  caseFingerprint: "case",
  treatment: { prompt: "old", schema: "old" },
  ...patch,
});
const cases = new Map([["one", "case"]]);
const run = { fingerprint: "engine", samples: 1 };
/** `n` samples of a case, the first `passed` of them passing. */
const samplesOf = (caseId: string, passed: number, n: number) =>
  Array.from({ length: n }, (_, index) =>
    row({ caseId, samples: n, sample: index + 1, pass: index < passed }),
  );

it("compares only the same engine, eval code, case and number of samples", () => {
  expect(comparableBaseline([row(), row({ caseId: "other" })], cases, run)).toEqual([row()]);
  for (const [rows, reason] of [
    [[row({ fingerprint: "another" })], /fingerprint/],
    [[row({ caseFingerprint: "edited" })], /another version/],
    [[row({ samples: 3 })], /number of samples/],
    [[], /missing/],
    [[row({ complete: false })], /incomplete/],
    [[row(), row()], /incomplete/],
  ] as const)
    expect(() => comparableBaseline(rows, cases, run)).toThrow(reason);
});

it("calls a case regressed when most samples passed before and most fail now", () => {
  const old = samplesOf("one", 2, 3);
  expect(regressions(["one"], old, samplesOf("one", 1, 3))).toEqual(["one"]);
  expect(regressions(["one"], old, samplesOf("one", 2, 3))).toEqual([]);
  expect(regressions(["one"], samplesOf("one", 1, 3), samplesOf("one", 0, 3))).toEqual([]);
});

it("counts each case once and gives no score while one is incomplete", () => {
  const rows = [...samplesOf("one", 3, 3), ...samplesOf("two", 0, 3)];
  expect(score(["one", "two"], rows)?.mean).toBe(0.5);
  expect(score(["one"], samplesOf("one", 3, 3))?.error).toBeGreaterThan(0.1);
  for (const broken of [rows.slice(1), [...rows.slice(1), row({ samples: 3, complete: false })]]) {
    expect(caseOutcome(broken.filter(({ caseId }) => caseId === "one"))).toBe("incomplete");
    expect(score(["one", "two"], broken)).toBeUndefined();
    expect(scoreLine(["one", "two"], broken, rows)).toBe("incomplete");
  }
});

it("reports failures and guards by cause, with what a sample spent", () => {
  const list = parseCases(
    JSON.stringify(
      ["bad", "guard"].map((kind) => ({
        id: kind,
        area: "report",
        kind,
        cause: "lost-search",
        profile: "task",
        source: { note: "control" },
        turns: ["hello"],
        expect: {},
      })),
    ),
  );
  const rows = [
    row({ caseId: "bad", pass: false, effort: { calls: 4, failed: 2 } }),
    row({ caseId: "guard", effort: { calls: 2, failed: 0 } }),
  ];
  const text = summary(list, rows, rows, {}, 3);
  expect(text).toContain("| lost-search | 0.0% ±");
  expect(text).toContain("3.0 / 1.0 (was 3.0 / 1.0)");
  expect(text).toContain("Regressions: none.");
  expect(summary(list, rows, [], {}, 3)).toContain("Regressions: not compared.");
});
