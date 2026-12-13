import { createId } from "@opensteer/core";
import type { CallbackInput } from "@opensteer/plugin-host/protocol";
import { expect, it, vi } from "vitest";
import { recordHostReport } from "./host-reports.js";

const owner = createId("user");
const build = "a".repeat(64);
function message(): CallbackInput<"/report"> {
  return {
    plugin: "plugin",
    build,
    source: "call",
    invocation: "inv",
    report: {
      nextWakeAt: 2000,
      pagesChanged: true,
      status: { failure: null, parked: [], build },
      batch: {
        logs: [],
        spans: [],
        runs: [
          {
            run: { kind: "scheduled", job: "tick", slot: "slot" },
            status: "completed",
            time: 1000,
          },
          {
            run: { kind: "workflow", workflow: "sync", executionId: "exec" },
            time: 1100,
            status: "sleeping",
            wakeAt: 2000,
            payload: { a: 1 },
            forUser: "u",
          },
        ],
      },
      events: [{ name: "event", seq: 2, id: "e", member: null, occurredAt: 1010, data: {} }],
    },
  };
}
function setup() {
  const notices = { dataChanged: vi.fn(), pluginChanged: vi.fn() };
  const acceptReport = vi.fn(async (): Promise<typeof owner | undefined> => owner);
  return {
    notices,
    acceptReport,
    record: (input: CallbackInput<"/report">) => recordHostReport({ acceptReport }, notices, input),
  };
}

it("records the active build's next wake and all run updates before acknowledging a call", async () => {
  const { record, notices, acceptReport } = setup();
  expect(await record(message())).toBe(true);
  expect(acceptReport).toHaveBeenCalledWith(
    "plugin",
    build,
    { nextWakeAt: new Date(2000), failure: null, parked: [] },
    [
      expect.objectContaining({
        kind: "scheduled",
        name: "tick",
        runKey: "slot",
        time: new Date(1000),
        status: "completed",
      }),
      expect.objectContaining({
        kind: "workflow",
        name: "sync",
        runKey: "exec",
        time: new Date(1100),
        status: "sleeping",
        wakeAt: new Date(2000),
        payload: { a: 1 },
        forUser: "u",
      }),
    ],
    true,
  );
  expect(notices.dataChanged).toHaveBeenCalledWith(owner, "plugin");
  expect(notices.pluginChanged).toHaveBeenCalledWith(owner, {
    pluginIds: ["plugin"],
    categories: ["scheduledRuns", "schedules", "workflowRuns"],
  });
});

it("records failure and parked status even without a batch or a next wake", async () => {
  const { record, acceptReport, notices } = setup();
  const input = message();
  input.report.batch = null;
  input.report.nextWakeAt = null;
  const failure = { reason: "start-failed" as const, message: "bad", at: 1200, settings: [] };
  const parked = [{ kind: "workflow" as const, name: "sync", runs: 1 }];
  input.report.status = { build, failure, parked };
  await record(input);
  expect(acceptReport).toHaveBeenCalledWith(
    "plugin",
    build,
    { failure, parked, nextWakeAt: null },
    [],
    true,
  );
  expect(notices.pluginChanged).toHaveBeenCalledWith(owner, { pluginIds: ["plugin"] });
});

it("uses the same run identities and times on redelivery", async () => {
  const { record, acceptReport } = setup();
  await record(message());
  await record(message());
  expect(acceptReport.mock.calls[1]).toEqual(acceptReport.mock.calls[0]);
});

it("ignores a replaced build and propagates a persistence failure before acknowledgement", async () => {
  const { record, acceptReport, notices } = setup();
  acceptReport.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("write failed"));
  expect(await record(message())).toBe(false);
  await expect(record(message())).rejects.toThrow("write failed");
  expect(notices.dataChanged).not.toHaveBeenCalled();
  expect(notices.pluginChanged).not.toHaveBeenCalled();
});
