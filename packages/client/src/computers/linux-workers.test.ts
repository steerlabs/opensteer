import type { LinuxWorkspace } from "@opensteer/control-plane-protocol";
import { expect, it } from "vitest";
import { workerAccessView, workerConsent, workerSelectionSummary } from "./linux-workers.js";

const worker = {
  id: "89b40a6e-f558-4fe7-9244-038250911ad1",
  startedAt: "2028-07-12T16:00:00.000Z",
  state: "running",
} as const;
const workspace: LinuxWorkspace = {
  state: "running",
  revision: 1,
  alwaysOn: false,
  keys: [],
  workerLimit: 2,
  activeWorkers: 1,
  workerAccess: { revision: 3, limit: 2 },
  workers: [worker],
};

it("keeps the panel off unsupported computers and defaults to one worker for eight hours", () => {
  const idle = { ...workspace, activeWorkers: 0, workers: [] };
  expect(workerAccessView({ ...idle, workerAccess: undefined })).toBeUndefined();
  const off = { ...idle, workerAccess: { revision: 1, limit: 0 } };
  expect(workerAccessView(off)).toMatchObject({
    detail: expect.stringContaining("Off."),
    initial: { limit: 1, durationHours: 8 },
    canAllow: true,
    canStop: false,
  });
  expect(workerAccessView({ ...off, workerLimit: 0 })).toMatchObject({ canAllow: false });
  expect(workerAccessView({ ...off, workerLimit: 100 })?.limits).toHaveLength(64);
});

it("does not lower the approved limit during a pause and keeps stop available", () => {
  const paused = workerAccessView({ ...workspace, workerLimit: 0 })!;
  expect(paused.detail).toContain("Up to 2 at a time");
  expect(paused.detail).toContain("New workers are unavailable");
  expect(paused).toMatchObject({ canAllow: false, canStop: true, limits: [] });
  expect(paused.workers[0]?.notice).toContain(worker.id);
  expect(paused.workers[0]?.title).toBe("Worker 89b40a6e");
});

it("disambiguates short IDs and hides stale lists when the count changes", () => {
  const other = {
    ...worker,
    id: "89b40a6e-0255-4389-961f-3a29c1202d9f",
    state: "starting",
  } as const;
  const busy = { ...workspace, activeWorkers: 2 };
  expect(workerAccessView(busy)?.workers).toEqual([]);
  const view = workerAccessView({ ...busy, workers: [worker, other] })!;
  expect(view.workers.map(({ title }) => title)).toEqual([
    `Worker ${worker.id}`,
    `Worker ${other.id}`,
  ]);
  expect(view.workers[1]?.detail).toContain("Starting");
  expect(view.limits).toEqual([{ value: "2", label: "2" }]);
});

it("confirms the shared spending permission, contents and erasure with the chosen duration", () => {
  const consent = workerConsent({ limit: 2, durationHours: 1 });
  expect(consent).toContain("spending on up to 2 workers at a time for 1 hour");
  expect(consent).toContain("files and sign-ins");
  expect(consent).toContain("not isolated");
  expect(consent).toContain("erased when released");
  const unlimitedTime = { limit: 1, durationHours: null };
  expect(workerConsent(unlimitedTime)).toContain("one worker at a time until you turn workers off");
  expect(workerSelectionSummary(unlimitedTime)).toBe("Up to 1 at a time · Until I turn it off");
});
