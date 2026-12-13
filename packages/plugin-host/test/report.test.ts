import { expect, test } from "vitest";
import { boundedJson, checkedReport, checkedTelemetry } from "../src/worker/report.ts";

const build = "a".repeat(64);
const valid = {
  nextWakeAt: 123,
  pagesChanged: false,
  status: { failure: null, build, parked: [] },
  batch: null,
};
const check = (fields: Record<string, unknown>) => checkedReport({ ...valid, ...fields }, build);

test("validates report identity, wake time, counters and event pages before forwarding", () => {
  expect(check({})).toEqual(valid);
  for (const fields of [
    { status: { ...valid.status, build: "b".repeat(64) } },
    { status: { ...valid.status, parked: [{ kind: "workflow", name: "test", runs: -1 }] } },
    { nextWakeAt: Infinity },
    { nextWakeAt: -1 },
    { nextWakeAt: 8.65e15 },
    { pagesChanged: "yes" },
    { batch: { logs: [], spans: [{}] } },
    { eventsDropped: { count: 1.5, oldestAt: 3 } },
    {
      events: Array(101).fill({
        seq: 1,
        name: "change",
        occurredAt: 1,
        id: "id",
        data: {},
        member: null,
      }),
    },
  ])
    expect(() => check(fields)).toThrow();
});

test("rejects recursive, sparse, expanded or binary report fields", () => {
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  let shared: unknown = "x";
  for (let i = 0; i < 40; i++) shared = [shared, shared];
  const sparse: unknown[] = [];
  sparse.length = 2 ** 30;
  for (const value of [cyclic, shared, sparse, new Uint8Array(1), 123n])
    expect(() => boundedJson(value, 1024)).toThrow();
  expect(() =>
    check({ batch: { logs: [{ message: ["x".repeat(4 * 1024 * 1024)] }], spans: [] } }),
  ).toThrow(/limit/u);
});

test("clips status text and preserves only a byte-count preview of large workflow payloads", () => {
  const text = "é".repeat(2500);
  const failure = { reason: "start-failed", message: text, settings: [text], at: 1 };
  const parked = [{ kind: "workflow", name: text, runs: 1 }];
  const batch = {
    logs: [],
    spans: [],
    runs: [
      {
        run: { kind: "workflow", workflow: "wf", executionId: "id" },
        status: "running",
        time: 1,
        payload: text,
      },
    ],
  };
  const data = check({ status: { failure, parked, build }, batch });
  expect(data.status.failure?.message).toHaveLength(2000);
  expect(data.status.failure?.settings[0]).toHaveLength(2000);
  expect(data.status.parked[0]?.name).toHaveLength(2000);
  expect(data.batch?.runs?.[0]?.payload).toEqual({ truncated: true, bytes: 5002 });
  expect(checkedTelemetry(batch)).toEqual(data.batch);
});
