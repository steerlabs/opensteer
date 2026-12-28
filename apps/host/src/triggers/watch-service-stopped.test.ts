import { createId, OpensteerError, type EnvironmentId } from "@opensteer/core";
import type { WatchActivationContext } from "@opensteer/database";
import type { RunnerIdentity } from "@opensteer/orchestration";
import {
  RunnerBootIdSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
  RunnerDescriptorSchema,
  runnerEnvironmentIds,
} from "@opensteer/protocol";
import { TriggerWatchActivationSchema } from "@opensteer/triggers";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { WatchService, type WatchServiceOptions } from "./watch-service.js";

function watchFixture(): {
  readonly context: WatchActivationContext;
  readonly identity: RunnerIdentity;
} {
  const runnerId = createId("runner");
  const environmentId: EnvironmentId = createId("environment");
  const userId = createId("user");
  const triggerId = createId("trigger");
  const revisionId = createId("triggerRevision");
  const context: WatchActivationContext = {
    activation: TriggerWatchActivationSchema.parse({
      anchorThreadId: createId("thread"),
      consecutiveFailures: 0,
      createdAt: new Date().toISOString(),
      createdBy: userId,
      desired: "active",
      environmentId,
      executionGeneration: 3,
      healthySince: null,
      id: createId("triggerWatchActivation"),
      lastError: null,
      lastExitCode: null,
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      observed: "running",
      restartCount: 0,
      revisionId,
      runnerBootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      runnerId,
      stderrTail: "",
      stdoutTail: "",
      triggerId,
      updatedAt: new Date().toISOString(),
    }),
    agentHome: { computerId: runnerId, path: "/tmp/watch-home" },
  };
  const descriptor = RunnerDescriptorSchema.parse({
    bootId: context.activation.runnerBootId,
    capabilities: ["filesystem", "agent-tools-plan-v1", "earlier-boots-contained-v1"],
    modules: {
      agents: {
        environmentIds: [environmentId],
        harnessDrivers: [],
      },
    },
    name: "Runner",
    runnerId: context.activation.runnerId,
    runnerKind: "main",
    runtimeVersion: "test",
  });
  const fence = {
    bootId: descriptor.bootId,
    connectionGeneration: 1,
    connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
    connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
    runnerId: descriptor.runnerId,
  };
  return {
    context,
    identity: {
      ...descriptor,
      ...fence,
      allowedModules: ["agents"],
      environmentIds: runnerEnvironmentIds(descriptor),
      personalRemoteAccessGeneration: null,
      fence,
    },
  };
}

describe("WatchService with stopped agents", () => {
  it("settles prior watches without dispatching watch.reconcile while agents are stopped, then resumes them", async () => {
    const fixture = watchFixture();
    let stopped = true;
    const onChanged = vi.fn();
    const onError = vi.fn();
    const reconcileWatches = vi.fn<WatchServiceOptions["runners"]["reconcileWatches"]>(async () => {
      if (stopped) {
        throw new OpensteerError({
          code: "conflict",
          message: "Agents are stopped on this computer. Resume them on this computer to continue.",
        });
      }
    });
    const reconcileWatchesForRunner = vi.fn<
      WatchServiceOptions["store"]["reconcileWatchesForRunner"]
    >(async (input) => {
      if (input.agentsStopped) {
        return {
          activations: [],
          reconcileGeneration: 1,
          stopped: true,
        };
      }
      return {
        activations: [fixture.context],
        reconcileGeneration: 2,
      };
    });
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const service = new WatchService({
      runnerStore: {
        getEnvironment: async () => ({ runnerId: fixture.identity.runnerId }) as never,
        runnerCapabilities: async () => ["automation-script-v1"],
      },
      browser: { hasBrowserProfiles: async () => false },
      controlTokens: { issue: () => ({ expiresAt, token: "control-token" }) },
      onChanged,
      onError,
      runners: {
        areAgentsStopped: () => stopped,
        // Keep identity.agentsStoppedSince unset so the service relies on runners.areAgentsStopped.
        identityForEnvironment: () => fixture.identity,
        reconcileWatches,
      },
      store: {
        assertActiveWatchBinding: async () => undefined,
        applyWatchStatus: async () => ({ activation: fixture.context.activation }),
        reconcileWatchesForRunner,
        watchEnvironmentForTrigger: async () => fixture.context.activation.environmentId,
        watchEnvironments: async () => [fixture.context.activation.environmentId],
      },
      watchBrowserTokens: { issue: () => ({ expiresAt, token: "browser-token" }) },
    });

    try {
      await service.reconcile(fixture.context.activation.environmentId);
      expect(reconcileWatchesForRunner).toHaveBeenCalledWith(
        expect.objectContaining({
          agentsStopped: true,
          earlierBootsContained: true,
          environmentId: fixture.context.activation.environmentId,
        }),
      );
      expect(reconcileWatches).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onChanged).toHaveBeenCalledOnce();

      stopped = false;
      await service.reconcile(fixture.context.activation.environmentId);
      expect(reconcileWatches).toHaveBeenCalledOnce();
      expect(reconcileWatches.mock.calls[0]?.[2]).toEqual([
        expect.objectContaining({ activationId: fixture.context.activation.id }),
      ]);
    } finally {
      await service.close();
    }
  });
});
