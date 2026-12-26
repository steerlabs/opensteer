import { tab_open } from "@opensteer/agent-tools/tools";
import { createId } from "@opensteer/core";
import { expect, it } from "vitest";
import { tabOpenResult } from "./tabs.js";

it("retains immediate and approved completion without tab details", () => {
  const requestId = createId("request");
  for (const receipt of [
    { status: "done", result: undefined },
    { status: "answered", requestId, outcome: { status: "done" } },
  ] as const) {
    const result = tab_open.output.parse(tabOpenResult(receipt));
    expect(result).toMatchObject({ status: "done", next: expect.stringContaining("tab_list") });
    if (receipt.status === "answered") expect(result.requestId).toBe(requestId);
  }
});
it("gives its hint with a page that opens, now or once approved, and with no other answer", () => {
  const requestId = createId("request");
  const next = (receipt: object, hint?: string) =>
    (tabOpenResult(receipt as Parameters<typeof tabOpenResult>[0], hint) as { next?: string }).next;
  const tab = { tabId: "one" };
  const pending = { status: "pending", requestId, next: "Wait for the person." };
  expect(next({ status: "done", result: { tab } }, "Mind this.")).toBe("Mind this.");
  expect(next({ status: "done", result: { tab } })).toBeUndefined();
  expect(next(pending, "Mind this.")).toBe("Wait for the person. Mind this.");
  expect(next(pending)).toBe("Wait for the person.");
  expect(next({ status: "declined", requestId }, "Mind this.")).toBeUndefined();
});
it("keeps safe command outcomes and drops unprojected failure details", () => {
  const requestId = createId("request");
  const result = tabOpenResult({
    status: "answered",
    requestId,
    outcome: {
      status: "failed",
      code: "conflict",
      message: "At capacity.",
      result: { private: "withheld" },
    },
  });
  expect(tab_open.output.parse(result)).toEqual({
    status: "failed",
    requestId,
    code: "conflict",
    message: "At capacity.",
  });
  expect(tabOpenResult({ status: "declined", requestId })).toEqual({
    status: "declined",
    requestId,
  });
});
