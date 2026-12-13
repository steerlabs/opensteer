import { createId } from "@opensteer/core";
import type { RunnerIdentity } from "@opensteer/orchestration";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginServiceState } from "./plugin-service.js";
import { PluginStopCoordinator } from "./plugin-stop-coordinator.js";

const stoppedAt = "2026-11-22T09:00:00.000Z";
const laterStoppedAt = "2026-11-22T09:05:00.000Z";

function runnerIdentity(
  runnerId: RunnerIdentity["runnerId"],
  agentsStoppedSince: string | null | undefined,
  generation = 1,
): RunnerIdentity {
  return {
    runnerId,
    runnerKind: "main",
    connectionGeneration: generation,
    agentsStoppedSince,
  } as unknown as RunnerIdentity;
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("does zero work on non-stopped Runner registration", async () => {
  const runnerId = createId("runner");
  const agentWork = vi.fn(async () => true);
  const stopAgentWork = vi.fn(async () => true);
  const hasUnfinishedWorkflows = vi.fn(async () => false);
  const coordinator = new PluginStopCoordinator({
    pluginService: () => ({ state: () => ({ status: "idle", generation: 0 }), agentWork }),
    pluginExecutions: () => ({ stopAgentWork }),
    hasUnfinishedWorkflows,
    isCurrent: () => true,
    log: { warn: vi.fn() },
  });

  coordinator.onHostingRunnerRegistered(runnerIdentity(runnerId, null));
  coordinator.onHostingRunnerRegistered(runnerIdentity(runnerId, undefined));
  await vi.runAllTimersAsync();

  expect(agentWork).not.toHaveBeenCalled();
  expect(stopAgentWork).not.toHaveBeenCalled();
  expect(hasUnfinishedWorkflows).not.toHaveBeenCalled();
  expect(coordinator.proofFor(runnerId, false)).toBeUndefined();
});

it("proves stopped without cold-starting an idle plugin engine when no workflows are unfinished", async () => {
  const runnerId = createId("runner");
  const agentWork = vi.fn(async () => true);
  const stopAgentWork = vi.fn(async () => true);
  const hasUnfinishedWorkflows = vi.fn(async () => false);
  const log = { warn: vi.fn() };
  const coordinator = new PluginStopCoordinator({
    pluginService: () => ({ state: () => ({ status: "idle", generation: 0 }), agentWork }),
    pluginExecutions: () => ({ stopAgentWork }),
    hasUnfinishedWorkflows,
    isCurrent: () => true,
    log,
  });

  coordinator.onHostingRunnerRegistered(runnerIdentity(runnerId, stoppedAt));
  await vi.advanceTimersByTimeAsync(0);

  expect(agentWork).not.toHaveBeenCalled();
  expect(stopAgentWork).toHaveBeenCalledOnce();
  expect(hasUnfinishedWorkflows).toHaveBeenCalledOnce();
  expect(coordinator.proofFor(runnerId, true)).toBe(stoppedAt);
  expect(coordinator.proofFor(runnerId, false)).toBeUndefined();
  expect(log.warn).not.toHaveBeenCalled();
});

it("does not prove via idle fast path if the plugin engine starts mid-check", async () => {
  const runnerId = createId("runner");
  let status: PluginServiceState["status"] = "idle";
  const agentWork = vi.fn(async () => true);
  const stopAgentWork = vi.fn(async () => {
    status = "starting";
    return true;
  });
  const coordinator = new PluginStopCoordinator({
    pluginService: () => ({ state: () => ({ status, generation: 1 }), agentWork }),
    pluginExecutions: () => ({ stopAgentWork }),
    hasUnfinishedWorkflows: async () => false,
    isCurrent: () => true,
    log: { warn: vi.fn() },
  });

  coordinator.onHostingRunnerRegistered(runnerIdentity(runnerId, stoppedAt));
  await vi.advanceTimersByTimeAsync(0);

  expect(agentWork).toHaveBeenCalledOnce();
  expect(agentWork).toHaveBeenCalledWith(
    { stopped: true },
    { caller: "personal", mode: "automatic" },
    expect.any(AbortSignal),
  );
  expect(coordinator.proofFor(runnerId, true)).toBe(stoppedAt);
});

it("retries with backoff and logs what was missing when agentWork fails or workflows are unfinished", async () => {
  const runnerId = createId("runner");
  let attempt = 0;
  const agentWork = vi.fn(async () => {
    attempt += 1;
    if (attempt === 1) throw new Error("engine still starting");
    return true;
  });
  let workflowChecks = 0;
  const hasUnfinishedWorkflows = vi.fn(async () => {
    workflowChecks += 1;
    return workflowChecks < 3;
  });
  const stopAgentWork = vi.fn(async () => true);
  const log = { warn: vi.fn() };
  const coordinator = new PluginStopCoordinator({
    pluginService: () => ({ state: () => ({ status: "starting", generation: 1 }), agentWork }),
    pluginExecutions: () => ({ stopAgentWork }),
    hasUnfinishedWorkflows,
    isCurrent: () => true,
    log,
    initialRetryMs: 500,
    maxRetryMs: 2_000,
  });

  coordinator.onHostingRunnerRegistered(runnerIdentity(runnerId, stoppedAt));
  // Attempt 1: agentWork rejects and workflow is unfinished -> logged, no proof.
  await vi.advanceTimersByTimeAsync(0);
  expect(coordinator.proofFor(runnerId, true)).toBeUndefined();
  expect(log.warn).toHaveBeenCalledWith(
    expect.objectContaining({
      attempt: 1,
      missing: {
        engine: "engine still starting",
        executions: "ok",
        workflows: "not-ok",
      },
      retryInMs: 500,
    }),
    "Plugin Stop proof incomplete; retrying",
  );

  // Attempt 2 after 500ms: agentWork succeeds, workflow still unfinished -> what is missing changed, so logged again.
  await vi.advanceTimersByTimeAsync(500);
  expect(coordinator.proofFor(runnerId, true)).toBeUndefined();
  expect(log.warn).toHaveBeenCalledWith(
    expect.objectContaining({
      attempt: 2,
      missing: {
        engine: "ok",
        executions: "ok",
        workflows: "not-ok",
      },
      retryInMs: 1_000,
    }),
    "Plugin Stop proof incomplete; retrying",
  );

  // Attempt 3 after 1000ms: all conditions hold in one attempt -> proven.
  await vi.advanceTimersByTimeAsync(1_000);
  expect(coordinator.proofFor(runnerId, true)).toBe(stoppedAt);
  expect(vi.getTimerCount()).toBe(0);
});

it("waits for exited engine process-tree cleanup before proving idle Stop", async () => {
  const runnerId = createId("runner");
  const cleanup = Promise.withResolvers<void>();
  const agentWork = vi.fn(async () => true);
  const waitForCleanup = vi.fn(() => cleanup.promise);
  const coordinator = new PluginStopCoordinator({
    pluginService: () => ({
      state: () => ({ status: "idle", generation: 1 }),
      agentWork,
      waitForCleanup,
    }),
    pluginExecutions: () => ({ stopAgentWork: async () => true }),
    hasUnfinishedWorkflows: async () => false,
    isCurrent: () => true,
    log: { warn: vi.fn() },
  });

  coordinator.onHostingRunnerRegistered(runnerIdentity(runnerId, stoppedAt));
  await vi.advanceTimersByTimeAsync(0);

  expect(waitForCleanup).toHaveBeenCalledOnce();
  expect(agentWork).not.toHaveBeenCalled();
  expect(coordinator.proofFor(runnerId, true)).toBeUndefined();

  cleanup.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(agentWork).not.toHaveBeenCalled();
  expect(coordinator.proofFor(runnerId, true)).toBe(stoppedAt);
});

it("throttles identical Stop warnings to at most once a minute, warning immediately when what is missing changes", async () => {
  const runnerId = createId("runner");
  let engineErr: string | null = "engine stuck";
  const agentWork = vi.fn(async () => {
    if (engineErr) throw new Error(engineErr);
    return true;
  });
  const hasUnfinishedWorkflows = vi.fn(async () => true);
  const log = { warn: vi.fn() };
  const coordinator = new PluginStopCoordinator({
    pluginService: () => ({ state: () => ({ status: "ready", generation: 1 }), agentWork }),
    pluginExecutions: () => ({ stopAgentWork: async () => true }),
    hasUnfinishedWorkflows,
    isCurrent: () => true,
    log,
    initialRetryMs: 5_000,
    maxRetryMs: 5_000,
  });

  coordinator.onHostingRunnerRegistered(runnerIdentity(runnerId, stoppedAt));
  // Attempt 1 (t=0): warns immediately.
  await vi.advanceTimersByTimeAsync(0);
  expect(log.warn).toHaveBeenCalledTimes(1);

  // Attempts at t=5s..55s have the same missing conditions -> suppressed.
  await vi.advanceTimersByTimeAsync(55_000);
  expect(agentWork.mock.calls.length).toBeGreaterThanOrEqual(10);
  expect(log.warn).toHaveBeenCalledTimes(1);

  // At t=60s: one minute has elapsed -> warns again.
  await vi.advanceTimersByTimeAsync(5_000);
  expect(log.warn).toHaveBeenCalledTimes(2);

  // At t=65s: what is missing changes (engine now ok, workflows still unfinished) -> warns immediately.
  engineErr = null;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(log.warn).toHaveBeenCalledTimes(3);
  expect(log.warn).toHaveBeenLastCalledWith(
    expect.objectContaining({
      missing: { engine: "ok", executions: "ok", workflows: "not-ok" },
    }),
    "Plugin Stop proof incomplete; retrying",
  );

  // Subsequent identical attempt at t=70s -> suppressed again.
  await vi.advanceTimersByTimeAsync(5_000);
  expect(log.warn).toHaveBeenCalledTimes(3);

  coordinator.close();
});

it("cancels pending retries and ignores late results on Resume, a newer Stop, or close", async () => {
  const runnerId = createId("runner");
  let current = runnerIdentity(runnerId, stoppedAt, 1);
  const firstCall = Promise.withResolvers<boolean>();
  const agentWork = vi.fn(async (input: { stopped: boolean }) =>
    input.stopped ? firstCall.promise : true,
  );
  const coordinator = new PluginStopCoordinator({
    pluginService: () => ({ state: () => ({ status: "ready", generation: 1 }), agentWork }),
    pluginExecutions: () => ({ stopAgentWork: async () => true }),
    hasUnfinishedWorkflows: async () => false,
    isCurrent: (identity) => identity.connectionGeneration === current.connectionGeneration,
    log: { warn: vi.fn() },
  });

  coordinator.onHostingRunnerRegistered(current);
  await vi.advanceTimersByTimeAsync(0);
  expect(coordinator.proofFor(runnerId, true)).toBeUndefined();

  // Resume supersedes the first Stop; a late resolution from the first Stop never sets proof.
  current = runnerIdentity(runnerId, null, 2);
  coordinator.onHostingRunnerRegistered(current);
  firstCall.resolve(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(coordinator.proofFor(runnerId, true)).toBeUndefined();

  // A new Stop whose attempt fails stops retrying immediately when closed.
  agentWork.mockRejectedValueOnce(new Error("temporary"));
  current = runnerIdentity(runnerId, laterStoppedAt, 3);
  coordinator.onHostingRunnerRegistered(current);
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(1);
  coordinator.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("withholds proof until host wakes have drained and resumes admission on the current runner", async () => {
  const runnerId = createId("runner");
  const drain = Promise.withResolvers<boolean>();
  const agentWork = vi.fn(async (stopped: boolean) => !stopped || drain.promise);
  const engine = vi.fn(async () => true);
  const coordinator = new PluginStopCoordinator({
    background: () => ({ agentWork }),
    pluginService: () => ({ state: () => ({ status: "idle", generation: 2 }), agentWork: engine }),
    pluginExecutions: () => ({ stopAgentWork: async () => true }),
    hasUnfinishedWorkflows: async () => false,
    isCurrent: () => true,
    log: { warn: vi.fn() },
  });
  coordinator.onHostingRunnerRegistered(runnerIdentity(runnerId, stoppedAt));
  await vi.advanceTimersByTimeAsync(0);
  expect(agentWork).toHaveBeenCalledWith(true, expect.any(AbortSignal));
  expect(coordinator.proofFor(runnerId, true)).toBeUndefined();
  drain.resolve(true);
  await coordinator.settled();
  expect(coordinator.proofFor(runnerId, true)).toBe(stoppedAt);
  expect(engine).not.toHaveBeenCalled();
  coordinator.onHostingRunnerRegistered(runnerIdentity(runnerId, null));
  await coordinator.settled();
  expect(agentWork).toHaveBeenLastCalledWith(false, expect.any(AbortSignal));
  expect(coordinator.proofFor(runnerId, true)).toBeUndefined();
  coordinator.close();
});

it("retries a missing host proof even when the engine is idle", async () => {
  const runnerId = createId("runner");
  const agentWork = vi.fn(async () => true).mockResolvedValueOnce(false);
  const log = { warn: vi.fn() };
  const coordinator = new PluginStopCoordinator({
    background: () => ({ agentWork }),
    pluginService: () => ({
      state: () => ({ status: "idle", generation: 0 }),
      agentWork: async () => true,
    }),
    pluginExecutions: () => ({ stopAgentWork: async () => true }),
    hasUnfinishedWorkflows: async () => false,
    isCurrent: () => true,
    log,
  });
  coordinator.onHostingRunnerRegistered(runnerIdentity(runnerId, stoppedAt));
  await coordinator.settled();
  expect(coordinator.proofFor(runnerId, true)).toBeUndefined();
  expect(log.warn.mock.calls[0]?.[0]).toMatchObject({ missing: { host: "not-ok" } });
  await vi.advanceTimersByTimeAsync(500);
  expect(agentWork).toHaveBeenCalledTimes(2);
  expect(coordinator.proofFor(runnerId, true)).toBe(stoppedAt);
  coordinator.close();
});
