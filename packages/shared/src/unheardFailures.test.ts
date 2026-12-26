import { expect, it, vi } from "vitest";
import { outliveUnheardFailures } from "./unheardFailures.js";

/** What is reported of `error`, asked of the listener itself: a real one would fail this test run. */
function reported(error: unknown) {
  const before = process.listeners("unhandledRejection");
  const report = vi.fn();
  const stop = outliveUnheardFailures(report);
  const heard = process.listeners("unhandledRejection").find((one) => !before.includes(one))!;
  try {
    heard(error, Promise.resolve());
    return report.mock.calls;
  } finally {
    stop();
    expect(process.listeners("unhandledRejection")).toEqual(before);
  }
}

it("reports the name, code and place of a failure, and none of its words", () => {
  const error = Object.assign(new TypeError("token abc\n    at https://secret.example/abc"), {
    code: "ECONNRESET",
  });
  expect(reported(error)).toEqual([
    [{ name: "TypeError", code: "ECONNRESET", at: expect.arrayContaining([expect.any(String)]) }],
  ]);
  expect(JSON.stringify(reported(error))).not.toMatch(/abc|secret/u);
  expect(reported("the words of a rejection")).toEqual([[{ name: "string" }]]);
  expect(reported(Object.assign(new Error("x"), { name: "a b", code: 7, stack: 7 }))).toEqual([
    [{ name: "Error" }],
  ]);
});

it("goes on when even the report fails", () => {
  const hostile = Object.defineProperty(new Error("x"), "stack", {
    get: () => {
      throw new Error("no");
    },
  });
  expect(reported(hostile)).toEqual([]);
});
