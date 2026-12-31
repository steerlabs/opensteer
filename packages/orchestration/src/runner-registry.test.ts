import { randomUUID } from "node:crypto";
import {
  emptyDeviceFacts,
  HarnessIdSchema,
  ModelSelectionSchema,
  OpensteerError,
  ThreadAccessModeSchema,
  createId,
} from "@opensteer/core";
import {
  HostAppRequestSchema,
  HostPluginsSyncSchema,
  CorrelationIdSchema,
  HarnessInstanceCatalogSchema,
  RunnerCommandSchema,
  pluginServersCapability,
  pluginServersUpdateReason,
  messagePhaseCapability,
  releasedRunnerDeviceFactsCapability,
  runnerDeviceFactsCapability,
  runnerPowerStateCapability,
  pluginSyncCapability,
  runWorkingCapability,
  runPlacementCapability,
  type HarnessSourceDescriptor,
  type HostToRunnerMessage,
  type McpServer,
  type RunnerAuxiliaryTicketClaims,
  type RunnerCommand,
  type RunnerConnectionFence,
  type RunnerMachineFacts,
} from "@opensteer/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { describe, expect, it, vi } from "vitest";
import {
  RunnerRegistry,
  readyHarnessCatalogCacheTtlMs,
  runnerIdentityRevokedCloseCode,
  runnerIdentityRevokedMessage,
  unsettledHarnessCatalogCacheTtlMs,
  type RunnerDisconnectScope,
  type RunnerIdentity,
  type RunnerPeer,
  type RunnerRegistryHooks,
} from "./index.js";
const commitThrough: RunnerRegistryHooks["onEvent"] = async (_identity, event) => event.ordinal;

describe("Runner connection registry", () => {
  it("forwards Agent home instruction reports from the fenced environment", async () => {
    const onAgentInstructionsReport = vi.fn(async () => undefined);
    const registry = new RunnerRegistry({
      hooks: {
        authorize: async () => undefined,
        onEvent: commitThrough,
        onAgentInstructionsReport,
      },
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("instructions-report");
    try {
      await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), peer);
      const report = {
        ...fenceOf(peer),
        type: "runner.agent-instructions.report",
        environmentId,
        readSequence: 1,
        readAt: new Date().toISOString(),
        result: { status: "present", text: "# Home rules" },
      } as const;
      await expect(
        registry.handle(peer, { ...report, connectionGeneration: report.connectionGeneration + 1 }),
      ).rejects.toMatchObject({ code: "conflict" });
      await registry.handle(peer, { ...report, environmentId: createId("environment") });
      expect(onAgentInstructionsReport).not.toHaveBeenCalled();
      await registry.handle(peer, report);
      expect(onAgentInstructionsReport).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ runnerId, fence: fenceOf(peer) }),
        report,
      );
    } finally {
      await registry.close();
    }
  });

  it("sends fenced plugin sync and accepts requests only from capable agents Runners", async () => {
    const onPluginsSyncRequest = vi.fn();
    const registry = new RunnerRegistry({
      hooks: { authorize: async () => undefined, onEvent: commitThrough, onPluginsSyncRequest },
    });
    const runnerId = createId("runner");
    const identity = {
      ...hello(runnerId, createId("environment"), "boot-1"),
      capabilities: [pluginSyncCapability],
    };
    const peer = new MemoryRunnerPeer("plugin-sync");
    const other = new MemoryRunnerPeer("without-plugin-sync");
    const otherIdentity = hello(createId("runner"), createId("environment"), "boot-2");
    const payload = {
      manifestId: randomUUID(),
      versions: [{ pluginId: "plugin", name: "Plugin", digest: "a".repeat(64) }],
      token: "plugin-sync-token",
      tokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
    };
    try {
      await registerAttached(registry, identity, peer);
      await registerAttached(registry, otherIdentity, other);
      expect(registry.pluginSyncRunners()).toEqual([expect.objectContaining({ runnerId })]);
      await registry.sendPluginsSync(runnerId, payload);
      await registry.sendPluginsSync(otherIdentity.runnerId, payload);
      expect(peer.messages.at(-1)).toEqual({
        ...fenceOf(peer),
        ...payload,
        type: "host.plugins.sync",
        chunkIndex: 0,
        chunkCount: 1,
      });
      expect(other.messages.some((message) => message.type === "host.plugins.sync")).toBe(false);
      await registry.handle(other, { ...fenceOf(other), type: "runner.plugins.sync-request" });
      await expect(
        registry.handle(peer, {
          ...fenceOf(peer),
          connectionGeneration: identity.connectionGeneration + 1,
          type: "runner.plugins.sync-request",
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(onPluginsSyncRequest).not.toHaveBeenCalled();
      await registry.handle(peer, { ...fenceOf(peer), type: "runner.plugins.sync-request" });
      expect(onPluginsSyncRequest).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ runnerId }),
      );
    } finally {
      await registry.close();
    }
  });

  it("streams large plugin manifests in valid chunks and keeps later snapshots in order", async () => {
    const registry = new RunnerRegistry({
      hooks: { authorize: async () => undefined, onEvent: commitThrough },
    });
    const runnerId = createId("runner");
    const peer = new MemoryRunnerPeer("large-plugin-sync");
    const token = "plugin-sync-token";
    const tokenExpiresAt = new Date(Date.now() + 900_000).toISOString();
    const manifestId = randomUUID();
    const emptyManifestId = randomUUID();
    const versions = Array.from({ length: 130 }, (_, index) => ({
      pluginId: `plugin-${index}`,
      name: `Plugin ${index}`,
      digest: "a".repeat(64),
    }));
    try {
      await registerAttached(
        registry,
        {
          ...hello(runnerId, createId("environment"), `rbt_${randomUUID()}`),
          capabilities: [pluginSyncCapability],
        },
        peer,
      );
      await Promise.all([
        registry.sendPluginsSync(runnerId, { manifestId, token, tokenExpiresAt, versions }),
        registry.sendPluginsSync(runnerId, {
          manifestId: emptyManifestId,
          token,
          tokenExpiresAt,
          versions: [],
        }),
      ]);
      const chunks = peer.messages
        .filter((message) => message.type === "host.plugins.sync")
        .map((message) => HostPluginsSyncSchema.parse(message));
      expect(chunks).toEqual(
        [versions.slice(0, 128), versions.slice(128), []].map((chunk, index) => ({
          ...fenceOf(peer),
          type: "host.plugins.sync",
          manifestId: index < 2 ? manifestId : emptyManifestId,
          chunkIndex: index < 2 ? index : 0,
          chunkCount: index < 2 ? 2 : 1,
          token,
          tokenExpiresAt,
          versions: chunk,
        })),
      );
      expect(registry.isRunnerConnected(runnerId)).toBe(true);
      expect(peer.closed).toBeUndefined();
    } finally {
      await registry.close();
    }
  });

  it("relays browser exit messages only for the negotiated live connection", async () => {
    const onBrowserExit = vi.fn();
    const registry = new RunnerRegistry({
      hooks: { authorize: async () => undefined, onEvent: commitThrough, onBrowserExit },
    });
    const runnerId = createId("runner");
    const capable = new MemoryRunnerPeer("exit");
    const other = new MemoryRunnerPeer("plain");
    const plain = hello(createId("runner"), createId("environment"), "boot-2");
    try {
      await registerAttached(
        registry,
        {
          ...hello(runnerId, createId("environment"), "boot-1"),
          capabilities: ["browser-exit-v1"],
        },
        capable,
      );
      await registerAttached(registry, plain, other);
      expect(capable.messages).toContainEqual(
        expect.objectContaining({ type: "host.welcome", acceptsBrowserExit: true }),
      );
      expect(other.messages).not.toContainEqual(
        expect.objectContaining({ acceptsBrowserExit: true }),
      );
      const report = { op: "beat", sequence: 1, revision: 1, up: false } as const;
      const fence = fenceOf(capable);
      await registry.handle(other, { ...fenceOf(other), type: "runner.browser-exit", report });
      await expect(
        registry.handle(capable, {
          ...fence,
          type: "runner.browser-exit",
          report,
          connectionGeneration: fence.connectionGeneration + 1,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(onBrowserExit).not.toHaveBeenCalled();
      await registry.handle(capable, { ...fence, type: "runner.browser-exit", report });
      const identity = registry.identityForRunner(runnerId)!;
      expect(onBrowserExit).toHaveBeenCalledExactlyOnceWith(identity, report);
      const control = {
        op: "target",
        revision: 1,
        sequence: 1,
        target: { active: false },
      } as const;
      expect(
        await registry.sendBrowserExit(registry.identityForRunner(plain.runnerId)!, control),
      ).toBe(false);
      expect(await registry.sendBrowserExit(identity, control)).toBe(true);
      expect(capable.messages.at(-1)).toEqual({ ...fence, type: "host.browser-exit", control });
    } finally {
      await registry.close();
    }
  });

  it("announces sleep to connected work before the live socket leaves", async () => {
    const sleep = vi.fn();
    const registry = new RunnerRegistry({
      hooks: { authorize: async () => undefined, onEvent: commitThrough, onSleepAnnounced: sleep },
    });
    const runnerId = createId("runner");
    const peer = new MemoryRunnerPeer("sleeping");
    try {
      await registerAttached(
        registry,
        {
          ...hello(runnerId, createId("environment"), "boot-1"),
          capabilities: [runnerPowerStateCapability],
        },
        peer,
      );
      expect(registry.isRunnerSleeping(runnerId)).toBe(false);
      for (let i = 0; i < 2; i++)
        await registry.handle(peer, { ...fenceOf(peer), type: "runner.power.sleeping" });
      expect(registry.isRunnerConnected(runnerId)).toBe(true);
      expect(registry.isRunnerSleeping(runnerId)).toBe(true);
      expect(registry.isRunnerAsleep(runnerId)).toBe(false);
      expect(sleep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runnerId }));
    } finally {
      await registry.close();
    }
  });

  it("accepts background text only once from its live issuing connection and rejects foreign attempts", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: async () => undefined,
        onEvent: commitThrough,
      },
    });
    const environmentId = createId("environment");
    const identity = {
      ...hello(createId("runner"), environmentId, "boot-1"),
      capabilities: ["background-text-v1" as const],
    };
    const peer = new MemoryRunnerPeer("background");
    const foreign = new MemoryRunnerPeer("foreign");
    try {
      await registerAttached(registry, identity, peer);
      await registerAttached(
        registry,
        hello(createId("runner"), createId("environment"), "boot-1"),
        foreign,
      );
      const request = {
        type: "host.background-text" as const,
        attemptId: "opaque",
        environmentId,
        harnessInstanceId: createId("harnessInstance"),
        harnessRevision: 1,
        modelSelection: ModelSelectionSchema.parse({
          providerId: "openai",
          modelId: "test",
          options: {},
        }),
        prompt: "Name this",
        deadline: new Date(Date.now() + 1000).toISOString(),
      };
      const pending = registry.backgroundText(request, AbortSignal.timeout(2000));
      const report = {
        type: "runner.background-text-result" as const,
        attemptId: "opaque",
        result: {
          ok: true as const,
          text: "Valid",
        },
      };
      await registry.handle(foreign, {
        ...fenceOf(foreign),
        ...report,
        result: {
          ok: true,
          text: "Foreign",
        },
      });
      await registry.handle(peer, {
        ...fenceOf(peer),
        ...report,
        attemptId: "superseded",
      });
      await registry.handle(peer, {
        ...fenceOf(peer),
        ...report,
      });
      await expect(pending).resolves.toEqual({
        ok: true,
        text: "Valid",
      });
      await registry.handle(peer, {
        ...fenceOf(peer),
        ...report,
      });
      const expired = registry.backgroundText(
        {
          ...request,
          attemptId: "expired",
          deadline: new Date(Date.now() - 1).toISOString(),
        },
        AbortSignal.timeout(1000),
      );
      await registry.handle(peer, {
        ...fenceOf(peer),
        ...report,
        attemptId: "expired",
      });
      await expect(expired).rejects.toThrow();
      // A superseded connection ends its attempts at once, not at their deadline,
      // so naming moves to its next candidate while the Runner reconnects.
      const stale = registry.backgroundText(
        {
          ...request,
          attemptId: "old-boot",
          deadline: new Date(Date.now() + 60_000).toISOString(),
        },
        new AbortController().signal,
      );
      const rejected = expect(stale).rejects.toThrow();
      const replacement = new MemoryRunnerPeer("replacement");
      await registerAttached(
        registry,
        {
          ...hello(identity.runnerId, environmentId, "boot-2"),
          capabilities: ["background-text-v1"],
        },
        replacement,
      );
      await registry.handle(replacement, {
        ...fenceOf(replacement),
        ...report,
        attemptId: "old-boot",
      });
      await rejected;
    } finally {
      await registry.close();
    }
  });

  it("asks only a connected Runner that understands it to look at its device again", async () => {
    const registry = new RunnerRegistry({
      hooks: { authorize: vi.fn(async () => undefined), onEvent: vi.fn(commitThrough) },
    });
    const join = async (name: string, capabilities: RunnerIdentity["capabilities"]) => {
      const identity = hello(createId("runner"), createId("environment"), "boot-1");
      const peer = new MemoryRunnerPeer(name);
      await registerAttached(registry, { ...identity, capabilities }, peer);
      return { peer, runnerId: identity.runnerId };
    };
    const looks = ({ peer }: { readonly peer: MemoryRunnerPeer }) =>
      peer.messages.filter((message) => message.type === "host.device.look");
    try {
      const mac = await join("mac", ["filesystem", runnerDeviceFactsCapability]);
      const other = await join("other-mac", ["filesystem", runnerDeviceFactsCapability]);
      // An older Runner would drop its connection on a frame it cannot parse.
      const older = await join("older", ["filesystem"]);
      const gone = await join("gone", ["filesystem", runnerDeviceFactsCapability]);
      await registry.disconnect(gone.peer);

      registry.lookAtDevices();
      expect([mac, other, older, gone].map((runner) => looks(runner).length)).toEqual([1, 1, 0, 0]);
      expect(looks(mac)).toEqual([{ ...fenceOf(mac.peer), type: "host.device.look" }]);

      registry.lookAtDevices(mac.runnerId);
      registry.lookAtDevices(older.runnerId);
      registry.lookAtDevices(gone.runnerId);
      expect([mac, other, older, gone].map((runner) => looks(runner).length)).toEqual([2, 1, 0, 0]);
    } finally {
      await registry.close();
    }
  });
  it("reads a released Runner's facts without asking it to look", async () => {
    const onDeviceFacts = vi.fn(async () => undefined);
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
        onDeviceFacts,
      },
    });
    const identity = hello(createId("runner"), createId("environment"), "boot-1");
    const peer = new MemoryRunnerPeer("released");
    await registerAttached(
      registry,
      { ...identity, capabilities: ["filesystem", releasedRunnerDeviceFactsCapability] },
      peer,
    );
    try {
      const facts = {
        ...emptyDeviceFacts,
        permissions: { accessibility: "granted" as const, "full-disk-access": "granted" as const },
      };
      await registry.handle(peer, { ...fenceOf(peer), type: "runner.device.facts", facts });
      await registry.handle(peer, {
        ...fenceOf(peer),
        type: "runner.shell.full-disk-access",
        fullDiskAccess: true,
      });
      // A v1 Runner's `full-disk-access` combined Apple Data and Opensteer, so it is dropped.
      expect(onDeviceFacts).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ runnerId: identity.runnerId }),
        { ...emptyDeviceFacts, permissions: { accessibility: "granted" } },
      );
      registry.lookAtDevices();
      expect(peer.messages.filter(({ type }) => type === "host.device.look")).toEqual([]);
    } finally {
      await registry.close();
    }
  });
  it("replaces a prior boot and fences the old peer", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onDisconnect: vi.fn(
        async (_identity: RunnerIdentity, _scope: RunnerDisconnectScope) => undefined,
      ),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const first = new MemoryRunnerPeer("first");
    const second = new MemoryRunnerPeer("second");
    await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), first);
    await registerAttached(registry, hello(runnerId, environmentId, "boot-2"), second);
    expect(first.closed).toMatchObject({
      code: 4001,
    });
    expect(hooks.onDisconnect).toHaveBeenCalledWith(
      expect.objectContaining({
        bootId: "boot-1",
        runnerId,
      }),
      {
        reason: "replaced",
        runIds: [],
        triggerOccurrenceIds: [],
      },
    );
    expect(registry.identityForEnvironment(environmentId)?.bootId).toBe("boot-2");
    expect(registry.identityForRunner(runnerId)?.bootId).toBe("boot-2");
  });
  it("never installs an older generation over a newer one that registered while it waited", async () => {
    const held = Promise.withResolvers<void>();
    let holdNext = true;
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        // Generation 1's disconnect recovery is held while generation 2 waits on it.
        onDisconnect: vi.fn(async () => {
          if (!holdNext) return;
          holdNext = false;
          await held.promise;
        }),
        onEvent: vi.fn(commitThrough),
      },
    });
    try {
      const runnerId = createId("runner");
      const environmentId = createId("environment");
      const generation = (number: number, bootId: string) => {
        const base = hello(runnerId, environmentId, bootId);
        const fence = {
          ...base.fence,
          connectionGeneration: number,
          connectionId:
            `rcn_00000000-0000-4000-8000-00000000000${number}` as RunnerIdentity["connectionId"],
        };
        return { ...base, ...fence, fence };
      };
      await registerAttached(registry, generation(1, "boot-1"), new MemoryRunnerPeer("one"));
      const second = generation(2, "boot-2");
      const secondRegistered = registry.register(second, new MemoryRunnerPeer("two"));
      await vi.waitFor(() => expect(registry.identityForRunner(runnerId)).toBeUndefined());
      const third = generation(3, "boot-3");
      await registerAttached(registry, third, new MemoryRunnerPeer("three"));
      held.resolve();
      await expect(secondRegistered).rejects.toThrow("stale");
      expect(registry.identityForRunner(runnerId)?.connectionGeneration).toBe(3);
      // The heartbeat fence keeps accepting the current connection.
      expect(registry.isCurrentConnection(third)).toBe(true);
      expect(registry.isCurrentConnection(second)).toBe(false);
    } finally {
      await registry.close();
    }
  });
  it("refuses an older generation even after the newer one has already gone", async () => {
    const held = Promise.withResolvers<void>();
    let holdNext = true;
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onDisconnect: vi.fn(async () => {
          if (!holdNext) return;
          holdNext = false;
          await held.promise;
        }),
        onEvent: vi.fn(commitThrough),
      },
    });
    try {
      const runnerId = createId("runner");
      const environmentId = createId("environment");
      const generation = (number: number, bootId: string) => {
        const base = hello(runnerId, environmentId, bootId);
        const fence = {
          ...base.fence,
          connectionGeneration: number,
          connectionId:
            `rcn_00000000-0000-4000-8000-00000000000${number}` as RunnerIdentity["connectionId"],
        };
        return { ...base, ...fence, fence };
      };
      await registerAttached(registry, generation(1, "boot-1"), new MemoryRunnerPeer("one"));
      const secondRegistered = registry.register(
        generation(2, "boot-2"),
        new MemoryRunnerPeer("two"),
      );
      await vi.waitFor(() => expect(registry.identityForRunner(runnerId)).toBeUndefined());
      const thirdPeer = new MemoryRunnerPeer("three");
      await registerAttached(registry, generation(3, "boot-3"), thirdPeer);
      await registry.disconnect(thirdPeer);
      expect(registry.identityForRunner(runnerId)).toBeUndefined();
      held.resolve();
      // Nothing newer is mapped any more, yet generation 2 is still older than 3.
      await expect(secondRegistered).rejects.toThrow("stale");
      expect(registry.identityForRunner(runnerId)).toBeUndefined();
    } finally {
      await registry.close();
    }
  });
  it("fences a revoked Runner and rejects every later registration", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onDisconnect: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const first = new MemoryRunnerPeer("first");
    await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), first);
    await registry.revoke(runnerId);

    // The one terminal code, distinct from every refusal a Runner should
    // retry, so the computer supervising it knows to clear the slot.
    expect(first.closed).toEqual({
      code: runnerIdentityRevokedCloseCode,
      reason: runnerIdentityRevokedMessage,
    });
    expect(registry.isRunnerConnected(runnerId)).toBe(false);
    expect(registry.isAvailable(environmentId)).toBe(false);
    await expect(
      registry.register(hello(runnerId, environmentId, "boot-2"), new MemoryRunnerPeer("second")),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
  });
  it("rejects registration when revocation races the durable authorization hook", async () => {
    let releaseAuthorization!: () => void;
    const authorization = new Promise<void>((resolve) => {
      releaseAuthorization = resolve;
    });
    const hooks = {
      authorize: vi.fn(async () => authorization),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const registering = registry.register(
      hello(runnerId, environmentId, "boot-1"),
      new MemoryRunnerPeer("runner"),
    );
    await waitFor(() => hooks.authorize.mock.calls.length === 1);
    await registry.revoke(runnerId);
    const rejected = expect(registering).rejects.toMatchObject({
      code: "forbidden",
    });
    releaseAuthorization();
    await rejected;
    expect(registry.isRunnerConnected(runnerId)).toBe(false);
  });
  it("fails a steer for an offline environment instead of retrying it forever", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const environmentId = createId("environment");
    const commandId = createId("command");
    await expect(
      registry.dispatch(
        RunnerCommandSchema.parse({
          commandId,
          correlationId: CorrelationIdSchema.parse(commandId),
          environmentId,
          input: {
            author: {
              displayName: "Research agent",
              kind: "agent",
              runId: createId("run"),
              threadId: createId("thread"),
            },
            content: [
              {
                text: "Deliver into the active turn",
                type: "text",
              },
            ],
            createdAt: new Date().toISOString(),
            kind: "input",
            messageId: createId("message"),
          },
          runId: createId("run"),
          threadId: createId("thread"),
          type: "run.steer",
        }),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      disposition: "failed",
      message: "Runner is offline",
    });
  });
  it("holds a command receipt behind its response-specific durable commit hook", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onCommandAccepted: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
      commandAckTimeoutMs: 1_000,
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const commandId = createId("command");
    const command = RunnerCommandSchema.parse({
      commandId,
      correlationId: CorrelationIdSchema.parse(commandId),
      environmentId,
      runId: createId("run"),
      threadId: createId("thread"),
      type: "run.interrupt",
    });
    let releaseCommit!: () => void;
    const commit = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const beforeAck = vi.fn(async () => commit);
    let dispatchFinished = false;
    const dispatch = registry
      .dispatch(command, new AbortController().signal, {
        beforeAck,
      })
      .then(() => {
        dispatchFinished = true;
      });
    await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
    const handled = registry.handle(peer, {
      ...fenceOf(peer),
      commandId,
      correlationId: command.correlationId,
      type: "runner.command-accepted",
    });
    await waitFor(() => beforeAck.mock.calls.length === 1);
    expect(dispatchFinished).toBe(false);
    expect(hooks.onCommandAccepted).not.toHaveBeenCalled();
    releaseCommit();
    await handled;
    await dispatch;
    expect(dispatchFinished).toBe(true);
  });
  async function heldAnswerReceipt() {
    const onEvent = vi.fn(commitThrough);
    const registry = new RunnerRegistry({ hooks: { authorize: async () => undefined, onEvent } });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const fence = fenceOf(peer);
    const signal = new AbortController().signal;
    const accept = async (command: RunnerCommand) => {
      await waitFor(() =>
        peer.messages.some(
          (message) =>
            message.type === "host.command" && message.command.commandId === command.commandId,
        ),
      );
      await registry.handle(peer, {
        ...fence,
        commandId: command.commandId,
        correlationId: command.correlationId,
        type: "runner.command-accepted",
      });
    };
    const start = async () => {
      const command = executeCommand(environmentId);
      const dispatched = registry.dispatch(command, signal);
      await accept(command);
      await dispatched;
      return command.context;
    };
    const complete = ({ runId, threadId, bindingGeneration }: Awaited<ReturnType<typeof start>>) =>
      registry.handle(peer, {
        ...fence,
        type: "runner.event",
        event: {
          runId,
          threadId,
          bindingGeneration,
          environmentId,
          ordinal: 1,
          emittedAt: new Date().toISOString(),
          type: "run.completed",
          data: { status: "completed" },
        },
      });
    const asking = await start();
    const commandId = createId("command");
    const answer: RunnerCommand = {
      commandId,
      correlationId: CorrelationIdSchema.parse(commandId),
      environmentId,
      runId: asking.runId,
      bindingGeneration: asking.bindingGeneration,
      type: "request.resolve",
      requestId: createId("request"),
      response: { kind: "choice", optionId: "yes" },
    };
    const commit = Promise.withResolvers<void>();
    const beforeAck = vi.fn(() => commit.promise);
    const sent = registry.dispatch(answer, signal, {
      connectionGeneration: fence.connectionGeneration,
      fenceRequestSend: async (enqueue) => enqueue(asking),
      beforeAck,
    });
    const accepted = accept(answer);
    await waitFor(() => beforeAck.mock.calls.length === 1);
    return { registry, peer, commit, accepted, sent, asking, complete, start, onEvent };
  }
  it("commits an answer receipt before the resulting terminal event without holding a sibling Run", async () => {
    const { registry, commit, accepted, sent, asking, complete, start, onEvent } =
      await heldAnswerReceipt();
    const sibling = await start();
    const terminal = complete(asking);
    try {
      await complete(sibling);
      expect(onEvent.mock.calls.map(([, event]) => event.runId)).toEqual([sibling.runId]);
    } finally {
      commit.resolve();
      await Promise.all([sent, accepted, terminal]);
      await registry.close();
    }
    expect(onEvent.mock.calls.map(([, event]) => event.runId)).toEqual([
      sibling.runId,
      asking.runId,
    ]);
  });
  it("leaves a terminal event waiting on an answer for replay if its connection is lost", async () => {
    const { registry, peer, commit, sent, accepted, asking, complete, onEvent } =
      await heldAnswerReceipt();
    const terminal = complete(asking);
    const interrupted = expect(sent).rejects.toMatchObject({ disposition: "uncertain" });
    registry.disconnect(peer);
    commit.resolve();
    await Promise.all([interrupted, accepted, terminal]);
    await registry.close();
    expect(onEvent).not.toHaveBeenCalled();
  });
  it("never sends a late event refusal to the connection that replaced the reporting Runner", async () => {
    const write = Promise.withResolvers<void>();
    const onEventRefused = vi.fn(() => write.promise);
    const registry = new RunnerRegistry({
      hooks: {
        authorize: async () => undefined,
        onEvent: async () => {
          throw new OpensteerError({ code: "conflict", message: "Expired binding" });
        },
        onEventRefused,
      },
    });
    const environmentId = createId("environment");
    const runnerId = createId("runner");
    const peer = new MemoryRunnerPeer("first");
    const replacement = new MemoryRunnerPeer("second");
    await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), peer);
    const event = registry.handle(peer, {
      ...fenceOf(peer),
      type: "runner.event",
      event: {
        runId: createId("run"),
        threadId: createId("thread"),
        bindingGeneration: 1,
        environmentId,
        ordinal: 1,
        emittedAt: new Date().toISOString(),
        type: "run.completed",
        data: { status: "completed" },
      },
    });
    try {
      await waitFor(() => onEventRefused.mock.calls.length === 1);
      await registerAttached(registry, hello(runnerId, environmentId, "boot-2"), replacement);
    } finally {
      write.resolve();
      await event;
      await registry.close();
    }
    expect(replacement.messages.some((frame) => frame.type === "host.runs.revoked")).toBe(false);
  });
  it("says who reads a Run before the Run itself, once, and only to a Runner that knows readers", async () => {
    const registry = new RunnerRegistry({
      hooks: { authorize: async () => undefined, onEvent: commitThrough },
    });
    const start = async (capabilities: RunnerIdentity["capabilities"], name: string) => {
      const environmentId = createId("environment");
      const peer = new MemoryRunnerPeer(name);
      const identity = { ...hello(createId("runner"), environmentId, "boot-1"), capabilities };
      await registerAttached(registry, identity, peer);
      const dispatch = async (read: boolean) => {
        const command = executeCommand(environmentId);
        const { runId } = command.context;
        if (read) registry.setLiveReaders(new Set([runId]));
        const dispatched = registry.dispatch(command, new AbortController().signal);
        await waitFor(() =>
          peer.messages.some(
            (message) => message.type === "host.command" && message.command === command,
          ),
        );
        await registry.handle(peer, {
          ...fenceOf(peer),
          commandId: command.commandId,
          correlationId: command.correlationId,
          type: "runner.command-accepted",
        });
        await dispatched;
        return runId;
      };
      const seen = () =>
        peer.messages.flatMap((message): (readonly string[] | "run")[] =>
          message.type === "host.live.readers"
            ? [message.runIds]
            : message.type === "host.command"
              ? ["run"]
              : [],
        );
      return { dispatch, seen };
    };
    try {
      const older = await start(["filesystem"], "older");
      const olderRun = await older.dispatch(false);
      const runner = await start(["filesystem", "live-readers-v1"], "newer");
      const unread = await runner.dispatch(false);
      // The person's task is open when its Run begins.
      const read = await runner.dispatch(true);
      expect(runner.seen()).toEqual([[], "run", [read], "run"]);

      expect(registry.setLiveReaders(new Set([read, olderRun]))).toEqual(new Set([unread]));
      expect(registry.setLiveReaders(new Set([unread]))).toEqual(new Set([read]));
      expect(registry.setLiveReaders(new Set())).toEqual(new Set([unread, read]));
      expect(runner.seen().slice(4)).toEqual([[unread], []]);
      expect(older.seen()).toEqual(["run"]);
    } finally {
      await registry.close();
    }
  });
  it("hands each report over alone when a group of them fails, and refuses only the one at fault", async () => {
    const environmentId = createId("environment");
    const run = { runId: createId("run"), threadId: createId("thread"), bindingGeneration: 1 };
    const handed: string[] = [];
    const refused: number[] = [];
    const refusal = () => new OpensteerError({ code: "conflict", message: "Already finished" });
    let at: number | undefined;
    const registry = new RunnerRegistry({
      hooks: {
        authorize: async () => undefined,
        onEvents: async (_identity, events) => {
          handed.push(events.map(({ ordinal }) => ordinal).join("+"));
          if (events.some(({ ordinal }) => ordinal === at)) throw refusal();
          return events.at(-1)!.ordinal;
        },
        onEvent: async (_identity, event) => {
          handed.push(String(event.ordinal));
          if (event.ordinal === at) throw refusal();
          return event.ordinal;
        },
        onEventRefused: async () => void refused.push(at!),
      },
    });
    const peer = new MemoryRunnerPeer("reports");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const reports = (...ordinals: number[]) =>
      registry.handleReports(
        peer,
        ordinals.map((ordinal) => ({
          ...fenceOf(peer),
          type: "runner.event" as const,
          event: {
            ...run,
            environmentId,
            ordinal,
            emittedAt: new Date().toISOString(),
            type: "reasoning.completed" as const,
            data: { blockId: `b${ordinal}`, text: "Hm." },
          },
        })),
      );
    try {
      await reports(1);
      await reports(2, 3);
      expect(handed).toEqual(["1", "2+3"]);
      expect(refused).toEqual([]);
      handed.length = 0;
      at = 5;
      await reports(4, 5, 6);
      expect(handed.slice(0, 3)).toEqual(["4+5+6", "4", "5"]);
      expect(refused).toEqual([5]);
    } finally {
      await registry.close();
    }
  });
  it("finishes watch reconciliation when the Runner accepts the desired set", async () => {
    const onCommandAccepted = vi.fn(async () => undefined);
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onCommandAccepted,
        onEvent: vi.fn(commitThrough),
      },
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("watch-runner");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const reconciliation = registry.reconcileWatches(
      environmentId,
      4,
      [],
      new AbortController().signal,
    );
    await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
    const sent = peer.messages.findLast((message) => message.type === "host.command");
    if (sent?.type !== "host.command") throw new Error("Expected watch reconciliation command");
    expect(sent.command).toMatchObject({
      desired: [],
      environmentId,
      reconcileGeneration: 4,
      type: "watch.reconcile",
    });
    await registry.handle(peer, {
      ...fenceOf(peer),
      commandId: sent.command.commandId,
      correlationId: sent.command.correlationId,
      type: "runner.command-accepted",
    });
    await expect(reconciliation).resolves.toBeUndefined();
    expect(onCommandAccepted).not.toHaveBeenCalled();
  });
  it("ignores a replayed expiry for a superseded Watch", async () => {
    const onWatchStatus = vi.fn(async () => {
      throw new OpensteerError({ code: "forbidden", message: "Watch status binding is stale" });
    });
    const registry = new RunnerRegistry({
      hooks: {
        authorize: async () => undefined,
        onEvent: commitThrough,
        onWatchStatus,
      },
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("watch-replay");
    try {
      await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
      await expect(
        registry.handle(peer, {
          ...fenceOf(peer),
          type: "runner.watch-status",
          activationId: createId("triggerWatchActivation"),
          executionGeneration: 1,
          observed: "expired",
          restartCount: 0,
          healthySince: null,
          lastError: null,
          lastExitCode: null,
          stderrTail: "",
          stdoutTail: "",
        }),
      ).resolves.toBeUndefined();
      expect(onWatchStatus).toHaveBeenCalledOnce();
    } finally {
      await registry.close();
    }
  });
  it("survives its Runner disconnecting during an execute's last authority check", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const run = executeCommand(environmentId);

    // Vitest fails the run on an unhandled rejection: the acknowledgement the
    // disconnect rejects must already be observed.
    await expect(
      registry.dispatch(run, new AbortController().signal, {
        beforeSend: async () => {
          registry.disconnect(peer);
          await new Promise((resolve) => setTimeout(resolve, 10));
        },
      }),
    ).rejects.toBeDefined();
    expect(
      peer.messages.some(
        (message) => message.type === "host.command" && message.command.commandId === run.commandId,
      ),
    ).toBe(false);
  });
  it("never sends an execute whose Run was stopped during its last authority check", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const run = executeCommand(environmentId);
    const interruptId = createId("command");
    const interrupt = RunnerCommandSchema.parse({
      commandId: interruptId,
      correlationId: CorrelationIdSchema.parse(interruptId),
      environmentId,
      runId: run.context.runId,
      threadId: run.context.threadId,
      type: "run.interrupt",
    });

    // The Stop commits while the execute is still checking its grant: its
    // interrupt reaches the Runner, which holds no such Run and accepts it.
    const dispatched = registry.dispatch(run, new AbortController().signal, {
      beforeSend: async () => {
        const interrupting = registry.dispatch(interrupt, new AbortController().signal);
        await waitFor(() =>
          peer.messages.some(
            (message) =>
              message.type === "host.command" && message.command.commandId === interruptId,
          ),
        );
        await registry.handle(peer, {
          ...fenceOf(peer),
          commandId: interruptId,
          correlationId: interrupt.correlationId,
          type: "runner.command-accepted",
        });
        await interrupting;
      },
    });
    await expect(dispatched).rejects.toMatchObject({
      disposition: "retry",
      message: "Run execution authority was revoked",
    });
    expect(
      peer.messages.some(
        (message) => message.type === "host.command" && message.command.commandId === run.commandId,
      ),
    ).toBe(false);
  });
  it("fences only a concurrent execute while an inactive interrupt is being delivered", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const run = executeCommand(environmentId);
    const trigger = triggerCommand(environmentId);
    const runInterruptId = createId("command");
    const triggerInterruptId = createId("command");
    const runInterrupt = RunnerCommandSchema.parse({
      commandId: runInterruptId,
      correlationId: CorrelationIdSchema.parse(runInterruptId),
      environmentId,
      runId: run.context.runId,
      threadId: run.context.threadId,
      type: "run.interrupt",
    });
    const interruptingRun = registry.dispatch(runInterrupt, new AbortController().signal);
    await waitFor(() =>
      peer.messages.some(
        (message) =>
          message.type === "host.command" && message.command.commandId === runInterruptId,
      ),
    );
    await expect(registry.dispatch(run, new AbortController().signal)).rejects.toMatchObject({
      disposition: "retry",
      message: "Run execution authority was revoked",
    });
    await registry.handle(peer, {
      ...fenceOf(peer),
      commandId: runInterruptId,
      correlationId: runInterrupt.correlationId,
      type: "runner.command-accepted",
    });
    await interruptingRun;
    const triggerInterrupt = RunnerCommandSchema.parse({
      commandId: triggerInterruptId,
      correlationId: CorrelationIdSchema.parse(triggerInterruptId),
      environmentId,
      occurrenceId: trigger.context.occurrenceId,
      type: "trigger.interrupt",
    });
    const interruptingTrigger = registry.dispatch(triggerInterrupt, new AbortController().signal);
    await waitFor(() =>
      peer.messages.some(
        (message) =>
          message.type === "host.command" && message.command.commandId === triggerInterruptId,
      ),
    );
    await expect(registry.dispatch(trigger, new AbortController().signal)).rejects.toMatchObject({
      disposition: "failed",
      message: "Trigger execution authority was revoked",
    });
    await registry.handle(peer, {
      ...fenceOf(peer),
      commandId: triggerInterruptId,
      correlationId: triggerInterrupt.correlationId,
      type: "runner.command-accepted",
    });
    await interruptingTrigger;

    // Durable Host state forbids a new execute after cancellation. The
    // in-memory fence is deliberately gone once this causal dispatch interval
    // ends; disconnect proves no process-lifetime identifier was retained.
    registry.disconnect(peer);
    await waitFor(() => !registry.isAvailable(environmentId));
    await expect(registry.dispatch(run, new AbortController().signal)).rejects.toMatchObject({
      disposition: "retry",
      message: "Runner is offline",
    });
    await expect(registry.dispatch(trigger, new AbortController().signal)).rejects.toMatchObject({
      disposition: "retry",
      message: "Runner is offline",
    });
  });
  it("releases repeated active cancellation fences at terminal events and disconnect", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
      onTriggerResult: vi.fn(async () => undefined),
    };
    const registry = new RunnerRegistry({
      hooks,
      commandAckTimeoutMs: 1_000,
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const completedRuns: RunnerCommand[] = [];
    const completedTriggers: RunnerCommand[] = [];
    for (let index = 0; index < 3; index += 1) {
      const command = executeCommand(environmentId);
      completedRuns.push(command);
      const executing = registry.dispatch(command, new AbortController().signal);
      await waitFor(() =>
        peer.messages.some(
          (message) =>
            message.type === "host.command" && message.command.commandId === command.commandId,
        ),
      );
      await registry.handle(peer, {
        ...fenceOf(peer),
        commandId: command.commandId,
        correlationId: command.correlationId,
        type: "runner.command-accepted",
      });
      const interruptId = createId("command");
      const interrupt = RunnerCommandSchema.parse({
        commandId: interruptId,
        correlationId: CorrelationIdSchema.parse(interruptId),
        environmentId,
        runId: command.context.runId,
        threadId: command.context.threadId,
        type: "run.interrupt",
      });
      const interrupting = registry.dispatch(interrupt, new AbortController().signal);
      await waitFor(() =>
        peer.messages.some(
          (message) => message.type === "host.command" && message.command.commandId === interruptId,
        ),
      );
      await registry.handle(peer, {
        ...fenceOf(peer),
        commandId: interruptId,
        correlationId: interrupt.correlationId,
        type: "runner.command-accepted",
      });
      await interrupting;
      await registry.handle(peer, {
        ...fenceOf(peer),
        event: {
          bindingGeneration: 1,
          data: {
            status: "interrupted",
          },
          emittedAt: new Date().toISOString(),
          environmentId,
          ordinal: 1,
          runId: command.context.runId,
          threadId: command.context.threadId,
          type: "run.interrupted",
        },
        type: "runner.event",
      });
      await executing;
    }
    for (let index = 0; index < 3; index += 1) {
      const command = triggerCommand(environmentId);
      completedTriggers.push(command);
      const executing = registry.dispatch(command, new AbortController().signal);
      await waitFor(() =>
        peer.messages.some(
          (message) =>
            message.type === "host.command" && message.command.commandId === command.commandId,
        ),
      );
      await registry.handle(peer, {
        ...fenceOf(peer),
        commandId: command.commandId,
        correlationId: command.correlationId,
        type: "runner.command-accepted",
      });
      const interruptId = createId("command");
      const interrupt = RunnerCommandSchema.parse({
        commandId: interruptId,
        correlationId: CorrelationIdSchema.parse(interruptId),
        environmentId,
        occurrenceId: command.context.occurrenceId,
        type: "trigger.interrupt",
      });
      const interrupting = registry.dispatch(interrupt, new AbortController().signal);
      await waitFor(() =>
        peer.messages.some(
          (message) => message.type === "host.command" && message.command.commandId === interruptId,
        ),
      );
      await registry.handle(peer, {
        ...fenceOf(peer),
        commandId: interruptId,
        correlationId: interrupt.correlationId,
        type: "runner.command-accepted",
      });
      await interrupting;
      await registry.handle(peer, {
        ...fenceOf(peer),
        environmentId,
        executionGeneration: 1,
        output: {
          completedAt: new Date().toISOString(),
          error: "interrupted",
          exitCode: null,
          occurrenceId: command.context.occurrenceId,
          result: null,
          status: "canceled",
          stderr: "",
          stdout: "",
        },
        type: "runner.trigger-result",
      });
      await executing;
    }
    registry.disconnect(peer);
    await waitFor(() => !registry.isAvailable(environmentId));
    for (const command of completedRuns) {
      const commandId = createId("command");
      await expect(
        registry.dispatch(
          {
            ...command,
            commandId,
            correlationId: CorrelationIdSchema.parse(commandId),
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({
        disposition: "retry",
        message: "Runner is offline",
      });
    }
    for (const command of completedTriggers) {
      const commandId = createId("command");
      await expect(
        registry.dispatch(
          {
            ...command,
            commandId,
            correlationId: CorrelationIdSchema.parse(commandId),
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({
        disposition: "retry",
        message: "Runner is offline",
      });
    }
  });
  it("resolves execution only after the terminal event hook commits", async () => {
    let releaseCommit!: () => void;
    const commit = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onEvent: vi.fn<RunnerRegistryHooks["onEvent"]>(async (_identity, event) => {
        await commit;
        return event.ordinal;
      }),
    };
    const registry = new RunnerRegistry({
      hooks,
      commandAckTimeoutMs: 1_000,
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), peer);
    const command = executeCommand(environmentId);
    const controller = new AbortController();
    const dispatched = registry.dispatch(command, controller.signal);
    await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
    await registry.handle(peer, {
      ...fenceOf(peer),
      commandId: command.commandId,
      correlationId: command.correlationId,
      type: "runner.command-accepted",
    });
    let finished = false;
    void dispatched.then(() => {
      finished = true;
    });
    const terminal = registry.handle(peer, {
      ...fenceOf(peer),
      event: {
        bindingGeneration: 1,
        data: {
          status: "completed",
        },
        emittedAt: new Date().toISOString(),
        environmentId,
        ordinal: 1,
        runId: command.context.runId,
        threadId: command.context.threadId,
        type: "run.completed",
      },
      type: "runner.event",
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    releaseCommit();
    await terminal;
    await dispatched;
    expect(finished).toBe(true);
  });
  it("resolves Trigger dispatch only after its result is durably committed", async () => {
    let releaseCommit!: () => void;
    const commit = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
      onTriggerResult: vi.fn(async () => commit),
    };
    const registry = new RunnerRegistry({
      hooks,
      commandAckTimeoutMs: 1_000,
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), peer);
    const command = triggerCommand(environmentId);
    const dispatched = registry.dispatch(command, new AbortController().signal);
    await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
    await registry.handle(peer, {
      ...fenceOf(peer),
      commandId: command.commandId,
      correlationId: command.correlationId,
      type: "runner.command-accepted",
    });
    let finished = false;
    void dispatched.then(() => {
      finished = true;
    });
    const result = registry.handle(peer, {
      ...fenceOf(peer),
      environmentId,
      executionGeneration: 1,
      output: {
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        occurrenceId: command.context.occurrenceId,
        result: {
          delivered: true,
        },
        status: "succeeded",
        stderr: "",
        stdout: "",
      },
      type: "runner.trigger-result",
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    releaseCommit();
    await result;
    await dispatched;
    expect(hooks.onTriggerResult).toHaveBeenCalledTimes(1);
    expect(finished).toBe(true);
  });
  it("commits a retired Trigger result without completing the retry", async () => {
    const onTriggerResult = vi.fn<NonNullable<RunnerRegistryHooks["onTriggerResult"]>>(
      async (_identity, result) => (result.executionGeneration === 1 ? "retired" : undefined),
    );
    const registry = new RunnerRegistry({
      hooks: { authorize: async () => undefined, onEvent: commitThrough, onTriggerResult },
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const first = triggerCommand(environmentId);
    const commandId = createId("command");
    const retry = {
      ...first,
      commandId,
      correlationId: CorrelationIdSchema.parse(commandId),
      context: { ...first.context, executionGeneration: 2 },
    };
    const finished = vi.fn();
    const dispatched = registry.dispatch(retry, new AbortController().signal).then(finished);
    await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
    await registry.handle(peer, {
      ...fenceOf(peer),
      commandId,
      correlationId: retry.correlationId,
      type: "runner.command-accepted",
    });
    const result = {
      ...fenceOf(peer),
      environmentId,
      executionGeneration: 1,
      type: "runner.trigger-result" as const,
      output: {
        occurrenceId: first.context.occurrenceId,
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        result: null,
        status: "succeeded" as const,
        stderr: "",
        stdout: "",
      },
    };
    await registry.handle(peer, result);
    expect(onTriggerResult).toHaveBeenCalledWith(expect.anything(), result);
    expect(finished).not.toHaveBeenCalled();
    await registry.handle(peer, { ...result, executionGeneration: 2 });
    await dispatched;
    expect(finished).toHaveBeenCalledOnce();
  });
  it("fails closed without sending when the Runner cannot run the command harness", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(
      registry,
      hello(runnerId, environmentId, "boot-1", [
        {
          driverKind: HarnessIdSchema.parse("native"),
          readiness: "unavailable",
          reason: "No model",
        },
      ]),
      peer,
    );
    expect(registry.canRunHarness(environmentId, HarnessIdSchema.parse("native"))).toBe(false);
    await expect(
      registry.dispatch(executeCommand(environmentId), new AbortController().signal),
    ).rejects.toMatchObject({
      disposition: "failed",
    });
    expect(peer.messages).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "host.command",
        }),
      ]),
    );
  });
  it("returns a retry disposition when Runner capacity rejects a command temporarily", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), peer);
    const command = triggerCommand(environmentId);
    const dispatched = registry.dispatch(command, new AbortController().signal);
    await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
    await registry.handle(peer, {
      ...fenceOf(peer),
      commandId: command.commandId,
      correlationId: command.correlationId,
      error: {
        code: "conflict",
        message: "Runner is at its concurrency limit",
        retryable: true,
      },
      type: "runner.command-rejected",
    });
    await expect(dispatched).rejects.toMatchObject({
      disposition: "retry",
      message: "Runner is at its concurrency limit",
    });
  });
  it("preserves an uncertain steer acknowledgement as unknown delivery", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), peer);
    const command = steerCommand(environmentId);
    const dispatched = registry.dispatch(command, new AbortController().signal);
    await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
    await registry.handle(peer, {
      ...fenceOf(peer),
      commandId: command.commandId,
      correlationId: command.correlationId,
      message: "Provider acknowledgement was lost",
      type: "runner.command-uncertain",
    });
    await expect(dispatched).rejects.toMatchObject({
      disposition: "uncertain",
      message: "Provider acknowledgement was lost",
    });
  });
  it("preserves uncertain disposition for trigger.execute and ejects the connection so attach settles it (Finding 14)", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const command = triggerCommand(environmentId);
    const dispatched = registry.dispatch(command, new AbortController().signal);
    await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
    await expect(
      registry.handle(peer, {
        ...fenceOf(peer),
        commandId: command.commandId,
        correlationId: command.correlationId,
        message: "Cannot confirm",
        type: "runner.command-uncertain",
      }),
    ).resolves.toBeUndefined();
    await expect(dispatched).rejects.toMatchObject({
      disposition: "uncertain",
      message: "Cannot confirm",
    });
    await waitFor(() => peer.closed !== undefined);
    expect(peer.closed).toBeDefined();
  });

  it("still rejects runner.command-uncertain for run.execute as a protocol error and retries offline trigger.interrupt (Findings 13 & 14)", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const runCmd = executeCommand(environmentId);
    const runDispatched = registry.dispatch(runCmd, new AbortController().signal);
    await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
    await expect(
      registry.handle(peer, {
        ...fenceOf(peer),
        commandId: runCmd.commandId,
        correlationId: runCmd.correlationId,
        message: "Uncertain run",
        type: "runner.command-uncertain",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(runDispatched).rejects.toMatchObject({ disposition: "failed" });

    // Disconnect peer; offline trigger.interrupt must retry (firings survive disconnect).
    registry.disconnect(peer);
    const interruptId = createId("command");
    await expect(
      registry.dispatch(
        RunnerCommandSchema.parse({
          commandId: interruptId,
          correlationId: CorrelationIdSchema.parse(interruptId),
          environmentId,
          occurrenceId: createId("triggerOccurrence"),
          type: "trigger.interrupt",
        }),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ disposition: "retry", provenNotStarted: true });
    await registry.close();
  });

  it("never calls beforeWireSend and marks provenNotStarted when refused by agents-stopped, replaced connection, or abort (Z4)", async () => {
    const scenarios = ["agents-stopped", "connection-replaced", "aborted"] as const;
    for (const scenario of scenarios) {
      const registry = new RunnerRegistry({
        hooks: {
          authorize: vi.fn(async () => undefined),
          onEvent: vi.fn(commitThrough),
        },
      });
      const runnerId = createId("runner");
      const environmentId = createId("environment");
      const peer = new MemoryRunnerPeer(`peer-${scenario}`);
      const baseIdentity = hello(runnerId, environmentId, "boot-1");
      await registerAttached(
        registry,
        {
          ...baseIdentity,
          capabilities: [...baseIdentity.capabilities, "runner-agent-stop-v1"],
        },
        peer,
      );

      const command = triggerCommand(environmentId);
      const controller = new AbortController();
      const beforeWireSend = vi.fn(async () => undefined);
      const beforeSend = vi.fn(async () => {
        if (scenario === "agents-stopped") {
          await registry.handle(peer, {
            ...fenceOf(peer),
            stoppedAt: new Date().toISOString(),
            type: "runner.agents.stopped",
          });
        } else if (scenario === "connection-replaced") {
          const replacement = new MemoryRunnerPeer(`replacement-${scenario}`);
          await registerAttached(registry, hello(runnerId, environmentId, "boot-2"), replacement);
        } else {
          controller.abort(new Error("aborted before wire send"));
        }
      });

      await expect(
        registry.dispatch(command, controller.signal, {
          beforeSend,
          beforeWireSend,
        }),
      ).rejects.toMatchObject({
        disposition: "retry",
        provenNotStarted: true,
      });
      expect(beforeSend).toHaveBeenCalledTimes(1);
      expect(beforeWireSend).not.toHaveBeenCalled();
      expect(peer.messages.filter((m) => m.type === "host.command")).toHaveLength(0);
      await registry.close();
    }
  });

  it("forwards firing inventory on attach and acknowledges committed trigger results", async () => {
    const occurrenceId = createId("triggerOccurrence");
    const environmentId = createId("environment");
    const onAttachFirings = vi.fn(async () => [{ occurrenceId, status: "attached" as const }]);
    const onTriggerResult = vi.fn(async () => undefined);
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onAttach: vi.fn(async () => []),
        onAttachFirings,
        onEvent: vi.fn(commitThrough),
        onTriggerResult,
      },
    });
    const peer = new MemoryRunnerPeer("runner");
    const identity = hello(createId("runner"), environmentId, "boot-1");
    await registry.register(
      { ...identity, capabilities: [...identity.capabilities, "automation-script-v1"] },
      peer,
    );
    expect(peer.messages.find((m) => m.type === "host.welcome")).toMatchObject({
      acceptsAutomationScripts: true,
    });
    await registry.handle(peer, {
      ...fenceOf(peer),
      complete: true,
      executions: [],
      firings: [
        {
          environmentId,
          executionGeneration: 2,
          occurrenceId,
          terminal: false,
        },
      ],
      type: "runner.executions.attach",
    });
    expect(onAttachFirings).toHaveBeenCalledWith(expect.anything(), [
      { environmentId, executionGeneration: 2, occurrenceId, terminal: false },
    ]);
    expect(peer.messages.find((m) => m.type === "host.executions.attached")).toMatchObject({
      firingResults: [{ occurrenceId, status: "attached" }],
      results: [],
      type: "host.executions.attached",
    });
    await registry.handle(peer, {
      ...fenceOf(peer),
      environmentId,
      executionGeneration: 2,
      output: {
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        occurrenceId,
        result: null,
        status: "succeeded",
        stderr: "",
        stdout: "ok\n",
      },
      type: "runner.trigger-result",
    });
    expect(onTriggerResult).toHaveBeenCalledTimes(1);
    expect(peer.messages.find((m) => m.type === "host.executions.acked")).toMatchObject({
      firingAcks: [{ executionGeneration: 2, occurrenceId }],
      type: "host.executions.acked",
    });
  });

  it("never sends firingResults, firingAcks, or acceptsAutomationScripts to an older Runner lacking automation-script-v1 (Z1)", async () => {
    const occurrenceId = createId("triggerOccurrence");
    const environmentId = createId("environment");
    const onAttachFirings = vi.fn(async () => []);
    const onTriggerResult = vi.fn(async () => undefined);
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onAttach: vi.fn(async () => []),
        onAttachFirings,
        onEvent: vi.fn(commitThrough),
        onTriggerResult,
      },
    });
    const peer = new MemoryRunnerPeer("legacy-runner");
    // Older Runner: does NOT advertise "automation-script-v1".
    await registry.register(hello(createId("runner"), environmentId, "boot-legacy"), peer);
    const welcome = peer.messages.find((m) => m.type === "host.welcome");
    expect(welcome).toBeDefined();
    expect(welcome).not.toHaveProperty("acceptsAutomationScripts");

    await registry.handle(peer, {
      ...fenceOf(peer),
      complete: true,
      executions: [],
      type: "runner.executions.attach",
    });
    expect(onAttachFirings).not.toHaveBeenCalled();
    const attached = peer.messages.find((m) => m.type === "host.executions.attached");
    expect(attached).toBeDefined();
    // Strict pre-e74830388 older Runner schema rejects any firingResults field.
    expect(attached).not.toHaveProperty("firingResults");

    // Older Runner can still run a Run cleanly.
    const command = executeCommand(environmentId);
    const dispatchPromise = registry.dispatch(command, new AbortController().signal);
    await waitFor(() => peer.messages.some((m) => m.type === "host.command"));
    await registry.handle(peer, {
      ...fenceOf(peer),
      commandId: command.commandId,
      correlationId: command.correlationId,
      type: "runner.command-accepted",
    });
    await dispatchPromise;

    // When an older Runner sends runner.trigger-result, Home must NOT emit host.executions.acked
    // with empty acks + firingAcks (older Runner parses acks.min(1) strictly).
    const ackCountBefore = peer.messages.filter((m) => m.type === "host.executions.acked").length;
    await registry.handle(peer, {
      ...fenceOf(peer),
      environmentId,
      executionGeneration: 1,
      output: {
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        occurrenceId,
        result: null,
        status: "succeeded",
        stderr: "",
        stdout: "ok",
      },
      type: "runner.trigger-result",
    });
    expect(onTriggerResult).toHaveBeenCalledTimes(1);
    const acksAfter = peer.messages.filter((m) => m.type === "host.executions.acked");
    expect(acksAfter).toHaveLength(ackCountBefore);
    for (const ack of acksAfter) {
      expect(ack).not.toHaveProperty("firingAcks");
      if (ack.type === "host.executions.acked") expect(ack.acks.length).toBeGreaterThanOrEqual(1);
    }
    await registry.close();
  });
  it("preserves a proven steer refusal reason", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const command = steerCommand(environmentId);
    const dispatched = registry.dispatch(command, new AbortController().signal);
    await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
    await registry.handle(peer, {
      ...fenceOf(peer),
      commandId: command.commandId,
      correlationId: command.correlationId,
      error: {
        code: "conflict",
        message: "The active turn already ended",
        retryable: false,
      },
      type: "runner.command-rejected",
    });
    await expect(dispatched).rejects.toMatchObject({
      disposition: "failed",
      message: "The active turn already ended",
    });
  });

  /*
   * A connection settles the Runs it carried over before it carries new work:
   * - a command sent before the Runner announced its Runs could be confused
   *   with one it carried over, so nothing is dispatched before the answer;
   * - a Run announced for an environment this Runner does not serve is not its
   *   own to report on;
   * - a second announcement on one connection would re-open what was settled;
   * - a resumed Run reports on the new connection, and its terminal event is
   *   acknowledged at once so the Runner can forget it;
   * - a resumed Run never keeps a new one out, and its end wakes dispatch.
   */
  it("settles a connection's Runs before dispatching anything on it", async () => {
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const resumed = executeCommand(environmentId);
    const availableCapacity = vi.fn();
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onAttach: vi.fn(async () => [
        {
          nextOrdinal: 1,
          runId: resumed.context.runId,
          status: "attached" as const,
        },
      ]),
      onDisconnect: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
      onRunDispatchAvailable: () => availableCapacity(registry.takesNewRuns(environmentId)),
    };
    const registry = new RunnerRegistry({
      hooks,
      executionLeaseMs: 60_000,
    });
    const peer = new MemoryRunnerPeer("runner");
    await registry.register(hello(runnerId, environmentId, "boot-1"), peer);
    await expect(
      registry.dispatch(executeCommand(environmentId), new AbortController().signal),
    ).rejects.toMatchObject({
      disposition: "retry",
    });
    expect(peer.messages.some((message) => message.type === "host.command")).toBe(false);
    expect(registry.isAttached(environmentId)).toBe(false);
    const announced = {
      bindingGeneration: resumed.context.bindingGeneration,
      environmentId,
      nextOrdinal: 1,
      runId: resumed.context.runId,
      terminal: false,
      threadId: resumed.context.threadId,
    };
    await registry.handle(peer, {
      ...fenceOf(peer),
      complete: true,
      executions: [announced],
      type: "runner.executions.attach",
    });
    expect(peer.messages.find((message) => message.type === "host.executions.attached")).toEqual(
      expect.objectContaining({
        leaseMs: 60_000,
        results: [
          {
            nextOrdinal: 1,
            runId: resumed.context.runId,
            status: "attached",
          },
        ],
      }),
    );
    expect(registry.isAttached(environmentId)).toBe(true);
    // There is no count of Runs: the resumed Run keeps no new one out.
    expect(registry.takesNewRuns(environmentId)).toBe(true);
    expect(availableCapacity).not.toHaveBeenCalled();
    await registry.handle(peer, {
      ...fenceOf(peer),
      event: {
        bindingGeneration: resumed.context.bindingGeneration,
        data: {
          status: "completed",
        },
        emittedAt: new Date().toISOString(),
        environmentId,
        ordinal: 1,
        runId: resumed.context.runId,
        threadId: resumed.context.threadId,
        type: "run.completed",
      },
      type: "runner.event",
    });
    await waitFor(() => peer.messages.some((message) => message.type === "host.executions.acked"));
    expect(peer.messages.find((message) => message.type === "host.executions.acked")).toEqual(
      expect.objectContaining({
        acks: [
          {
            runId: resumed.context.runId,
            sessionBound: false,
            throughOrdinal: 1,
          },
        ],
      }),
    );
    expect(registry.takesNewRuns(environmentId)).toBe(true);
    expect(availableCapacity).toHaveBeenCalledExactlyOnceWith(true);
    await expect(
      registry.handle(peer, {
        ...fenceOf(peer),
        complete: true,
        executions: [],
        type: "runner.executions.attach",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("keeps the newer binding when a retired execute's rejection arrives late", async () => {
    const environmentId = createId("environment");
    const registry = new RunnerRegistry({
      hooks: { authorize: vi.fn(async () => undefined), onEvent: vi.fn(commitThrough) },
    });
    const peer = new MemoryRunnerPeer("runner");
    const runnerId = createId("runner");
    await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), peer);
    // The Runs the Host holds on this Runner, as its live facts count them.
    await registry.handle(peer, {
      ...fenceOf(peer),
      activeRunIds: [],
      activeTriggerOccurrenceIds: [],
      activeWatchActivationIds: [],
      machine: { cpuCount: 2, memoryAvailableBytes: 1024 ** 3, memoryTotalBytes: 2 * 1024 ** 3 },
      sentAt: new Date().toISOString(),
      type: "runner.heartbeat",
    });
    const held = () => registry.liveMachineFacts(runnerId)?.runningTasks;
    const first = executeCommand(environmentId);
    const next = {
      ...first,
      commandId: createId("command"),
      context: { ...first.context, bindingGeneration: first.context.bindingGeneration + 1 },
    };
    const send = (command: typeof first) =>
      registry.dispatch(command, new AbortController().signal);
    try {
      const original = send(first);
      const refused = expect(original).rejects.toMatchObject({ disposition: "retry" });
      await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
      const retire = (bindingGeneration: number) =>
        registry.retireRunBinding(first.context.runId, bindingGeneration);
      expect(held()).toBe(1);
      retire(first.context.bindingGeneration);
      expect(held()).toBe(0);
      const replacement = send(next);
      await waitFor(() =>
        peer.messages.some(
          (message) =>
            message.type === "host.command" && message.command.commandId === next.commandId,
        ),
      );
      await registry.handle(peer, {
        ...fenceOf(peer),
        type: "runner.command-accepted",
        commandId: next.commandId,
        correlationId: next.correlationId,
      });
      await replacement;
      retire(first.context.bindingGeneration);
      await registry.handle(peer, {
        ...fenceOf(peer),
        type: "runner.command-rejected",
        commandId: first.commandId,
        correlationId: first.correlationId,
        error: { code: "conflict", message: "Old execution no longer exists", retryable: true },
      });
      await refused;
      expect(held()).toBe(1);
      retire(next.context.bindingGeneration);
      expect(held()).toBe(0);
    } finally {
      await registry.close();
    }
  });
  it("takes any number of new Runs while attached, and none once its agents are stopped", async () => {
    const environmentId = createId("environment");
    const registry = new RunnerRegistry({
      hooks: { authorize: vi.fn(async () => undefined), onEvent: vi.fn(commitThrough) },
    });
    const peer = new MemoryRunnerPeer("runner");
    const identity = hello(createId("runner"), environmentId, "boot-1");
    try {
      expect(registry.takesNewRuns(environmentId)).toBe(false);
      await registerAttached(
        registry,
        { ...identity, capabilities: [...identity.capabilities, "runner-agent-stop-v1"] },
        peer,
      );
      // Three Runs of three tasks on their way to one Runner: none keeps the next out.
      for (let index = 0; index < 3; index += 1)
        void registry
          .dispatch(executeCommand(environmentId), new AbortController().signal)
          .catch(() => undefined);
      await waitFor(
        () => peer.messages.filter((message) => message.type === "host.command").length === 3,
      );
      expect(registry.takesNewRuns(environmentId)).toBe(true);
      await registry.handle(peer, {
        ...fenceOf(peer),
        stoppedAt: new Date().toISOString(),
        type: "runner.agents.stopped",
      });
      expect(registry.takesNewRuns(environmentId)).toBe(false);
    } finally {
      await registry.close();
    }
  });
  it("refuses a Run announced for an environment the Runner does not serve", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onAttach: vi.fn(async () => []),
      onDisconnect: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
    });
    const environmentId = createId("environment");
    const foreign = executeCommand(createId("environment"));
    const peer = new MemoryRunnerPeer("runner");
    await registry.register(hello(createId("runner"), environmentId, "boot-1"), peer);
    await expect(
      registry.handle(peer, {
        ...fenceOf(peer),
        complete: true,
        executions: [
          {
            bindingGeneration: 1,
            environmentId: foreign.environmentId,
            nextOrdinal: 0,
            runId: foreign.context.runId,
            terminal: false,
            threadId: foreign.context.threadId,
          },
        ],
        type: "runner.executions.attach",
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(hooks.onAttach).not.toHaveBeenCalled();
    expect(registry.isAttached(environmentId)).toBe(false);
  });
  it("retains execution ownership when the acknowledgement is lost", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onDisconnect: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
      commandAckTimeoutMs: 5,
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), peer);
    const command = executeCommand(environmentId);
    await expect(registry.dispatch(command, new AbortController().signal)).rejects.toMatchObject({
      disposition: "uncertain",
    });
    await waitFor(() => hooks.onDisconnect.mock.calls.length === 1);
    expect(peer.closed).toMatchObject({
      code: 1011,
    });
    expect(hooks.onDisconnect).toHaveBeenCalledWith(
      expect.objectContaining({
        runnerId,
      }),
      {
        reason: "lost",
        runIds: [command.context.runId],
        triggerOccurrenceIds: [],
      },
    );
  });
  it("forwards live progress only for a Run this connection was dispatched, under its binding", async () => {
    const onLive = vi.fn();
    const registry = new RunnerRegistry({
      commandAckTimeoutMs: 1_000,
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
        onLive,
      },
    });
    const ownerEnvironment = createId("environment");
    const owner = new MemoryRunnerPeer("owner");
    await registerAttached(
      registry,
      hello(createId("runner"), ownerEnvironment, "boot-owner"),
      owner,
    );
    const command = executeCommand(ownerEnvironment);
    void registry.dispatch(command, new AbortController().signal).catch(() => undefined);
    await waitFor(() => owner.messages.some((message) => message.type === "host.command"));
    await registry.handle(owner, {
      ...fenceOf(owner),
      commandId: command.commandId,
      correlationId: command.correlationId,
      type: "runner.command-accepted",
    });
    const { runId, threadId } = command.context;
    const progress = (
      overrides: {
        threadId?: typeof threadId;
      } = {},
    ) => ({
      items: [
        {
          at: 0,
          op: "append" as const,
          stream: "assistant" as const,
          text: "Hello",
        },
      ],
      runId,
      threadId: overrides.threadId ?? threadId,
    });

    // Another Runner cannot claim the Run by reporting it in a heartbeat.
    const intruderEnvironment = createId("environment");
    const intruder = new MemoryRunnerPeer("intruder");
    await registerAttached(
      registry,
      hello(createId("runner"), intruderEnvironment, "boot-x"),
      intruder,
    );
    await registry.handle(intruder, {
      ...fenceOf(intruder),
      activeRunIds: [runId],
      activeTriggerOccurrenceIds: [],
      activeWatchActivationIds: [],
      sentAt: new Date().toISOString(),
      type: "runner.heartbeat",
    });
    await registry.handle(intruder, {
      ...fenceOf(intruder),
      bindingGeneration: 1,
      environmentId: intruderEnvironment,
      progress: progress(),
      type: "runner.live",
    });
    // The owner's own frames must match the binding and placement it was sent.
    await registry.handle(owner, {
      ...fenceOf(owner),
      bindingGeneration: 2,
      environmentId: ownerEnvironment,
      progress: progress(),
      type: "runner.live",
    });
    await registry.handle(owner, {
      ...fenceOf(owner),
      bindingGeneration: 1,
      environmentId: ownerEnvironment,
      progress: progress({
        threadId: createId("thread"),
      }),
      type: "runner.live",
    });
    expect(onLive).not.toHaveBeenCalled();
    await registry.handle(owner, {
      ...fenceOf(owner),
      bindingGeneration: 1,
      environmentId: ownerEnvironment,
      progress: progress(),
      type: "runner.live",
    });
    expect(onLive).toHaveBeenCalledTimes(1);
  });
  it("replaces heartbeat observations without erasing Host-dispatched ownership", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onDisconnect: vi.fn(
        async (_identity: RunnerIdentity, _scope: RunnerDisconnectScope) => undefined,
      ),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
      commandAckTimeoutMs: 1_000,
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const dispatched = executeCommand(environmentId);
    const dispatch = registry.dispatch(dispatched, new AbortController().signal);
    const rejected = expect(dispatch).rejects.toMatchObject({
      disposition: "uncertain",
    });
    await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
    const firstObserved = createId("run");
    const latestObserved = createId("run");
    await registry.handle(peer, {
      ...fenceOf(peer),
      activeRunIds: [firstObserved],
      activeTriggerOccurrenceIds: [],
      activeWatchActivationIds: [],
      sentAt: new Date().toISOString(),
      type: "runner.heartbeat",
    });
    await registry.handle(peer, {
      ...fenceOf(peer),
      activeRunIds: [latestObserved],
      activeTriggerOccurrenceIds: [],
      activeWatchActivationIds: [],
      // Heartbeat timestamps must advance, or a replayed one would renew a
      // lease on behalf of a Runner that stopped answering.
      sentAt: new Date(Date.now() + 1_000).toISOString(),
      type: "runner.heartbeat",
    });
    registry.disconnect(peer);
    await waitFor(() => hooks.onDisconnect.mock.calls.length === 1);
    expect(hooks.onDisconnect.mock.calls[0]?.[1]).toEqual({
      reason: "lost",
      runIds: [dispatched.context.runId, latestObserved],
      triggerOccurrenceIds: [],
    });
    expect(hooks.onDisconnect.mock.calls[0]?.[1]?.runIds).not.toContain(firstObserved);
    await rejected;
  });
  it("keeps a computer's live facts from its latest heartbeat in memory, and forgets them with the connection", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onDisconnect: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
      onHeartbeat: vi.fn(async () => []),
    };
    const registry = new RunnerRegistry({ commandAckTimeoutMs: 1_000, hooks });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    const computer = hello(runnerId, environmentId, "boot-1");
    await registerAttached(
      registry,
      { ...computer, capabilities: [...computer.capabilities, "workspace-disk-v1"] },
      peer,
    );
    expect(peer.messages[0]).toMatchObject({ acceptsWorkspaceDisk: true });
    const disk = { freeBytes: 0, folders: [{ name: "private project", bytes: 1234 }] };
    let sentAt = Date.now();
    const heartbeat = (machine?: RunnerMachineFacts) =>
      registry.handle(peer, {
        ...fenceOf(peer),
        activeRunIds: [],
        activeTriggerOccurrenceIds: [],
        activeWatchActivationIds: [],
        ...(machine ? { machine, workspaceDisk: disk } : {}),
        sentAt: new Date((sentAt += 1_000)).toISOString(),
        type: "runner.heartbeat",
      });
    const laptop: RunnerMachineFacts = {
      cpuCount: 10,
      loadAverage1m: 2.35,
      memoryAvailableBytes: 6 * 1024 ** 3,
      memoryTotalBytes: 16 * 1024 ** 3,
      power: { batteryPercent: 84, source: "battery" },
    };

    // Connected, but nothing said yet.
    expect(registry.liveMachineFacts(runnerId)).toBeUndefined();
    await heartbeat(laptop);
    expect(registry.workspaceDisk(environmentId)).toEqual(disk);
    expect(registry.liveMachineFacts(runnerId)).toEqual({ ...laptop, runningTasks: 0 });

    // The Runs counted are the ones the Host dispatched to this computer.
    const dispatched = executeCommand(environmentId);
    const dispatch = registry.dispatch(dispatched, new AbortController().signal);
    const settled = expect(dispatch).rejects.toMatchObject({ disposition: "uncertain" });
    await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
    expect(registry.liveMachineFacts(runnerId)).toEqual({ ...laptop, runningTasks: 1 });

    // Each heartbeat replaces the facts; one without them clears them.
    const plugged = {
      ...laptop,
      memoryAvailableBytes: 1024 ** 3,
      power: { source: "ac" as const },
    };
    await heartbeat(plugged);
    expect(registry.liveMachineFacts(runnerId)).toEqual({ ...plugged, runningTasks: 1 });
    await heartbeat();
    expect(registry.workspaceDisk(environmentId)).toBeUndefined();
    expect(registry.liveMachineFacts(runnerId)).toBeUndefined();
    await heartbeat(laptop);
    expect(registry.liveMachineFacts(runnerId)).toMatchObject({ cpuCount: 10, runningTasks: 1 });
    // The facts are the connection's alone: the heartbeat hook, which reaches the database
    // when Runs are active, never hears about them.
    expect(hooks.onHeartbeat).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(hooks.onHeartbeat.mock.calls)).not.toContain("private project");
    expect(JSON.stringify(hooks.onHeartbeat.mock.calls)).not.toContain("memoryTotalBytes");

    registry.disconnect(peer);
    await waitFor(() => hooks.onDisconnect.mock.calls.length === 1);
    await settled;
    expect(registry.liveMachineFacts(runnerId)).toBeUndefined();

    // A new connection starts with nothing until its own heartbeat speaks.
    const next = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(runnerId, environmentId, "boot-2"), next);
    expect(registry.isRunnerConnected(runnerId)).toBe(true);
    expect(registry.liveMachineFacts(runnerId)).toBeUndefined();
  });
  it("does not report live facts once a silent connection's lease has lapsed", async () => {
    let now = Date.now();
    const registry = new RunnerRegistry({
      connectionLeaseMs: 60_000,
      hooks: {
        authorize: vi.fn(async () => undefined),
        onDisconnect: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
      now: () => now,
    });
    const runnerId = createId("runner");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(runnerId, createId("environment"), "boot-1"), peer);
    await registry.handle(peer, {
      ...fenceOf(peer),
      activeRunIds: [],
      activeTriggerOccurrenceIds: [],
      activeWatchActivationIds: [],
      machine: { cpuCount: 2, memoryAvailableBytes: 1024 ** 3, memoryTotalBytes: 2 * 1024 ** 3 },
      sentAt: new Date(now + 1).toISOString(),
      type: "runner.heartbeat",
    });
    expect(registry.liveMachineFacts(runnerId)).toMatchObject({ cpuCount: 2, runningTasks: 0 });
    now += 60_001;
    expect(registry.liveMachineFacts(runnerId)).toBeUndefined();
    await registry.close();
  });
  it("retries disconnect recovery without losing the exact ownership scope", async () => {
    const environmentId = createId("environment");
    const command = executeCommand(environmentId);
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onDisconnect: vi
        .fn<(_identity: RunnerIdentity, scope: RunnerDisconnectScope) => Promise<void>>()
        .mockRejectedValueOnce(new Error("database temporarily unavailable"))
        .mockResolvedValue(undefined),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
      commandAckTimeoutMs: 1_000,
    });
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);
    const dispatch = registry.dispatch(command, new AbortController().signal);
    const rejected = expect(dispatch).rejects.toMatchObject({
      disposition: "uncertain",
    });
    await waitFor(() => peer.messages.some((message) => message.type === "host.command"));
    registry.disconnect(peer);
    await vi.waitFor(() => expect(hooks.onDisconnect).toHaveBeenCalledTimes(2), {
      timeout: 2_000,
    });
    expect(hooks.onDisconnect.mock.calls[0]?.[1]).toEqual({
      reason: "lost",
      runIds: [command.context.runId],
      triggerOccurrenceIds: [],
    });
    expect(hooks.onDisconnect.mock.calls[1]?.[1]).toEqual(hooks.onDisconnect.mock.calls[0]?.[1]);
    await rejected;
  });
  it("drains a disconnect hook already running when close begins", async () => {
    let finishRecovery!: () => void;
    const hook = new Promise<void>((resolve) => {
      finishRecovery = resolve;
    });
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onDisconnect: vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error("temporary recovery failure"))
        .mockImplementation(async () => hook),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), peer);
    registry.disconnect(peer);
    await vi.waitFor(() => expect(hooks.onDisconnect).toHaveBeenCalledTimes(2), {
      timeout: 1_000,
    });
    const closing = registry.close();
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    finishRecovery();
    await expect(closing).resolves.toBeUndefined();
    expect(hooks.onDisconnect).toHaveBeenCalledTimes(2);
    registry.disconnect(peer);
    await Promise.resolve();
    expect(hooks.onDisconnect).toHaveBeenCalledTimes(2);
  });
  it("scopes delayed disconnect recovery to work owned by the old connection", async () => {
    let releaseFirstDisconnect!: () => void;
    const firstDisconnect = new Promise<void>((resolve) => {
      releaseFirstDisconnect = resolve;
    });
    let disconnectCount = 0;
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onDisconnect: vi.fn(async (_identity: RunnerIdentity, _scope: RunnerDisconnectScope) => {
        disconnectCount += 1;
        if (disconnectCount === 1) await firstDisconnect;
      }),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
      commandAckTimeoutMs: 1_000,
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const firstPeer = new MemoryRunnerPeer("first");
    await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), firstPeer);
    const firstCommand = executeCommand(environmentId);
    const firstDispatch = registry.dispatch(firstCommand, new AbortController().signal);
    const firstRejected = expect(firstDispatch).rejects.toMatchObject({
      disposition: "uncertain",
    });
    await waitFor(() => firstPeer.messages.some((message) => message.type === "host.command"));
    registry.disconnect(firstPeer);
    await waitFor(() => hooks.onDisconnect.mock.calls.length === 1);
    await firstRejected;
    const secondPeer = new MemoryRunnerPeer("second");
    const secondIdentity = {
      ...hello(runnerId, environmentId, "boot-1"),
      connectionGeneration: 2,
      connectionId: "rcn_00000000-0000-4000-8000-000000000002" as RunnerIdentity["connectionId"],
    };
    await registerAttached(registry, secondIdentity, secondPeer);
    const secondCommand = executeCommand(environmentId);
    const secondController = new AbortController();
    const secondDispatch = registry.dispatch(secondCommand, secondController.signal);
    const secondRejected = expect(secondDispatch).rejects.toMatchObject({
      disposition: "uncertain",
    });
    await waitFor(() => secondPeer.messages.some((message) => message.type === "host.command"));
    expect(hooks.onDisconnect.mock.calls[0]).toEqual([
      expect.objectContaining({
        connectionGeneration: 1,
        runnerId,
      }),
      {
        reason: "lost",
        runIds: [firstCommand.context.runId],
        triggerOccurrenceIds: [],
      },
    ]);
    expect(hooks.onDisconnect.mock.calls[0]?.[1]?.runIds).not.toContain(
      secondCommand.context.runId,
    );
    secondController.abort(new Error("test complete"));
    await secondRejected;
    releaseFirstDisconnect();
    await registry.close();
  });
  it("rolls registration back when the welcome cannot be delivered", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onDisconnect: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new RejectingRunnerPeer("runner");
    await expect(registry.register(hello(runnerId, environmentId, "boot-1"), peer)).rejects.toThrow(
      "welcome failed",
    );
    expect(registry.isAvailable(environmentId)).toBe(false);
    expect(registry.identityForEnvironment(environmentId)).toBeUndefined();
    expect(peer.closed).toMatchObject({
      code: 1011,
    });
    expect(hooks.onDisconnect).toHaveBeenCalledTimes(1);
  });
  it("does not complete registration after the peer disconnects during welcome", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onDisconnect: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      hooks,
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    let peer!: MemoryRunnerPeer;
    peer = new MemoryRunnerPeer("runner", () => registry.disconnect(peer));
    await expect(registry.register(hello(runnerId, environmentId, "boot-1"), peer)).rejects.toThrow(
      "disconnected before registration completed",
    );
    expect(registry.isAvailable(environmentId)).toBe(false);
    expect(hooks.onDisconnect).toHaveBeenCalledTimes(1);
  });
  it("announces a registration only once the Runner is reachable", async () => {
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    const available: Record<string, boolean> = {};
    let welcomed = false;
    let registry!: RunnerRegistry;
    const hooks = {
      authorize: vi.fn(async () => {
        available.authorize = registry.isAvailable(environmentId);
      }),
      onEvent: vi.fn(commitThrough),
      onRegistered: vi.fn(async () => {
        available.registered = registry.isAvailable(environmentId);
        welcomed = peer.messages.some((message) => message.type === "host.welcome");
      }),
    };
    registry = new RunnerRegistry({
      hooks,
    });
    await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), peer);
    await waitFor(() => hooks.onRegistered.mock.calls.length === 1);
    expect(available).toEqual({
      authorize: false,
      registered: true,
    });
    expect(welcomed).toBe(true);
    expect(hooks.onRegistered).toHaveBeenCalledWith(
      expect.objectContaining({
        bootId: "boot-1",
        runnerId,
      }),
    );
    await registry.close();
  });
  it("keeps a Runner connected when its registration hook fails", async () => {
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
      onRegistered: vi.fn(async () => {
        throw new Error("Harness catalog capture failed");
      }),
    };
    const registry = new RunnerRegistry({
      hooks,
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await expect(
      registry.register(hello(runnerId, environmentId, "boot-1"), peer),
    ).resolves.toMatchObject({
      bootId: "boot-1",
    });
    await waitFor(() => hooks.onRegistered.mock.calls.length === 1);
    expect(registry.isAvailable(environmentId)).toBe(true);
    expect(peer.closed).toBeUndefined();
    await registry.close();
  });
  describe("harness catalogs", () => {
    /** One profile definition, shaped exactly as both catalog messages carry it. */
    function definition(id: ReturnType<typeof createId<"harnessInstance">>) {
      return {
        config: {},
        driverKind: HarnessIdSchema.parse("native"),
        id,
        name: "Opensteer",
        runtimeRevision: 1,
        sourceId: "native",
        stateKind: "isolated",
      } as const;
    }
    async function attached(
      onHarnessCatalogInvalidated?: RunnerRegistryHooks["onHarnessCatalogInvalidated"],
      targetedInspection = false,
      onRunDispatchAvailable?: RunnerRegistryHooks["onRunDispatchAvailable"],
      capabilities: RunnerIdentity["capabilities"] = ["filesystem"],
    ) {
      const hooks = {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
        ...(onRunDispatchAvailable ? { onRunDispatchAvailable } : {}),
        ...(onHarnessCatalogInvalidated
          ? {
              onHarnessCatalogInvalidated,
            }
          : {}),
      };
      const registry = new RunnerRegistry({
        hooks,
      });
      const environmentId = createId("environment");
      const peer = new MemoryRunnerPeer("runner");
      const identity = {
        ...hello(createId("runner"), environmentId, "boot-1"),
        capabilities,
      };
      if (targetedInspection && identity.modules.agents) {
        identity.modules.agents.reconcileHarnessInspection = 1;
      }
      await registerAttached(registry, identity, peer);
      // The handshake's welcome shares the peer's message log, so catalog
      // traffic is read on its own rather than by absolute position.
      const catalogs = () =>
        peer.messages.filter(
          (message) =>
            message.type === "host.inspect-harnesses" ||
            message.type === "host.reconcile-harnesses",
        );
      const answer = async (
        index: number,
        status:
          "authentication-required" | "error" | "preparing" | "ready" | "unavailable" = "ready",
        modelId = "gpt-5.6-sol",
      ) => {
        const request = catalogs()[index];
        if (!request) throw new Error("No catalog request was sent");
        const inspected = request.harnesses.filter(
          (harness) =>
            request.type !== "host.reconcile-harnesses" ||
            request.inspect === undefined ||
            request.inspect.includes(harness.id),
        );
        await registry.handle(peer, {
          ...fenceOf(peer),
          catalogs: inspected.map((harness) =>
            HarnessInstanceCatalogSchema.parse(
              status !== "ready"
                ? {
                    connections: [],
                    detail: `Preparing ${harness.name}…`,
                    driverKind: harness.driverKind,
                    harnessInstanceId: harness.id,
                    models: [],
                    setupMethods: [],
                    status,
                  }
                : {
                    connections: [],
                    continuationIdentity: {
                      continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
                      driverKind: harness.driverKind,
                    },
                    driverKind: harness.driverKind,
                    harnessInstanceId: harness.id,
                    models: [
                      {
                        displayName: modelId,
                        isDefault: true,
                        modelId,
                        options: [],
                        providerId: "openai",
                      },
                    ],
                    setupMethods: [],
                    status,
                    steering: false,
                  },
            ),
          ),
          requestId: request.requestId,
          type: "runner.harness-catalog",
        });
      };
      return {
        identity,
        answer,
        catalogs,
        environmentId,
        peer,
        registry,
      };
    }
    it("refreshes a live driver's metadata without replacing its installation or connection", async () => {
      const { registry, peer, environmentId } = await attached();
      try {
        const before = registry.identityForEnvironment(environmentId)!;
        const driver = before.modules.agents!.harnessDrivers[0]!;
        const installation = {
          scope: "all",
          update: "current",
          version: "1.0.0",
          latestVersion: "1.0.0",
        } as const;
        await registry.handle(peer, {
          ...fenceOf(peer),
          type: "runner.harness-installation",
          driverKind: driver.driverKind,
          installation,
        });
        const changes = {
          driverKind: driver.driverKind,
          sources: harnessSources("google", "Google"),
          managedRuntime: { kind: "downloaded", version: "1.5.32" },
          steering: true,
        } as const;
        await registry.handle(peer, {
          ...fenceOf(peer),
          type: "runner.harness-driver",
          ...changes,
        });
        const after = registry.identityForEnvironment(environmentId)!;
        expect(after.connectionId).toBe(before.connectionId);
        expect(after.modules.agents!.harnessDrivers).toEqual([
          { ...driver, installation, ...changes },
        ]);
      } finally {
        await registry.close();
      }
    });

    it("requires a live Runner observation before caching and coalesces concurrent callers onto one inspection", async () => {
      const { answer, catalogs, environmentId, registry } = await attached(undefined, true);
      try {
        const harness = definition(createId("harnessInstance"));
        expect(registry.cachedHarnessCatalog(environmentId, harness)).toBeUndefined();

        // A background revalidation and a first-turn dispatch requesting the same
        // profile share a single live inspection without waiting on unrelated profiles.
        const background = registry.inspectHarnesses(
          environmentId,
          [harness],
          AbortSignal.timeout(2_000),
          { fresh: true },
        );
        const dispatch = registry.inspectHarnesses(
          environmentId,
          [harness],
          AbortSignal.timeout(2_000),
        );
        await vi.waitFor(() => expect(catalogs()).toHaveLength(1));
        await answer(0, "ready", "live-model");
        const [bgCatalogs, dispatchCatalogs] = await Promise.all([background, dispatch]);
        expect(bgCatalogs[0]?.models[0]?.modelId).toBe("live-model");
        expect(dispatchCatalogs[0]).toEqual(bgCatalogs[0]);
        expect(registry.cachedHarnessCatalog(environmentId, harness)).toEqual(bgCatalogs[0]);
      } finally {
        await registry.close();
      }
    });
    it("coalesces single-profile inspectHarnesses onto an in-flight selective reconcileHarnesses (H1/M1)", async () => {
      const { answer, catalogs, environmentId, registry } = await attached(undefined, true);
      try {
        const first = definition(createId("harnessInstance"));
        const second = definition(createId("harnessInstance"));
        const signal = AbortSignal.timeout(2_000);
        const reconcile = registry.reconcileHarnesses(environmentId, [first, second], signal, [
          first.id,
        ]);
        await vi.waitFor(() => expect(catalogs()).toHaveLength(1));
        const dispatch = registry.inspectHarnesses(environmentId, [first], signal);
        // Must reuse the in-flight selective reconciliation rather than issuing a second wire frame.
        await new Promise((resolve) => setImmediate(resolve));
        expect(catalogs()).toHaveLength(1);
        await answer(0, "ready", "coalesced-model");
        const [reconciled, inspected] = await Promise.all([reconcile, dispatch]);
        expect(inspected).toEqual(reconciled);
        expect(inspected[0]?.models[0]?.modelId).toBe("coalesced-model");
      } finally {
        await registry.close();
      }
    });
    it("bounds concurrent in-flight catalog wire requests per connection across 70 profiles (H2)", async () => {
      const { answer, catalogs, environmentId, registry } = await attached(undefined, true);
      try {
        const profiles = Array.from({ length: 70 }, () => definition(createId("harnessInstance")));
        const signal = AbortSignal.timeout(5_000);
        const allRequests = Promise.all(
          profiles.map((profile) =>
            registry.inspectHarnesses(environmentId, [profile], signal, { fresh: true }),
          ),
        );
        let answered = 0;
        let maxConcurrentOnWire = 0;
        while (answered < 70) {
          await vi.waitFor(() => expect(catalogs().length).toBeGreaterThan(answered));
          const inFlightNow = catalogs().length - answered;
          maxConcurrentOnWire = Math.max(maxConcurrentOnWire, inFlightNow);
          expect(inFlightNow).toBeLessThanOrEqual(8);
          await answer(answered, "ready", `model-${answered}`);
          answered += 1;
        }
        const results = await allRequests;
        expect(results).toHaveLength(70);
        expect(maxConcurrentOnWire).toBe(8);
      } finally {
        await registry.close();
      }
    });
    it("keeps abandoned sent requests counted against wire concurrency until late replies arrive (H2)", async () => {
      const { answer, catalogs, environmentId, registry } = await attached(undefined, true);
      try {
        const profiles = Array.from({ length: 70 }, () => definition(createId("harnessInstance")));
        const controllers = profiles.map(() => new AbortController());
        const calls = profiles.map((profile, index) =>
          registry
            .inspectHarnesses(environmentId, [profile], controllers[index]!.signal, { fresh: true })
            .catch(() => "aborted"),
        );
        // Wait until all 8 wire slots are filled.
        await vi.waitFor(() => expect(catalogs()).toHaveLength(8));
        // Cancel all 70 callers before any Runner reply arrives.
        for (const controller of controllers) controller.abort(new Error("deadline"));
        await Promise.all(calls);
        await new Promise<void>((resolve) => setImmediate(resolve));
        // Still only 8 requests ever reached the wire; cancelled queued waiters never sent.
        expect(catalogs()).toHaveLength(8);

        // Start a 9th request: it must stay queued until one abandoned wire reply arrives.
        const freshProfile = definition(createId("harnessInstance"));
        const nextRequest = registry.inspectHarnesses(
          environmentId,
          [freshProfile],
          AbortSignal.timeout(2_000),
          { fresh: true },
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(catalogs()).toHaveLength(8);

        // Deliver the earliest late reply: accepted/dropped without a stale error AND frees slot 1.
        await expect(answer(0, "ready", "late-0")).resolves.toBeUndefined();
        await vi.waitFor(() => expect(catalogs()).toHaveLength(9));
        await answer(8, "ready", "fresh-model");
        const freshResult = await nextRequest;
        expect(freshResult[0]?.status).toBe("ready");

        // Remaining 7 late replies are also cleanly dropped without stale-request errors.
        for (let i = 1; i < 8; i += 1) {
          await expect(answer(i, "ready", `late-${i}`)).resolves.toBeUndefined();
        }
      } finally {
        await registry.close();
      }
    });
    it("promotes queued background work to the front when an interactive (including fresh) caller joins it (H2)", async () => {
      const { answer, catalogs, environmentId, registry } = await attached(undefined, true);
      try {
        const profiles = Array.from({ length: 70 }, () => definition(createId("harnessInstance")));
        const signal = AbortSignal.timeout(5_000);
        const background = profiles.map((profile) =>
          registry.inspectHarnesses(environmentId, [profile], signal, {
            fresh: true,
            priority: "background",
          }),
        );
        // Wait for slots 0..7 to reach the wire; profiles 68 & 69 sit at the back of the queue.
        await vi.waitFor(() => expect(catalogs()).toHaveLength(8));
        // Interactive cached read joins queued profile 69 and promotes it.
        const interactive = registry.inspectHarnesses(environmentId, [profiles[69]!], signal);
        // Interactive explicit fresh refresh (HTTP refresh button) joins queued profile 68 and promotes it too.
        const interactiveFresh = registry.inspectHarnesses(environmentId, [profiles[68]!], signal, {
          fresh: true,
        });
        // Answering slot 0 must dispatch profile 69 next (9th on wire, not 70th).
        await answer(0, "ready", "m0");
        await vi.waitFor(() => expect(catalogs()).toHaveLength(9));
        expect(catalogs()[8]?.harnesses[0]?.id).toBe(profiles[69]!.id);
        // Answering slot 1 must dispatch profile 68 next (10th on wire, not 69th).
        await answer(1, "ready", "m1");
        await vi.waitFor(() => expect(catalogs()).toHaveLength(10));
        expect(catalogs()[9]?.harnesses[0]?.id).toBe(profiles[68]!.id);
        await answer(8, "ready", "m69");
        await answer(9, "ready", "m68");
        expect((await interactive)[0]?.harnessInstanceId).toBe(profiles[69]!.id);
        expect((await interactiveFresh)[0]?.harnessInstanceId).toBe(profiles[68]!.id);

        // Drain the rest cleanly.
        for (let answered = 2; answered < 70; answered += 1) {
          if (answered === 8 || answered === 9) continue;
          await vi.waitFor(() => expect(catalogs().length).toBeGreaterThan(answered));
          await answer(answered, "ready", `m${answered}`);
        }
        await Promise.all(background);
      } finally {
        await registry.close();
      }
    });
    it("rejects pre-aborted and synchronously cancelled queued callers without consuming wire slots while keeping live waiters intact (H2)", async () => {
      const { answer, catalogs, environmentId, registry } = await attached(undefined, true);
      try {
        const preAborted = new AbortController();
        preAborted.abort(new Error("already aborted"));
        const p0 = definition(createId("harnessInstance"));
        await expect(
          registry.inspectHarnesses(environmentId, [p0], preAborted.signal, { fresh: true }),
        ).rejects.toThrow("already aborted");
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(catalogs()).toHaveLength(0);

        // Fill all 8 slots, then queue profile #8 (single caller) and profile #9 (two waiters).
        const profiles = Array.from({ length: 10 }, () => definition(createId("harnessInstance")));
        const signal = AbortSignal.timeout(5_000);
        const initial = profiles.slice(0, 8).map((profile) =>
          registry.inspectHarnesses(environmentId, [profile], signal, {
            fresh: true,
            priority: "background",
          }),
        );
        await vi.waitFor(() => expect(catalogs()).toHaveLength(8));

        const singleAbort = new AbortController();
        const queuedSingle = registry.inspectHarnesses(
          environmentId,
          [profiles[8]!],
          singleAbort.signal,
          { fresh: true, priority: "background" },
        );
        const siblingAbort = new AbortController();
        const queuedSharedA = registry.inspectHarnesses(
          environmentId,
          [profiles[9]!],
          siblingAbort.signal,
          { fresh: true, priority: "background" },
        );
        const queuedSharedB = registry.inspectHarnesses(environmentId, [profiles[9]!], signal, {
          fresh: true,
          priority: "background",
        });

        // Answer slot 0 (granting queuedSingle synchronously) and abort singleAbort in the SAME turn.
        // Synchronous waiter abandonment must release the slot to queuedShared without sending profiles[8].
        const answerZero = answer(0, "ready", "m0");
        singleAbort.abort(new Error("cancelled right after grant"));
        await answerZero;
        await expect(queuedSingle).rejects.toThrow("cancelled right after grant");
        await vi.waitFor(() => expect(catalogs()).toHaveLength(9));
        expect(catalogs()[8]?.harnesses[0]?.id).toBe(profiles[9]!.id);

        // Aborting one of two shared waiters leaves the live sibling waiter completing cleanly.
        siblingAbort.abort(new Error("one waiter left"));
        await expect(queuedSharedA).rejects.toThrow("one waiter left");
        await answer(8, "ready", "m9");
        expect((await queuedSharedB)[0]?.harnessInstanceId).toBe(profiles[9]!.id);

        for (let i = 1; i < 8; i += 1) {
          await answer(i, "ready", `m${i}`);
        }
        await Promise.all(initial);
      } finally {
        await registry.close();
      }
    });
    it("does not send to a detached peer when disconnect races slot grant (H2)", async () => {
      const { answer, catalogs, environmentId, peer, registry } = await attached(undefined, true);
      try {
        const profiles = Array.from({ length: 9 }, () => definition(createId("harnessInstance")));
        const signal = AbortSignal.timeout(2_000);
        const requests = profiles.map((profile) =>
          registry.inspectHarnesses(environmentId, [profile], signal, { fresh: true }),
        );
        await vi.waitFor(() => expect(catalogs()).toHaveLength(8));
        const sendSpy = vi.spyOn(peer, "send");
        // Answer request 0 (granting the slot to queued profile #8) and disconnect immediately
        // in the same turn before the granted microtask resumes.
        const answerPromise = answer(0, "ready", "m0");
        registry.disconnect(peer);
        await answerPromise.catch(() => undefined);
        // Queued request #8 must reject promptly and NEVER call peer.send on the detached peer.
        await expect(requests[8]).rejects.toThrow(/disconnect/i);
        expect(sendSpy).not.toHaveBeenCalled();
        await Promise.allSettled(requests);
      } finally {
        await registry.close();
      }
    });
    it("rejects failed explicit reconciliation acknowledgements even for empty environments and records confirmed ones (H3)", async () => {
      const { catalogs, environmentId, peer, registry } = await attached(undefined, true);
      try {
        const signal = AbortSignal.timeout(2_000);
        const failedEmpty = registry.reconcileHarnesses(environmentId, [], signal, []);
        await vi.waitFor(() => expect(catalogs()).toHaveLength(1));
        await registry.handle(peer, {
          ...fenceOf(peer),
          catalogs: [],
          reconciled: false,
          requestId: catalogs()[0]!.requestId,
          type: "runner.harness-catalog",
        });
        await expect(failedEmpty).rejects.toMatchObject({
          code: "harness_error",
          retryable: true,
        });
        expect(registry.isReconciliationConfirmed(environmentId, [])).toBe(false);

        const succeededEmpty = registry.reconcileHarnesses(environmentId, [], signal, []);
        await vi.waitFor(() => expect(catalogs()).toHaveLength(2));
        await registry.handle(peer, {
          ...fenceOf(peer),
          catalogs: [],
          reconciled: true,
          requestId: catalogs()[1]!.requestId,
          type: "runner.harness-catalog",
        });
        await expect(succeededEmpty).resolves.toEqual([]);
        expect(registry.isReconciliationConfirmed(environmentId, [])).toBe(true);
      } finally {
        await registry.close();
      }
    });
    it.each([true, false])(
      "gates targeted reconcile inspections on Runner support (%s)",
      async (supported) => {
        const { answer, catalogs, environmentId, registry } = await attached(undefined, supported);
        try {
          const first = definition(createId("harnessInstance"));
          const second = definition(createId("harnessInstance"));
          const signal = AbortSignal.timeout(2_000);
          const request = registry.reconcileHarnesses(environmentId, [first, second], signal, [
            second.id,
          ]);
          await vi.waitFor(() => expect(catalogs()).toHaveLength(1));
          expect(catalogs()[0]).toMatchObject({
            harnesses: [first, second],
          });
          expect(catalogs()[0]).toEqual(
            expect.objectContaining(
              supported
                ? {
                    inspect: [second.id],
                  }
                : {},
            ),
          );
          if (!supported) expect(catalogs()[0]).not.toHaveProperty("inspect");
          const inspection = registry.inspectHarnesses(environmentId, [first], signal);
          await vi.waitFor(() => expect(catalogs()).toHaveLength(2));
          await answer(1);
          await inspection;
          await answer(0);
          expect((await request).map((catalog) => catalog.harnessInstanceId)).toEqual(
            supported ? [second.id] : [first.id, second.id],
          );
          const retirement = registry.reconcileHarnesses(environmentId, [first], signal, []);
          await vi.waitFor(() => expect(catalogs()).toHaveLength(3));
          if (supported) {
            const recapture = registry.inspectHarnesses(environmentId, [first], signal, {
              fresh: true,
            });
            await vi.waitFor(() => expect(catalogs()).toHaveLength(4));
            await answer(3);
            await expect(recapture).resolves.toHaveLength(1);
          }
          await answer(2);
          expect(await retirement).toHaveLength(supported ? 0 : 1);
        } finally {
          await registry.close();
        }
      },
    );
    it.each(["ready", "preparing"] as const)(
      "does not let an older full catalog overwrite a newer %s observation",
      async (status) => {
        const { answer, catalogs, environmentId, registry } = await attached(undefined, true);
        try {
          const first = definition(createId("harnessInstance"));
          const second = definition(createId("harnessInstance"));
          const signal = AbortSignal.timeout(2_000);
          const full = registry.reconcileHarnesses(environmentId, [first, second], signal);
          await vi.waitFor(() => expect(catalogs()).toHaveLength(1));
          const targeted = registry.inspectHarnesses(environmentId, [first], signal, {
            fresh: true,
          });
          await vi.waitFor(() => expect(catalogs()).toHaveLength(2));
          await answer(1, status, "new-model");
          const latest = (await targeted)[0];
          await answer(0, "ready", "old-model");
          expect((await full)[0]).toEqual(latest);
          expect(registry.catalogForHarness(environmentId, first.id)).toEqual(latest);
          if (status === "preparing") {
            const recapture = registry.inspectHarnesses(environmentId, [first], signal);
            await vi.waitFor(() => expect(catalogs()).toHaveLength(3));
            await answer(2);
            await expect(recapture).resolves.toMatchObject([
              {
                status: "ready",
              },
            ]);
          }
        } finally {
          await registry.close();
        }
      },
    );
    it("keeps what it read of an account through its next key, and not through a sign-in", async () => {
      const { answer, catalogs, environmentId, peer, registry } = await attached();
      const harness = definition(createId("harnessInstance"));
      const { signal } = new AbortController();
      const first = registry.inspectHarnesses(environmentId, [harness], signal);
      await waitFor(() => catalogs().length === 1);
      await answer(0);
      await first;
      for (const renewal of [true, false]) {
        const sent = peer.messages.length;
        const handed = registry.manageHarnessAuthentication(
          environmentId,
          {
            action: "submit",
            driverKind: harness.driverKind,
            harnessInstanceId: harness.id,
            value: "key",
          },
          signal,
          renewal,
        );
        await waitFor(() => peer.messages.length > sent);
        const request = peer.messages[sent]!;
        if (request.type !== "host.harness-authentication") throw new Error("Expected the key");
        await registry.handle(peer, {
          ...fenceOf(peer),
          driverKind: harness.driverKind,
          harnessInstanceId: harness.id,
          requestId: request.requestId,
          state: { status: "ready" },
          type: "runner.harness-authentication",
        });
        await handed;
        expect(registry.cachedHarnessCatalog(environmentId, harness) !== undefined).toBe(renewal);
      }
      await registry.close();
    });
    it("collapses concurrent identical inspections into one round trip", async () => {
      const { answer, catalogs, environmentId, registry } = await attached();
      const harnesses = [definition(createId("harnessInstance"))];
      const signal = new AbortController().signal;
      const first = registry.inspectHarnesses(environmentId, harnesses, signal);
      const second = registry.inspectHarnesses(environmentId, harnesses, signal);
      await waitFor(() => catalogs().length === 1);
      expect(catalogs()[0]?.type).toBe("host.inspect-harnesses");
      await answer(0);
      expect(await first).toEqual(await second);
      // And the cached answer is served without entering any queue at all.
      expect(await registry.inspectHarnesses(environmentId, harnesses, signal)).toHaveLength(1);
      expect(catalogs()).toHaveLength(1);
      await registry.close();
    });
    it("abandons a request every caller gave up on, so the next one asks again", async () => {
      const { answer, catalogs, environmentId, registry } = await attached();
      const harnesses = [definition(createId("harnessInstance"))];
      try {
        const first = new AbortController();
        const joined = new AbortController();
        const dropped = registry.inspectHarnesses(environmentId, harnesses, first.signal);
        const joining = registry.inspectHarnesses(environmentId, harnesses, joined.signal);
        await waitFor(() => catalogs().length === 1);
        first.abort(new Error("first deadline"));
        await expect(dropped).rejects.toThrow("first deadline");
        // One waiter remains, so the request still stands for it.
        joined.abort(new Error("second deadline"));
        await expect(joining).rejects.toThrow("second deadline");
        const retry = registry.inspectHarnesses(
          environmentId,
          harnesses,
          new AbortController().signal,
          {
            fresh: true,
          },
        );
        await waitFor(() => catalogs().length === 2);
        // The slow Runner's late reply to the abandoned request is dropped, not a fault.
        await answer(0);
        await answer(1);
        await expect(retry).resolves.toHaveLength(1);
      } finally {
        await registry.close();
      }
    });
    it("still knows the ready engines of a Runner that slept in its computer's memory, and of no other", async () => {
      for (const comes of ["same", "restarted", "unannounced"] as const) {
        const { answer, catalogs, environmentId, registry, peer, identity } = await attached(
          undefined,
          false,
          undefined,
          [runnerPowerStateCapability],
        );
        const ready = definition(createId("harnessInstance"));
        const failed = definition(createId("harnessInstance"));
        const signal = new AbortController().signal;
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        try {
          for (const [index, [harness, status]] of (
            [
              [ready, "ready"],
              [failed, "error"],
            ] as const
          ).entries()) {
            const inspected = registry.inspectHarnesses(environmentId, [harness], signal);
            await waitFor(() => catalogs().length === index + 1);
            await answer(index, status);
            await inspected;
          }
          if (comes !== "unannounced")
            await registry.handle(peer, { ...fenceOf(peer), type: "runner.power.sleeping" });
          await registry.disconnect(peer);
          // Ten hours asleep are no time to its engines.
          clock.mockReturnValue(start + 10 * 60 * 60_000);
          const next = hello(identity.runnerId, environmentId, "boot-2");
          const back = new MemoryRunnerPeer("back");
          await registerAttached(
            registry,
            comes === "restarted"
              ? next
              : {
                  ...next,
                  bootId: identity.bootId,
                  fence: { ...next.fence, bootId: identity.bootId },
                },
            back,
          );
          expect(registry.cachedHarnessCatalog(environmentId, ready)?.status).toBe(
            comes === "same" ? "ready" : undefined,
          );
          expect(registry.cachedHarnessCatalog(environmentId, failed)).toBeUndefined();
          expect(registry.sleptInMemory(identity.runnerId)).toBe(comes === "same");
        } finally {
          clock.mockRestore();
          await registry.close();
        }
      }
    });
    it("keeps ready catalogs cached across turns and expires unsettled catalogs after 30 seconds", async () => {
      const { answer, catalogs, environmentId, registry } = await attached();
      const readyHarness = definition(createId("harnessInstance"));
      const errorHarness = definition(createId("harnessInstance"));
      const signal = new AbortController().signal;
      try {
        const firstReady = registry.inspectHarnesses(environmentId, [readyHarness], signal);
        await waitFor(() => catalogs().length === 1);
        await answer(0, "ready");
        await firstReady;
        const firstError = registry.inspectHarnesses(environmentId, [errorHarness], signal);
        await waitFor(() => catalogs().length === 2);
        await answer(1, "error");
        await firstError;

        const baseNow = Date.now();
        // 10 minutes later: ready catalog is still cached and readable without a round-trip,
        // while the unsettled error catalog expired after 30 seconds.
        const midClock = vi
          .spyOn(Date, "now")
          .mockReturnValue(baseNow + unsettledHarnessCatalogCacheTtlMs + 600_000);
        try {
          expect(registry.cachedHarnessCatalog(environmentId, readyHarness)?.status).toBe("ready");
          expect(
            registry.cachedHarnessCatalog(environmentId, {
              ...readyHarness,
              runtimeRevision: readyHarness.runtimeRevision + 1,
            }),
          ).toBeUndefined();
          expect(registry.cachedHarnessCatalog(environmentId, errorHarness)).toBeUndefined();
          await expect(
            registry.inspectHarnesses(environmentId, [readyHarness], signal),
          ).resolves.toMatchObject([{ status: "ready" }]);
          expect(catalogs()).toHaveLength(2);
        } finally {
          midClock.mockRestore();
        }

        // Past readyHarnessCatalogCacheTtlMs, ready catalog also expires.
        const lateClock = vi
          .spyOn(Date, "now")
          .mockReturnValue(baseNow + readyHarnessCatalogCacheTtlMs + 1_000);
        try {
          expect(registry.cachedHarnessCatalog(environmentId, readyHarness)).toBeUndefined();
        } finally {
          lateClock.mockRestore();
        }
      } finally {
        await registry.close();
      }
    });
    it.each(["error", "unavailable"] as const)(
      "doubles the %s retry for both convergence and dispatch up to thirty minutes",
      async (status) => {
        const { answer, catalogs, environmentId, registry } = await attached();
        const harness = definition(createId("harnessInstance"));
        const signal = new AbortController().signal;
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        try {
          for (const delay of [30, 60, 120, 240, 480, 960, 1800, 1800]) {
            const index = catalogs().length;
            const pending = registry.inspectHarnesses(environmentId, [harness], signal, {
              fresh: true,
              priority: "background",
            });
            await waitFor(() => catalogs().length === index + 1);
            await answer(index, status);
            const [catalog] = await pending;
            const at = now + delay * 1_000;
            expect(registry.harnessCatalogRetryAt(environmentId, catalog!)).toBe(at);
            clock.mockReturnValue(at - 1);
            await expect(
              registry.inspectHarnesses(environmentId, [harness], signal),
            ).resolves.toEqual([catalog]);
            expect(catalogs()).toHaveLength(index + 1);
            clock.mockReturnValue(at);
            expect(registry.cachedHarnessCatalog(environmentId, harness)).toBeUndefined();
            clock.mockReturnValue(now);
          }
        } finally {
          clock.mockRestore();
          await registry.close();
        }
      },
    );
    it.each(["invalidation", "authentication", "refresh", "revision", "status"] as const)(
      "starts over at thirty seconds after a catalog %s",
      async (reason) => {
        const { answer, catalogs, environmentId, peer, registry } = await attached();
        const harness = definition(createId("harnessInstance"));
        const signal = new AbortController().signal;
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        const inspect = async (index: number) => {
          const reset = index === 2;
          const profile =
            reset && reason === "revision" ? { ...harness, runtimeRevision: 2 } : harness;
          const pending = registry.inspectHarnesses(environmentId, [profile], signal, {
            fresh: true,
            priority: reset && reason === "refresh" ? "interactive" : "background",
          });
          await waitFor(() => catalogs().length === index + 1);
          await answer(index, reset && reason === "status" ? "unavailable" : "error");
          const [catalog] = await pending;
          return registry.harnessCatalogRetryAt(environmentId, catalog!);
        };
        try {
          expect(await inspect(0)).toBe(now + 30_000);
          expect(await inspect(1)).toBe(now + 60_000);
          if (reason === "invalidation") {
            await registry.handle(peer, {
              ...fenceOf(peer),
              type: "runner.harness-catalog-invalidated",
              harnessInstanceId: harness.id,
            });
          } else if (reason === "authentication") {
            await registry.handle(peer, {
              ...fenceOf(peer),
              type: "runner.harness-authentication",
              driverKind: harness.driverKind,
              harnessInstanceId: harness.id,
              requestId: CorrelationIdSchema.parse("auth:late"),
              state: { status: "ready" },
            });
          }
          expect(await inspect(2)).toBe(now + 30_000);
        } finally {
          clock.mockRestore();
          await registry.close();
        }
      },
    );
    it("advertises acceptsRunWorking on welcome and routes runner.run-working to onRunWorking", async () => {
      const onRunWorking = vi.fn(async () => undefined);
      const registry = new RunnerRegistry({
        hooks: {
          authorize: async () => undefined,
          onEvent: commitThrough,
          onRunWorking,
        },
      });
      const runnerId = createId("runner");
      const environmentId = createId("environment");
      const peer = new MemoryRunnerPeer("working-signal");
      try {
        await registerAttached(
          registry,
          {
            ...hello(runnerId, environmentId, "boot-1"),
            capabilities: [runWorkingCapability, runPlacementCapability],
          },
          peer,
        );
        const welcome = peer.messages.find((message) => message.type === "host.welcome");
        expect(welcome).toMatchObject({
          acceptsRunWorking: true,
          acceptsRunPlacement: true,
          type: "host.welcome",
        });
        expect(welcome && "messagePhaseEvents" in welcome).toBe(false);
        const runId = createId("run");
        const threadId = createId("thread");
        await registry.handle(peer, {
          ...fenceOf(peer),
          bindingGeneration: 1,
          runId,
          threadId,
          type: "runner.run-working",
        });
        expect(onRunWorking).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ runnerId }),
          expect.objectContaining({
            bindingGeneration: 1,
            runId,
            threadId,
            type: "runner.run-working",
          }),
        );
      } finally {
        await registry.close();
      }
    });
    it("keeps left-running work of a Runner that reports it, and answers what the Home asks", async () => {
      const kept = [false, true];
      const registry = new RunnerRegistry({
        hooks: {
          authorize: async () => undefined,
          onEvent: commitThrough,
          onBackgroundWork: async () => undefined,
          onBackgroundReport: async () => kept.shift()!,
        },
      });
      const environmentId = createId("environment");
      const peer = new MemoryRunnerPeer("left-running");
      const threadId = createId("thread");
      const signal = new AbortController().signal;
      const sent = (type: string) => peer.messages.filter((message) => message.type === type);
      try {
        await registerAttached(registry, hello(createId("runner"), environmentId, "boot-1"), peer);

        const report = {
          ...fenceOf(peer),
          type: "runner.background-report",
          reportId: "5b1f0f0e-6a53-4d0c-9c0e-0e2d9d1c1a11",
          threadId,
          runId: createId("run"),
          text: "The build finished.",
          wakes: true,
        } as const;
        await registry.handle(peer, report);
        expect(sent("host.background-report.ack")).toEqual([]);
        await registry.handle(peer, report);
        expect(sent("host.background-report.ack")).toMatchObject([{ reportId: report.reportId }]);

        for (const id of [environmentId, createId("environment")])
          await registry.stopBackgroundWork(id, threadId, 3);
        expect(sent("host.background-work.stop")).toMatchObject([{ threadId, through: 3 }]);

        const read = registry.readBackgroundWork(environmentId, threadId, signal);
        await waitFor(() => sent("host.background-work.read").length === 1);
        const [asked] = sent("host.background-work.read");
        await registry.handle(peer, {
          ...fenceOf(peer),
          type: "runner.background-work.output",
          requestId: CorrelationIdSchema.parse((asked as { requestId: string }).requestId),
          output: [{ id: "one", text: "ready" }],
        });
        await expect(read).resolves.toEqual([{ id: "one", text: "ready" }]);
        await expect(
          registry.readBackgroundWork(createId("environment"), threadId, signal),
        ).rejects.toMatchObject({ code: "runner_offline" });
      } finally {
        await registry.close();
      }
    });
    it("acknowledges messagePhaseEvents on host.welcome only when the Runner advertises message-phase-v1", async () => {
      const registry = new RunnerRegistry({
        hooks: { authorize: async () => undefined, onEvent: commitThrough },
      });
      const runnerId = createId("runner");
      const environmentId = createId("environment");
      const peer = new MemoryRunnerPeer("message-phase-signal");
      try {
        await registerAttached(
          registry,
          {
            ...hello(runnerId, environmentId, "boot-1"),
            capabilities: [messagePhaseCapability],
          },
          peer,
        );
        const welcome = peer.messages.find((message) => message.type === "host.welcome");
        expect(welcome).toMatchObject({
          messagePhaseEvents: true,
          type: "host.welcome",
        });
      } finally {
        await registry.close();
      }
    });
    it("caches sign-in required for its retry window, then rechecks on expiry, request, or profile change", async () => {
      const { answer, catalogs, environmentId, registry } = await attached();
      const harness = definition(createId("harnessInstance"));
      const signal = new AbortController().signal;
      const baseNow = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(baseNow);
      try {
        const first = registry.inspectHarnesses(environmentId, [harness], signal);
        await waitFor(() => catalogs().length === 1);
        await answer(0, "authentication-required");
        const [firstCatalog] = await first;
        const firstRetryAt = baseNow + 2 * 60_000;
        expect(registry.harnessCatalogRetryAt(environmentId, firstCatalog!)).toBe(firstRetryAt);
        // Within the 2-minute auth retry window, the cached status is reused.
        clock.mockReturnValue(firstRetryAt - 1);
        await expect(
          registry.inspectHarnesses(environmentId, [harness], signal),
        ).resolves.toMatchObject([
          {
            status: "authentication-required",
          },
        ]);
        expect(catalogs()).toHaveLength(1);
        // Once the 2-minute window expires, the cache entry expires so it can recheck
        // in case the user signed in externally.
        clock.mockReturnValue(firstRetryAt);
        expect(registry.cachedHarnessCatalog(environmentId, harness)).toBeUndefined();
        clock.mockReturnValue(baseNow);
        // A background recheck doubles the auth backoff window (2m -> 4m).
        const backgroundRefresh = registry.inspectHarnesses(environmentId, [harness], signal, {
          fresh: true,
          priority: "background",
        });
        await waitFor(() => catalogs().length === 2);
        await answer(1, "authentication-required");
        const [secondCatalog] = await backgroundRefresh;
        expect(registry.harnessCatalogRetryAt(environmentId, secondCatalog!)).toBe(
          baseNow + 4 * 60_000,
        );
        // An interactive refresh resets auth backoff back to the base 2m window.
        const interactiveRefresh = registry.inspectHarnesses(environmentId, [harness], signal, {
          fresh: true,
          priority: "interactive",
        });
        await waitFor(() => catalogs().length === 3);
        await answer(2, "authentication-required");
        const [thirdCatalog] = await interactiveRefresh;
        expect(registry.harnessCatalogRetryAt(environmentId, thirdCatalog!)).toBe(
          baseNow + 2 * 60_000,
        );
        const changed = registry.inspectHarnesses(
          environmentId,
          [
            {
              ...harness,
              runtimeRevision: 2,
            },
          ],
          signal,
        );
        await waitFor(() => catalogs().length === 4);
        await answer(3);
        await expect(changed).resolves.toMatchObject([
          {
            status: "ready",
          },
        ]);
      } finally {
        clock.mockRestore();
        await registry.close();
      }
    });
    it("fans a multi-profile inspection into bounded per-profile requests", async () => {
      const { answer, catalogs, environmentId, registry } = await attached();
      const harnesses = [
        definition(createId("harnessInstance")),
        definition(createId("harnessInstance")),
      ];
      const inspection = registry.inspectHarnesses(
        environmentId,
        harnesses,
        new AbortController().signal,
      );
      await waitFor(() => catalogs().length === 2);
      expect(catalogs().map((request) => request.harnesses.map((harness) => harness.id))).toEqual([
        [harnesses[0]?.id],
        [harnesses[1]?.id],
      ]);
      await answer(1, "ready", "model-two");
      await answer(0, "ready", "model-one");
      expect((await inspection).map((catalog) => catalog.models[0]?.modelId)).toEqual([
        "model-one",
        "model-two",
      ]);
      await registry.close();
    });
    it("does not let an older batch response overwrite a newer profile result", async () => {
      const { answer, catalogs, environmentId, registry } = await attached();
      const first = definition(createId("harnessInstance"));
      const second = definition(createId("harnessInstance"));
      const signal = new AbortController().signal;
      const reconciliation = registry.reconcileHarnesses(environmentId, [first, second], signal);
      await waitFor(() => catalogs().length === 1);
      const refresh = registry.inspectHarnesses(environmentId, [first], signal, {
        fresh: true,
      });
      await waitFor(() => catalogs().length === 2);
      await answer(1, "ready", "new-model");
      await expect(refresh).resolves.toMatchObject([
        {
          models: [
            expect.objectContaining({
              modelId: "new-model",
            }),
          ],
        },
      ]);
      await answer(0, "ready", "old-model");
      const reconciled = await reconciliation;
      expect(reconciled[0]?.models[0]?.modelId).toBe("new-model");
      expect(reconciled[1]?.models[0]?.modelId).toBe("old-model");
      expect(registry.catalogForHarness(environmentId, first.id)?.models[0]?.modelId).toBe(
        "new-model",
      );
      await registry.close();
    });
    it("does not reuse a cached catalog after the profile definition changes", async () => {
      const { answer, catalogs, environmentId, registry } = await attached();
      const harness = definition(createId("harnessInstance"));
      const signal = new AbortController().signal;
      const initial = registry.inspectHarnesses(environmentId, [harness], signal);
      await waitFor(() => catalogs().length === 1);
      await answer(0);
      await initial;
      const changed = {
        ...harness,
        sourceId: "another-source",
      };
      const refreshed = registry.inspectHarnesses(environmentId, [changed], signal);
      await waitFor(() => catalogs().length === 2);
      await answer(1, "ready", "changed-model");
      await expect(refreshed).resolves.toMatchObject([
        {
          models: [
            expect.objectContaining({
              modelId: "changed-model",
            }),
          ],
        },
      ]);
      await registry.close();
    });
    it("bypasses a cached catalog for explicit refresh while coalescing concurrent refreshes", async () => {
      const { answer, catalogs, environmentId, registry } = await attached();
      const harnesses = [definition(createId("harnessInstance"))];
      const signal = new AbortController().signal;
      try {
        const initial = registry.inspectHarnesses(environmentId, harnesses, signal);
        await waitFor(() => catalogs().length === 1);
        await answer(0);
        await initial;
        const first = registry.inspectHarnesses(environmentId, harnesses, signal, {
          fresh: true,
        });
        const second = registry.inspectHarnesses(environmentId, harnesses, signal, {
          fresh: true,
        });
        await waitFor(() => catalogs().length === 2);
        await answer(1);
        expect(await first).toEqual(await second);
        expect(catalogs()).toHaveLength(2);
      } finally {
        await registry.close();
      }
    });
    it.each(["invalidation", "inspection"] as const)(
      "wakes dispatch after a preparing harness settles through %s",
      async (source) => {
        const harness = definition(createId("harnessInstance"));
        const dispatchAvailable = vi.fn();
        const connection = await attached(undefined, false, () =>
          dispatchAvailable(connection.registry.harnessWait(connection.environmentId, harness.id)),
        );
        const { answer, catalogs, environmentId, peer, registry } = connection;
        const signal = AbortSignal.timeout(2_000);
        try {
          const initial = registry.inspectHarnesses(environmentId, [harness], signal);
          await vi.waitFor(() => expect(catalogs()).toHaveLength(1));
          await answer(0, "preparing");
          await initial;
          expect(registry.harnessWait(environmentId, harness.id)?.status).toBe("preparing");
          expect(dispatchAvailable).not.toHaveBeenCalled();

          if (source === "invalidation") {
            const update = {
              ...fenceOf(peer),
              harnessInstanceId: harness.id,
              type: "runner.harness-catalog-invalidated" as const,
            };
            await registry.handle(peer, update);
            await registry.handle(peer, update);
          } else {
            const fresh = registry.inspectHarnesses(environmentId, [harness], signal, {
              fresh: true,
            });
            await vi.waitFor(() => expect(catalogs()).toHaveLength(2));
            await answer(1);
            await fresh;
          }
          expect(dispatchAvailable).toHaveBeenCalledExactlyOnceWith(undefined);
        } finally {
          await registry.close();
        }
      },
    );
    it("holds a signed-out account's Runs until an answer says somebody signed in", async () => {
      const harness = definition(createId("harnessInstance"));
      const dispatchAvailable = vi.fn();
      const { answer, catalogs, environmentId, peer, registry } = await attached(
        undefined,
        false,
        dispatchAvailable,
      );
      const signal = AbortSignal.timeout(2_000);
      const look = async (status: "authentication-required" | "ready") => {
        const asked = catalogs().length;
        const answered = registry.inspectHarnesses(environmentId, [harness], signal, {
          fresh: true,
        });
        await vi.waitFor(() => expect(catalogs()).toHaveLength(asked + 1));
        await answer(asked, status);
        await answered;
      };
      try {
        await look("authentication-required");
        const wait = registry.harnessWait(environmentId, harness.id);
        // Something changed there, which is not yet a sign-in; nor is looking again.
        await registry.handle(peer, {
          ...fenceOf(peer),
          harnessInstanceId: harness.id,
          type: "runner.harness-catalog-invalidated",
        });
        await look("authentication-required");
        expect(wait?.status).toBe("authentication-required");
        expect(registry.harnessWait(environmentId, harness.id)).toBe(wait);
        expect(dispatchAvailable).not.toHaveBeenCalled();
        await look("ready");
        expect(registry.harnessWait(environmentId, harness.id)).toBeUndefined();
        expect(dispatchAvailable).toHaveBeenCalledOnce();
        // Signed out once more, it is another wait, which its tasks ask for anew.
        await look("authentication-required");
        expect(registry.harnessWait(environmentId, harness.id)).toEqual(wait);
        expect(registry.harnessWait(environmentId, harness.id)).not.toBe(wait);
      } finally {
        await registry.close();
      }
    });
    it("starts an independent recapture when native preparation invalidates an older answer", async () => {
      let registry!: RunnerRegistry;
      let environmentId!: ReturnType<typeof createId<"environment">>;
      let harnesses!: ReturnType<typeof definition>[];
      let recapture: ReturnType<RunnerRegistry["inspectHarnesses"]> | undefined;
      const invalidated = vi.fn(async () => {
        recapture = registry.inspectHarnesses(
          environmentId,
          harnesses,
          new AbortController().signal,
        );
        await recapture;
      });
      const connection = await attached(invalidated);
      registry = connection.registry;
      environmentId = connection.environmentId;
      const harnessInstanceId = createId("harnessInstance");
      harnesses = [definition(harnessInstanceId)];
      const initial = registry.inspectHarnesses(
        environmentId,
        harnesses,
        new AbortController().signal,
      );
      await waitFor(() => connection.catalogs().length === 1);
      await registry.handle(connection.peer, {
        ...fenceOf(connection.peer),
        harnessInstanceId,
        type: "runner.harness-catalog-invalidated",
      });
      await waitFor(() => connection.catalogs().length === 2);
      expect(invalidated).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentIds: [environmentId],
        }),
        expect.objectContaining({
          harnessInstanceId,
          type: "runner.harness-catalog-invalidated",
        }),
      );
      expect(connection.catalogs()[1]?.type).toBe("host.inspect-harnesses");

      // The request sent before invalidation may still settle afterward, but
      // its obsolete answer must not reach a caller that could persist it.
      await connection.answer(0, "preparing");
      await expect(initial).rejects.toMatchObject({
        code: "conflict",
        retryable: true,
      });
      await connection.answer(1, "ready");
      await expect(recapture).resolves.toMatchObject([
        {
          status: "ready",
        },
      ]);
      expect(registry.catalogForHarness(environmentId, harnessInstanceId)).toMatchObject({
        status: "ready",
      });
      await expect(
        registry.inspectHarnesses(environmentId, harnesses, new AbortController().signal),
      ).resolves.toMatchObject([
        {
          status: "ready",
        },
      ]);
      expect(connection.catalogs()).toHaveLength(2);
      await registry.close();
    });
    it("does not invalidate another account's in-flight inspection when a sibling settles", async () => {
      const first = definition(createId("harnessInstance"));
      const second = definition(createId("harnessInstance"));
      let registry!: RunnerRegistry;
      let environmentId!: ReturnType<typeof createId<"environment">>;
      let secondRecapture: ReturnType<RunnerRegistry["inspectHarnesses"]> | undefined;
      const connection = await attached(async (_identity, invalidation) => {
        if (invalidation.harnessInstanceId !== second.id) return;
        secondRecapture = registry.inspectHarnesses(
          environmentId,
          [second],
          new AbortController().signal,
          { fresh: true },
        );
        await secondRecapture;
      });
      registry = connection.registry;
      environmentId = connection.environmentId;
      try {
        const signal = AbortSignal.timeout(2_000);
        const firstInspection = registry.inspectHarnesses(environmentId, [first], signal, {
          fresh: true,
        });
        firstInspection.catch(() => undefined);
        const fullReconcile = registry.reconcileHarnesses(environmentId, [first, second], signal);
        fullReconcile.catch(() => undefined);
        await waitFor(() => connection.catalogs().length === 2);
        await registry.handle(connection.peer, {
          ...fenceOf(connection.peer),
          harnessInstanceId: second.id,
          type: "runner.harness-catalog-invalidated",
        });
        await waitFor(() => connection.catalogs().length === 3);
        // A concurrent reader for `first` still shares its unaffected in-flight request.
        const joinedFirst = registry.inspectHarnesses(environmentId, [first], signal, {
          fresh: true,
        });
        joinedFirst.catch(() => undefined);
        expect(connection.catalogs()).toHaveLength(3);
        await connection.answer(0, "ready");
        await connection.answer(1, "preparing");
        await connection.answer(2, "ready");
        await expect(firstInspection).resolves.toMatchObject([
          { harnessInstanceId: first.id, status: "ready" },
        ]);
        await expect(joinedFirst).resolves.toEqual(await firstInspection);
        // The multi-account reconcile that included `second` is still fenced as stale.
        await expect(fullReconcile).rejects.toMatchObject({
          code: "conflict",
          reason: "harness-catalog-stale-read",
          retryable: true,
        });
        await expect(secondRecapture).resolves.toMatchObject([
          { harnessInstanceId: second.id, status: "ready" },
        ]);
        expect(connection.catalogs()).toHaveLength(3);
      } finally {
        await registry.close();
      }
    });
    it("abandons a catalog request whose send is still pending without an unobserved rejection", async () => {
      const { catalogs, environmentId, peer, registry } = await attached();
      const unhandled: unknown[] = [];
      const record = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", record);
      try {
        const write = Promise.withResolvers<void>();
        peer.sendGate = write.promise;
        const caller = new AbortController();
        const inspection = registry.inspectHarnesses(
          environmentId,
          [definition(createId("harnessInstance"))],
          caller.signal,
        );
        await waitFor(() => catalogs().length === 1);
        caller.abort(new Error("caller deadline"));
        await expect(inspection).rejects.toThrow("caller deadline");
        // The socket's write callback arrives in a later task, as in production.
        await new Promise((resolve) => setImmediate(resolve));
        write.resolve();
        // Let any rejection that nobody observes surface before checking.
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", record);
        await registry.close();
      }
    });
    it("abandons a catalog request whose only waiter gave up, and drops its late reply", async () => {
      const { answer, catalogs, environmentId, registry } = await attached();
      const harnesses = [definition(createId("harnessInstance"))];
      const abandoned = new AbortController();
      const first = registry.inspectHarnesses(environmentId, harnesses, abandoned.signal);
      await waitFor(() => catalogs().length === 1);
      abandoned.abort(new Error("Settings view closed"));
      await expect(first).rejects.toThrow("Settings view closed");
      // Joining it would wait on a reply that may never come; a new request is sent.
      const next = registry.inspectHarnesses(
        environmentId,
        harnesses,
        new AbortController().signal,
      );
      await waitFor(() => catalogs().length === 2);
      await answer(0);
      await answer(1);
      await expect(next).resolves.toHaveLength(1);
      await registry.close();
    });
    it("settles connection-owned catalog startup when the registry closes", async () => {
      const { catalogs, environmentId, registry } = await attached();
      const inspecting = registry.inspectHarnesses(
        environmentId,
        [definition(createId("harnessInstance"))],
        new AbortController().signal,
      );
      await waitFor(() => catalogs().length === 1);
      const closing = registry.close();
      await expect(inspecting).rejects.toThrow(/shutting down|closing/u);
      await closing;
    });
    it("lets an inspection overtake a reconciliation that is still in flight", async () => {
      const { answer, catalogs, environmentId, registry } = await attached();
      const signal = new AbortController().signal;
      const reconciling = registry.reconcileHarnesses(
        environmentId,
        [definition(createId("harnessInstance"))],
        signal,
      );
      await waitFor(() => catalogs().length === 1);
      expect(catalogs()[0]?.type).toBe("host.reconcile-harnesses");

      // A different set, so it cannot join the in-flight request. It must still
      // reach the wire while the reconciliation is unanswered.
      const inspecting = registry.inspectHarnesses(
        environmentId,
        [definition(createId("harnessInstance"))],
        signal,
      );
      await waitFor(() => catalogs().length === 2);
      expect(catalogs()[1]?.type).toBe("host.inspect-harnesses");
      await answer(1);
      await expect(inspecting).resolves.toHaveLength(1);
      await answer(0);
      await expect(reconciling).resolves.toHaveLength(1);
      await registry.close();
    });
    it("orders reconciliations and releases the queue when a waiter gives up", async () => {
      const { answer, catalogs, environmentId, registry } = await attached();
      const first = registry.reconcileHarnesses(
        environmentId,
        [definition(createId("harnessInstance"))],
        new AbortController().signal,
      );
      await waitFor(() => catalogs().length === 1);

      // The second reconciliation is still queued behind the first, so nothing
      // it does may reach the Runner — and abandoning it must not wedge the
      // queue for whoever comes next.
      const abandoned = new AbortController();
      const second = registry.reconcileHarnesses(
        environmentId,
        [definition(createId("harnessInstance"))],
        abandoned.signal,
      );
      abandoned.abort(new Error("Caller gave up"));
      await expect(second).rejects.toThrow(/gave up/u);
      expect(catalogs()).toHaveLength(1);
      await answer(0);
      await expect(first).resolves.toHaveLength(1);
      const third = registry.reconcileHarnesses(
        environmentId,
        [definition(createId("harnessInstance"))],
        new AbortController().signal,
      );
      await waitFor(() => catalogs().length === 2);
      await answer(1);
      await expect(third).resolves.toHaveLength(1);
      await registry.close();
    });
  });
});
class MemoryRunnerPeer implements RunnerPeer {
  readonly id: string;
  readonly messages: HostToRunnerMessage[] = [];
  closed:
    | {
        code: number;
        reason: string;
      }
    | undefined;
  readonly #onSend: (() => void) | undefined;
  /** Holds every send until it resolves, as a socket whose write callback is late. */
  sendGate: Promise<void> | undefined;
  constructor(id: string, onSend?: () => void) {
    this.id = id;
    this.#onSend = onSend;
  }
  close(code: number, reason: string): void {
    this.closed = {
      code,
      reason,
    };
  }
  async send(message: HostToRunnerMessage): Promise<void> {
    this.messages.push(message);
    this.#onSend?.();
    await this.sendGate;
  }
}
class RejectingRunnerPeer implements RunnerPeer {
  readonly id: string;
  closed:
    | {
        code: number;
        reason: string;
      }
    | undefined;
  constructor(id: string) {
    this.id = id;
  }
  close(code: number, reason: string): void {
    this.closed = {
      code,
      reason,
    };
  }
  send(_message: HostToRunnerMessage): Promise<void> {
    return Promise.reject(new Error("welcome failed"));
  }
}
type AgentHarnessDrivers = NonNullable<RunnerIdentity["modules"]["agents"]>["harnessDrivers"];

/** One minimal first-party source, shaped exactly as a driver declares it. */
function harnessSources(sourceId: string, label: string): HarnessSourceDescriptor[] {
  return [
    {
      fields: [],
      kind: "first-party",
      label,
      quota: "none",
      sourceId,
      stateKinds: ["ambient", "isolated"],
    },
  ];
}
function hello(
  runnerId: ReturnType<typeof createId<"runner">>,
  environmentId: ReturnType<typeof createId<"environment">>,
  bootId: string,
  harnessDrivers: AgentHarnessDrivers = [
    {
      accessModes: ThreadAccessModeSchema.options,
      driverKind: HarnessIdSchema.parse("native"),
      readiness: "configured",
      steering: false,
      sources: harnessSources("native", "Native"),
    },
  ],
): RunnerIdentity {
  const generation = bootId.endsWith("2") ? 2 : 1;
  const fence: RunnerConnectionFence = {
    bootId: bootId as RunnerIdentity["bootId"],
    connectionGeneration: generation,
    connectionId:
      `rcn_00000000-0000-4000-8000-00000000000${generation}` as RunnerIdentity["connectionId"],
    connectionLeaseId:
      `rls_00000000-0000-4000-8000-00000000000${generation}` as RunnerIdentity["connectionLeaseId"],
    runnerId,
  };
  return {
    ...fence,
    allowedModules: ["agents"],
    capabilities: ["filesystem"],
    personalRemoteAccessGeneration: null,
    environmentIds: [environmentId],
    fence,
    modules: {
      agents: {
        environmentIds: [environmentId],
        harnessDrivers,
      },
    },
    name: "Runner",
    runnerKind: "main",
    runtimeVersion: "test",
  };
}

/**
 * The fence the Host handed this peer in its welcome. Tests repeat it on every
 * frame because the Runner has to.
 */
/** Registers a connection that holds no Runs and says so, as every Runner does first. */
async function registerAttached(
  registry: RunnerRegistry,
  identity: Parameters<RunnerRegistry["register"]>[0],
  peer: MemoryRunnerPeer,
): Promise<Awaited<ReturnType<RunnerRegistry["register"]>>> {
  const registered = await registry.register(identity, peer);
  await registry.handle(peer, {
    ...fenceOf(peer),
    complete: true,
    executions: [],
    type: "runner.executions.attach",
  });
  return registered;
}
function fenceOf(peer: MemoryRunnerPeer): RunnerConnectionFence {
  const welcome = peer.messages.find((message) => message.type === "host.welcome");
  if (!welcome) throw new Error("The peer was never welcomed");
  return {
    bootId: welcome.bootId,
    connectionGeneration: welcome.connectionGeneration,
    connectionId: welcome.connectionId,
    connectionLeaseId: welcome.connectionLeaseId,
    runnerId: welcome.runnerId,
  };
}
function executeCommand(
  environmentId: ReturnType<typeof createId<"environment">>,
): RunnerCommand & {
  type: "run.execute";
} {
  const commandId = createId("command");

  return {
    commandId,
    workspace: {
      kind: "agent-home",
      folder: { computerId: createId("runner"), path: "/tmp/agent-home" },
    },
    context: {
      personalContext: true,
      personLineage: true,
      taskPurpose: "task",
      accessMode: "full-access",
      assignment: null,
      agentTools: {
        tools: ["opensteer_task_read", "plugin_call", "computer_use"],
        toolsRevision: "test-tools-v1",
        instructions: "Host Opensteer instructions",
        skills: ["opensteer:plugins"],
      },
      runToken: "agent-tools-token",
      plugins: { versions: [] },
      bindingGeneration: 1,
      executionLeaseMs: 90_000,
      environmentId,
      harness: {
        config: {
          model: "test",
        },
        driverKind: HarnessIdSchema.parse("native"),
        name: "Native",
        runtimeRevision: 1,
        sourceId: "native",
        stateKind: "isolated",
      },
      modelSelection: ModelSelectionSchema.parse({
        modelId: "gpt-5.6-sol",
        options: {
          effort: "low",
        },
        providerId: "openai",
      }),
      harnessInstanceId: createId("harnessInstance"),
      history: [],
      historyWindow: {
        byteCount: 2,
        hasEarlier: false,
        itemCount: 0,
      },
      initialContext: null,
      providerSessionId: createId("providerSession"),
      providerSessionReference: null,
      providerSessionStateLayout: "session",
      requestedBy: createId("user"),
      runId: createId("run"),
      threadId: createId("thread"),

      threadState: {
        previousAssignment: null,
        previousRun: null,
      },

      machineAccess: {
        callerMachineName: "Alex's Mac",
        machines: [],
        omittedMachines: 0,
      },
    },
    correlationId: CorrelationIdSchema.parse(commandId),
    environmentId,
    inputs: [
      {
        author: {
          displayName: "Test user",
          kind: "human",
          principalId: "pri_00000000-0000-4000-8000-000000000099",
          userId: createId("user"),
        },
        content: [
          {
            text: "hello",
            type: "text",
          },
        ],
        createdAt: new Date().toISOString(),
        kind: "input",
        messageId: createId("message"),
      },
    ],
    reports: {
      messages: [],
      omittedCount: 0,
      throughSequence: null,
    },
    type: "run.execute",
  };
}
function steerCommand(environmentId: ReturnType<typeof createId<"environment">>): RunnerCommand & {
  type: "run.steer";
} {
  const commandId = createId("command");
  return RunnerCommandSchema.parse({
    commandId,
    correlationId: CorrelationIdSchema.parse(commandId),
    environmentId,
    input: {
      author: {
        displayName: "User",
        kind: "human",
        principalId: "principal:test",
      },
      content: [
        {
          text: "Steer this run",
          type: "text",
        },
      ],
      createdAt: new Date().toISOString(),
      kind: "input",
      messageId: createId("message"),
    },
    runId: createId("run"),
    threadId: createId("thread"),
    type: "run.steer",
  }) as RunnerCommand & {
    type: "run.steer";
  };
}
function triggerCommand(environmentId: ReturnType<typeof createId<"environment">>): Extract<
  RunnerCommand,
  {
    type: "trigger.execute";
  }
> {
  const anchorThreadId = createId("thread");
  const occurrenceId = createId("triggerOccurrence");
  const revisionId = createId("triggerRevision");
  const triggerId = createId("trigger");

  return RunnerCommandSchema.parse({
    commandId: createId("command"),
    context: {
      anchorThreadId,
      browserCdp: null,
      event: {
        id: occurrenceId,
        payload: null,
        receivedAt: new Date().toISOString(),
        source: {
          kind: "manual",
        },
        trigger: {
          anchorThreadId,
          id: triggerId,
          revisionId,
        },
      },
      executionGeneration: 1,
      mcp: {
        token: "mcp-token",
      },
      occurrenceId,
      revisionId,
      script: {
        interpreter: null,
        text: "console.log('ok')",
      },
      triggerId,
    },
    correlationId: CorrelationIdSchema.parse("trigger-dispatch-test"),
    environmentId,
    workspace: {
      kind: "agent-home",
      folder: { computerId: createId("runner"), path: "/tmp/agent-home" },
    },
    type: "trigger.execute",
  }) as Extract<
    RunnerCommand,
    {
      type: "trigger.execute";
    }
  >;
}
async function waitFor(predicate: () => boolean): Promise<void> {
  await vi.waitFor(
    () => expect(predicate(), "The Runner never reached the expected state").toBe(true),
    { timeout: 1000 },
  );
}
describe("MCP image rendering", () => {
  const selection = ModelSelectionSchema.parse({
    modelId: "gpt-5.6-sol",
    options: {},
    providerId: "openai",
  });

  /**
   * One attached Runner that has reported one account's catalog, so the gate
   * reads exactly what a Runner advertised about the engine and the model.
   */
  async function read<T>(
    options: {
      readonly acceptsImages?: boolean;
      readonly mcpImageContent?: boolean;
      readonly report?: boolean;
    },
    answer: (
      registry: RunnerRegistry,
      work: Parameters<RunnerRegistry["rendersMcpImagesForModel"]>[0],
    ) => T,
  ): Promise<T> {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const environmentId = createId("environment");
    const driverKind = HarnessIdSchema.parse("native");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(
      registry,
      hello(createId("runner"), environmentId, "boot-1", [
        {
          accessModes: ThreadAccessModeSchema.options,
          driverKind,
          ...(options.mcpImageContent === undefined
            ? {}
            : {
                mcpImageContent: options.mcpImageContent,
              }),
          messageAttachments: {
            nativeImages: {
              maxBytes: 100,
              maxPixels: 100,
              mediaTypes: ["image/png"],
              steering: true,
            },
          },
          readiness: "configured",
          sources: harnessSources("native", "Native"),
          steering: false,
        },
      ]),
      peer,
    );
    const harnessInstanceId = createId("harnessInstance");
    if (options.report !== false) {
      const inspection = registry.inspectHarnesses(
        environmentId,
        [
          {
            config: {},
            driverKind,
            id: harnessInstanceId,
            name: "Opensteer",
            runtimeRevision: 1,
            sourceId: "native",
            stateKind: "isolated",
          },
        ],
        new AbortController().signal,
      );
      await waitFor(() =>
        peer.messages.some((message) => message.type === "host.inspect-harnesses"),
      );
      const request = peer.messages.find((message) => message.type === "host.inspect-harnesses");
      if (request?.type !== "host.inspect-harnesses") throw new Error("No inspection was sent");
      await registry.handle(peer, {
        ...fenceOf(peer),
        catalogs: [
          HarnessInstanceCatalogSchema.parse({
            connections: [],
            continuationIdentity: {
              continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
              driverKind,
            },
            driverKind,
            harnessInstanceId,
            models: [
              {
                ...(options.acceptsImages === undefined
                  ? {}
                  : {
                      acceptsImages: options.acceptsImages,
                    }),
                displayName: "GPT-5.6 Sol",
                isDefault: true,
                modelId: selection.modelId,
                options: [],
                providerId: selection.providerId,
              },
            ],
            setupMethods: [],
            status: "ready",
            steering: false,
          }),
        ],
        requestId: request.requestId,
        type: "runner.harness-catalog",
      });
      await inspection;
    }
    const answered = answer(registry, {
      driverKind,
      environmentId,
      harnessInstanceId,
      modelSelection: selection,
    });
    await registry.close();
    return answered;
  }
  const reported = (options: Parameters<typeof read>[0]) =>
    read(options, (registry, work) => registry.rendersMcpImagesForModel(work));
  it("refuses a person's picture only for a model whose list says it reads none", async () => {
    const refusal = (acceptsImages?: boolean) =>
      read(acceptsImages === undefined ? {} : { acceptsImages }, (registry, work) =>
        registry.attachmentInputFailure({
          ...work,
          content: [
            {
              artifactId: "artifact-1",
              mediaType: "image/png",
              name: "picture.png",
              sizeBytes: 10,
              type: "artifact",
            },
          ],
        }),
      );
    await expect(refusal(true)).resolves.toBeNull();
    // A new model, or one on a person's own server: its list does not say.
    await expect(refusal()).resolves.toBeNull();
    await expect(refusal(false)).resolves.toContain("does not accept images");
  });
  it("sends the picture only when the engine renders it and the model reads it", async () => {
    await expect(
      reported({
        acceptsImages: true,
        mcpImageContent: true,
      }),
    ).resolves.toBe(true);
  });
  it("holds the picture back when the model does not read images", async () => {
    await expect(
      reported({
        acceptsImages: false,
        mcpImageContent: true,
      }),
    ).resolves.toBe(false);
  });
  it("holds the picture back when the engine does not render one", async () => {
    await expect(
      reported({
        acceptsImages: true,
        mcpImageContent: false,
      }),
    ).resolves.toBe(false);
    await expect(
      reported({
        acceptsImages: false,
        mcpImageContent: false,
      }),
    ).resolves.toBe(false);
    // An older Runner says nothing about the capability at all.
    await expect(
      reported({
        acceptsImages: true,
      }),
    ).resolves.toBe(false);
  });
  it("treats a model that says nothing, and an account with no catalog, as no images", async () => {
    await expect(
      reported({
        mcpImageContent: true,
      }),
    ).resolves.toBe(false);
    await expect(
      reported({
        acceptsImages: true,
        mcpImageContent: true,
        report: false,
      }),
    ).resolves.toBe(false);
  });
});
describe("Runner connection fences and leases", () => {
  it("refuses a frame written for a superseded connection", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(runnerId, environmentId, "boot-1"), peer);
    const current = fenceOf(peer);
    await expect(
      registry.handle(peer, {
        ...current,
        activeRunIds: [],
        activeTriggerOccurrenceIds: [],
        activeWatchActivationIds: [],
        connectionGeneration: current.connectionGeneration + 1,
        sentAt: new Date().toISOString(),
        type: "runner.heartbeat",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
  });
  it("closes a socket that stops answering even while it stays open", async () => {
    let now = 1_000;
    const hooks = {
      authorize: vi.fn(async () => undefined),
      onDisconnect: vi.fn(async () => undefined),
      onEvent: vi.fn(commitThrough),
    };
    const registry = new RunnerRegistry({
      connectionLeaseMs: 50,
      hooks,
      now: () => now,
    });
    const runnerId = createId("runner");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, hello(runnerId, createId("environment"), "boot-1"), peer);
    expect(registry.isRunnerConnected(runnerId)).toBe(true);
    now += 51;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(peer.closed).toMatchObject({
      code: 4003,
    });
    expect(registry.isRunnerConnected(runnerId)).toBe(false);
  });
  it("keeps a module unroutable until it reports readiness for itself", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, browserRunner(runnerId, "boot-1"), peer);

    // A live socket is connection authority, never module readiness.
    expect(registry.runnersForModule("browser")).toEqual([]);
    await registry.handle(peer, {
      ...fenceOf(peer),
      activeRunIds: [],
      activeTriggerOccurrenceIds: [],
      activeWatchActivationIds: [],
      sentAt: new Date().toISOString(),
      type: "runner.heartbeat",
    });
    expect(registry.runnersForModule("browser")).toEqual([]);
    await registry.handle(peer, {
      ...fenceOf(peer),
      modules: [
        {
          checkedAt: new Date().toISOString(),
          detail: null,
          module: "browser",
          readiness: "ready",
        },
      ],
      type: "runner.modules.report",
    });
    expect(registry.runnersForModule("browser").map((identity) => identity.runnerId)).toEqual([
      runnerId,
    ]);

    // Losing a module drops it from routing at once, and leaves the machine's
    // other work — and its connection generation — alone.
    await registry.handle(peer, {
      ...fenceOf(peer),
      modules: [
        {
          checkedAt: new Date().toISOString(),
          detail: "Chromium exited",
          module: "browser",
          readiness: "unavailable",
        },
      ],
      type: "runner.modules.report",
    });
    expect(registry.runnersForModule("browser")).toEqual([]);
    expect(registry.isRunnerConnected(runnerId)).toBe(true);
    expect(registry.moduleReadiness(runnerId, "browser")).toBe("unavailable");
    expect(environmentId).toBeDefined();
  });
  it("takes nothing from a device that is only a browser but its presence and its browser", async () => {
    const onEvent = vi.fn(commitThrough);
    const said = vi.fn(async () => undefined);
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent,
        onPlannedStop: said,
        onSettingsReport: said,
        onServices: said as never,
      },
    });
    const peer = new MemoryRunnerPeer("only-a-browser");
    // Whatever it says it is capable of, its grant decides.
    await registerAttached(
      registry,
      {
        ...browserRunner(createId("runner"), "boot-1"),
        capabilities: ["runner-planned-stop-v1", "runner-power-state-v1"] as never,
      },
      peer,
    );
    const beat = (activeRunIds: string[]) =>
      registry.handle(peer, {
        ...fenceOf(peer),
        activeRunIds,
        activeTriggerOccurrenceIds: [],
        activeWatchActivationIds: [],
        sentAt: new Date().toISOString(),
        type: "runner.heartbeat",
      } as never);
    await beat([]);
    const only = { code: "forbidden", message: "This device only lends its browser" };
    await expect(beat([createId("run")])).rejects.toMatchObject(only);
    for (const message of [
      { type: "runner.power.sleeping" },
      { type: "runner.stopping", requestId: "stop-1" },
      { type: "runner.agents.resumed" },
      { type: "runner.settings.report" },
      { type: "runner.services" },
      { type: "runner.plugins.sync-request" },
      { type: "runner.grants.refresh", requestId: "grant-1", runId: createId("run") },
      { type: "runner.shell.full-disk-access", fullDiskAccess: true },
      { type: "runner.auxiliary.ticket-request", module: "shell", requestId: "aux:1" },
      { type: "runner.executions.attach", complete: true, executions: [{}] },
      { type: "runner.executions.attach", complete: true, executions: [], firings: [{}] },
      ...[{ machine: {} }, { workspaceDisk: {} }].map((facts) => ({
        type: "runner.heartbeat",
        activeRunIds: [],
        activeTriggerOccurrenceIds: [],
        activeWatchActivationIds: [],
        sentAt: new Date().toISOString(),
        ...facts,
      })),
      { type: "runner.a-message-of-tomorrow" },
    ])
      await expect(
        registry.handle(peer, { ...fenceOf(peer), ...message } as never),
        message.type,
      ).rejects.toMatchObject(only);
    await expect(
      registry.handleReports(peer, [
        { ...fenceOf(peer), type: "runner.event", event: {} } as never,
      ]),
    ).rejects.toMatchObject(only);
    expect(said).not.toHaveBeenCalled();
    expect(onEvent).not.toHaveBeenCalled();
    // A phone's grant is wider, and stays as it was.
    const phone = new MemoryRunnerPeer("phone");
    const identity = browserRunner(createId("runner"), "boot-1");
    await registerAttached(
      registry,
      {
        ...identity,
        allowedModules: ["browser", "integrations"],
        capabilities: ["runner-power-state-v1"] as never,
      },
      phone,
    );
    await registry.handle(phone, { ...fenceOf(phone), type: "runner.power.sleeping" });
  });
  it("announces a Runner's module readiness once per report, and not for a repeat", async () => {
    const onModuleReadiness = vi.fn(async () => undefined);
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
        onModuleReadiness,
      },
    });
    try {
      const peer = new MemoryRunnerPeer("runner");
      const identity = browserRunner(createId("runner"), "boot-1");
      await registerAttached(
        registry,
        {
          ...identity,
          modules: {
            ...identity.modules,
            shell: { hostPublicKey: "ssh-ed25519 AAAA", platform: "darwin" },
          },
        },
        peer,
      );
      const report = (checkedAt: string) => ({
        ...fenceOf(peer),
        modules: (["browser", "shell"] as const).map((module) => ({
          checkedAt,
          detail: null,
          module,
          readiness: "ready" as const,
        })),
        type: "runner.modules.report" as const,
      });
      await registry.handle(peer, report(new Date().toISOString()));
      expect(onModuleReadiness).toHaveBeenCalledTimes(1);
      expect((onModuleReadiness.mock.calls[0] as unknown[])[1]).toHaveLength(2);
      // The same readiness checked again later changes nothing a reader sees.
      await registry.handle(peer, report(new Date(Date.now() + 1_000).toISOString()));
      expect(onModuleReadiness).toHaveBeenCalledTimes(1);
    } finally {
      await registry.close();
    }
  });
  it("refuses readiness for a module the Runner never advertised", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, browserRunner(createId("runner"), "boot-1"), peer);
    await expect(
      registry.handle(peer, {
        ...fenceOf(peer),
        modules: [
          {
            checkedAt: new Date().toISOString(),
            detail: null,
            module: "messaging",
            readiness: "ready",
          },
        ],
        type: "runner.modules.report",
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});
describe("Runner auxiliary streams", () => {
  it("refuses a ticket minted for a primary connection that has been replaced", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const runnerId = createId("runner");
    const first = new MemoryRunnerPeer("first");
    await registerAttached(registry, browserRunner(runnerId, "boot-1"), first);
    const stale = ticket(fenceOf(first));
    await registerAttached(
      registry,
      browserRunner(runnerId, "boot-2"),
      new MemoryRunnerPeer("second"),
    );
    expect(() =>
      registry.admitAuxiliary({
        claims: stale,
        module: "browser",
        peer: new MemoryAuxiliaryPeer("browser"),
      }),
    ).toThrow(/superseded primary connection/u);
  });
  it("refuses a ticket presented on the wrong module's route", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const peer = new MemoryRunnerPeer("runner");
    await registerAttached(registry, browserRunner(createId("runner"), "boot-1"), peer);
    expect(() =>
      registry.admitAuxiliary({
        claims: ticket(fenceOf(peer)),
        module: "messaging",
        peer: new MemoryAuxiliaryPeer("messaging"),
      }),
    ).toThrow(/issued for another module/u);
  });
  it("fences every auxiliary frame and closes the stream when the primary goes", async () => {
    const lost: string[] = [];
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onAuxiliaryLost: (_stream, reason) => lost.push(reason),
        onEvent: vi.fn(commitThrough),
      },
    });
    const runnerId = createId("runner");
    const primary = new MemoryRunnerPeer("runner");
    await registerAttached(registry, browserRunner(runnerId, "boot-1"), primary);
    const auxiliary = new MemoryAuxiliaryPeer("browser");
    const stream = registry.admitAuxiliary({
      claims: ticket(fenceOf(primary)),
      module: "browser",
      peer: auxiliary,
    });
    expect(registry.assertAuxiliaryFence(auxiliary, stream.fence)).toMatchObject({
      auxiliaryStreamId: stream.auxiliaryStreamId,
    });
    expect(() =>
      registry.assertAuxiliaryFence(auxiliary, {
        ...stream.fence,
        connectionGeneration: stream.fence.connectionGeneration + 1,
      }),
    ).toThrow(/stale/u);
    await registry.revoke(runnerId);
    expect(auxiliary.closed).toMatchObject({
      code: runnerIdentityRevokedCloseCode,
    });
    expect(lost).toEqual(["revoked"]);
  });
  it("loses a stream to an expired lease as a disconnection, never as a revocation", async () => {
    let now = 1_000;
    const lost: string[] = [];
    const registry = new RunnerRegistry({
      connectionLeaseMs: 50,
      hooks: {
        authorize: vi.fn(async () => undefined),
        onAuxiliaryLost: (_stream, reason) => lost.push(reason),
        onDisconnect: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
      now: () => now,
    });
    const runnerId = createId("runner");
    const primary = new MemoryRunnerPeer("runner");
    await registerAttached(registry, browserRunner(runnerId, "boot-1"), primary);
    const auxiliary = new MemoryAuxiliaryPeer("browser");
    registry.admitAuxiliary({
      claims: ticket(fenceOf(primary)),
      module: "browser",
      peer: auxiliary,
    });
    now += 51;
    await new Promise((resolve) => setTimeout(resolve, 60));

    // A machine whose lease ran out is away, not removed. Its sessions have to
    // say so: `revoked` here would end them as `machine-revoked` and tell a
    // person their computer was taken off the Deployment.
    expect(primary.closed).toMatchObject({
      code: 4003,
    });
    expect(primary.closed?.code).not.toBe(runnerIdentityRevokedCloseCode);
    expect(lost).toEqual(["primary-lost"]);
  });
});
describe("disconnecting one named connection", () => {
  it("drops the connection it names and leaves a newer one alone", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onDisconnect: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    const first = new MemoryRunnerPeer("first");
    const firstIdentity = hello(runnerId, environmentId, "boot-1");
    await registerAttached(registry, firstIdentity, first);

    // The Runner reconnected while the caller was deciding about the boot it
    // had looked at, so the connection it judged is no longer the one here.
    const second = new MemoryRunnerPeer("second");
    const secondIdentity = hello(runnerId, environmentId, "boot-2");
    await registerAttached(registry, secondIdentity, second);
    await expect(
      registry.disconnectConnection(firstIdentity, {
        code: 1001,
        reason: "no route",
      }),
    ).resolves.toBe(false);
    expect(registry.isRunnerConnected(runnerId)).toBe(true);
    expect(second.closed).toBeUndefined();
    await expect(
      registry.disconnectConnection(secondIdentity, {
        code: 1001,
        reason: "no route",
      }),
    ).resolves.toBe(true);
    expect(second.closed).toMatchObject({
      code: 1001,
      reason: "no route",
    });
    expect(registry.isRunnerConnected(runnerId)).toBe(false);
  });
});
describe("disconnecting the computers that arrived over the route", () => {
  it("drops them as a disconnection, keeps what needed no route, and remembers nothing", async () => {
    const lost: string[] = [];
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onAuxiliaryLost: (_stream, reason) => lost.push(reason),
        onDisconnect: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const mainId = createId("runner");
    const serviceId = createId("runner");
    const reachableId = createId("runner");
    const mainPeer = new MemoryRunnerPeer("main");
    const servicePeer = new MemoryRunnerPeer("service");
    const reachablePeer = new MemoryRunnerPeer("reachable");
    await registerAttached(registry, hello(mainId, createId("environment"), "boot-1"), mainPeer);
    // A service the Deployment supervises beside its own Host — the messaging
    // service on a Personal stack. The store admits it under no route
    // generation, which is the fact this sweep reads.
    await registerAttached(
      registry,
      {
        ...browserRunner(serviceId, "boot-1"),
        personalRemoteAccessGeneration: null,
        runnerKind: "managed",
      },
      servicePeer,
    );
    await registerAttached(
      registry,
      {
        ...browserRunner(reachableId, "boot-1"),
        personalRemoteAccessGeneration: 3,
        runnerKind: "local",
      },
      reachablePeer,
    );
    const auxiliary = new MemoryAuxiliaryPeer("browser");
    registry.admitAuxiliary({
      claims: ticket(fenceOf(reachablePeer)),
      module: "browser",
      peer: auxiliary,
    });
    await registry.disconnectRouteAdmittedRunners("Remote access was reconfigured");

    // The Main Runner is the machine the change was made on, and the service
    // runs beside it; neither came over the route that changed.
    expect(registry.isRunnerConnected(mainId)).toBe(true);
    expect(mainPeer.closed).toBeUndefined();
    expect(registry.isRunnerConnected(serviceId)).toBe(true);
    expect(servicePeer.closed).toBeUndefined();
    expect(registry.isRunnerConnected(reachableId)).toBe(false);
    // Not 4003, and so not "revoked": every session riding this stream ends as
    // the disconnection this is.
    expect(reachablePeer.closed).toMatchObject({
      code: 1001,
    });
    expect(auxiliary.closed).toMatchObject({
      code: 1001,
    });
    expect(lost).toEqual(["primary-lost"]);

    // Nothing was retired, so the same identity reconnects unaided.
    await expect(
      registry.register(
        {
          ...browserRunner(reachableId, "boot-2"),
          personalRemoteAccessGeneration: 3,
          runnerKind: "local",
        },
        new MemoryRunnerPeer("reachable-again"),
      ),
    ).resolves.toMatchObject({
      runnerId: reachableId,
    });
  });
});
class MemoryAuxiliaryPeer {
  readonly id: string;
  closed:
    | {
        code: number;
        reason: string;
      }
    | undefined;
  constructor(id: string) {
    this.id = id;
  }
  close(code: number, reason: string): void {
    this.closed = {
      code,
      reason,
    };
  }
}
function browserRunner(
  runnerId: ReturnType<typeof createId<"runner">>,
  bootId: string,
): RunnerIdentity {
  const base = hello(runnerId, createId("environment"), bootId);
  return {
    ...base,
    allowedModules: ["browser"],
    environmentIds: [],
    modules: {
      browser: {
        wireVersion: 2,
        runtimeId: "chromium",
      },
    },
  };
}
function ticket(fence: RunnerConnectionFence): RunnerAuxiliaryTicketClaims {
  return {
    audience: "opensteer-runner-auxiliary",
    bootId: fence.bootId,
    connectionGeneration: fence.connectionGeneration,
    connectionId: fence.connectionId,
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    issuedAt: new Date().toISOString(),
    module: "browser",
    nonce: "auxiliary-nonce-with-at-least-thirty-two-characters",
    runnerId: fence.runnerId,
  };
}
describe("an account's MCP servers on its computer", () => {
  const harness = {
    config: {},
    driverKind: HarnessIdSchema.parse("claude"),
    id: createId("harnessInstance"),
    name: "Claude",
    runtimeRevision: 1,
    sourceId: "anthropic",
    stateKind: "ambient" as const,
  };
  const { signal } = new AbortController();
  async function fixture(capabilities: RunnerIdentity["capabilities"] = ["mcp-servers-v1"]) {
    const registry = new RunnerRegistry({
      hooks: { authorize: vi.fn(async () => undefined), onEvent: vi.fn(commitThrough) },
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("mcp-servers");
    await registerAttached(
      registry,
      { ...hello(createId("runner"), environmentId, "boot-1"), capabilities },
      peer,
    );
    const asked = () => {
      const sent = peer.messages.at(-1);
      if (sent?.type !== "host.mcp-servers") throw new Error("The computer was not asked");
      return sent;
    };
    const answer = (requestId: string, result: { error?: string; servers: McpServer[] }) =>
      registry.handle(peer, {
        ...fenceOf(peer),
        ...result,
        requestId: CorrelationIdSchema.parse(requestId),
        type: "runner.mcp-servers",
      });
    return { answer, asked, environmentId, peer, registry };
  }

  it("lists what the engine found, and passes a change on", async () => {
    const f = await fixture();
    const servers: McpServer[] = [{ name: "natural", status: "sign-in", title: "natural" }];
    const listing = f.registry.mcpServers(f.environmentId, { harness }, signal);
    expect(f.asked()).toMatchObject({ ...fenceOf(f.peer), harness });
    expect(f.asked()).not.toHaveProperty("change");
    await f.answer(f.asked().requestId, { servers });
    expect(await listing).toEqual(servers);

    const change = { enabled: false, name: "natural" };
    const changing = f.registry.mcpServers(f.environmentId, { change, harness }, signal);
    expect(f.asked().change).toEqual(change);
    await f.answer(f.asked().requestId, { servers: [] });
    expect(await changing).toEqual([]);
  });

  it("says what the computer said went wrong, and ignores an answer nobody waits for", async () => {
    const f = await fixture();
    const listing = f.registry.mcpServers(f.environmentId, { harness }, signal);
    await f.answer(f.asked().requestId, { error: "Claude is still preparing", servers: [] });
    await expect(listing).rejects.toThrow("Claude is still preparing");
    await expect(f.answer("mcp-servers:gone", { servers: [] })).resolves.not.toThrow();
  });

  it("asks nothing of a computer that is away or runs an older Opensteer", async () => {
    const f = await fixture([]);
    const sent = f.peer.messages.length;
    const start = { action: "start-mcp-server", harness, mcpServer: "natural" } as const;
    for (const asking of [
      f.registry.mcpServers(f.environmentId, { harness }, signal),
      f.registry.manageHarnessAuthentication(f.environmentId, start, signal),
    ])
      await expect(asking).rejects.toThrow("Update Opensteer on this computer");
    expect(f.peer.messages).toHaveLength(sent);
    await expect(
      f.registry.mcpServers(createId("environment"), { harness }, signal),
    ).rejects.toThrow("This computer is not connected");
  });
});

describe("Runner voice relay", () => {
  const sessionId = "00000000-0000-4000-8000-000000000001";
  const userId = createId("user"),
    runId = createId("run");
  const command = {
    action: "start" as const,
    sessionId,
    runId,
    offer: "private-offer",
  };
  async function fixture(voice = true, view = false) {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("voice");
    const identity = hello(createId("runner"), environmentId, "boot-1");
    await registerAttached(
      registry,
      {
        ...identity,
        capabilities: !voice ? [] : view ? ["voice-run-v1", "voice-view-v1"] : ["voice-run-v1"],
      },
      peer,
    );
    return {
      registry,
      environmentId,
      peer,
    };
  }
  it.each([false, true])(
    "sends richer orientation only to a capable Runner (%s)",
    async (supports) => {
      const f = await fixture(true, supports);
      const basic = { threadId: null, tabId: null };
      const view = { ...basic, screen: "automation", focusedId: createId("trigger") };
      const request = f.registry.voice(
        f.environmentId,
        userId,
        { action: "context", sessionId, runId, view },
        new AbortController().signal,
      );
      const sent = f.peer.messages.at(-1);
      if (sent?.type !== "host.voice" || sent.command.action !== "context")
        throw new Error("Missing context");
      expect(sent.command.view).toEqual(supports ? view : basic);
      await f.registry.handle(f.peer, {
        ...fenceOf(f.peer),
        type: "runner.voice",
        requestId: sent.requestId,
        result: { ok: true },
      });
      await expect(request).resolves.toEqual({ ok: true });
    },
  );
  it("correlates fenced answers and refusals, ignoring late replies", async () => {
    const f = await fixture();
    try {
      const request = f.registry.voice(
        f.environmentId,
        userId,
        command,
        new AbortController().signal,
      );
      const sent = f.peer.messages.at(-1);
      if (sent?.type !== "host.voice") throw new Error("Voice request was not sent");
      expect(sent).toMatchObject({
        ...fenceOf(f.peer),
        command,
        userId,
      });
      await f.registry.handle(f.peer, {
        ...fenceOf(f.peer),
        type: "runner.voice",
        requestId: sent.requestId,
        result: {
          ok: true,
          answer: "answer",
        },
      });
      expect(await request).toEqual({
        ok: true,
        answer: "answer",
      });
      await f.registry.handle(f.peer, {
        ...fenceOf(f.peer),
        type: "runner.voice",
        requestId: sent.requestId,
        result: {
          ok: false,
          reason: "voice-ended",
          message: "Ended.",
        },
      });
      const next = f.registry.voice(f.environmentId, userId, command, new AbortController().signal);
      const nextSent = f.peer.messages.at(-1);
      if (nextSent?.type !== "host.voice") throw new Error("Voice request was not sent");
      await f.registry.handle(f.peer, {
        ...fenceOf(f.peer),
        type: "runner.voice",
        requestId: nextSent.requestId,
        result: {
          ok: false,
          reason: "voice-refused",
          message: "Refused.",
        },
      });
      expect(await next).toMatchObject({
        ok: false,
        reason: "voice-refused",
      });
    } finally {
      await f.registry.close();
    }
  });
  it("rejects offline and older Runners, and outstanding requests on disconnect", async () => {
    const f = await fixture(false);
    await expect(
      f.registry.voice(f.environmentId, userId, command, new AbortController().signal),
    ).rejects.toMatchObject({
      reason: "voice-runner-unsupported",
    });
    await f.registry.close();
    await expect(
      f.registry.voice(f.environmentId, userId, command, new AbortController().signal),
    ).rejects.toMatchObject({
      code: "runner_offline",
    });
    const live = await fixture();
    const pending = live.registry.voice(
      live.environmentId,
      userId,
      command,
      new AbortController().signal,
    );
    const rejected = expect(pending).rejects.toThrow("Runner disconnected");
    live.registry.disconnect(live.peer);
    await rejected;
    await live.registry.close();
  });
  it("rejects on disconnect even when the socket send is still backed up", async () => {
    const f = await fixture();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(f.peer, "send").mockImplementation(async (message) => {
      f.peer.messages.push(message);
      await held;
    });
    try {
      const request = f.registry.voice(
        f.environmentId,
        userId,
        command,
        new AbortController().signal,
      );
      const rejected = expect(
        withTimeout(request, 1_000, {
          timeoutError: () => new Error("Disconnect did not reject the blocked voice request"),
        }),
      ).rejects.toThrow("Runner disconnected");
      f.registry.disconnect(f.peer);
      await rejected;
    } finally {
      release();
      await f.registry.close();
    }
  });
  it.each(["start", "renew"] as const)("bounds %s requests", async (action) => {
    const f = await fixture();
    vi.useFakeTimers();
    try {
      const pending = f.registry.voice(
        f.environmentId,
        userId,
        action === "start"
          ? command
          : {
              action,
              sessionId,
              runId,
            },
        new AbortController().signal,
      );
      const rejected = expect(pending).rejects.toMatchObject({
        code: "timeout",
      });
      await vi.advanceTimersByTimeAsync(action === "start" ? 30_000 : 10_000);
      await rejected;
    } finally {
      vi.useRealTimers();
      await f.registry.close();
    }
  });
});
it("routes correlated app requests only to the folder computer and cancels pending starts", async () => {
  const registry = new RunnerRegistry({
    hooks: {
      authorize: async () => undefined,
      onEvent: commitThrough,
    },
  });
  const environmentId = createId("environment");
  const identity = hello(createId("runner"), environmentId, `rbt_${crypto.randomUUID()}`);
  const peer = new MemoryRunnerPeer("app-runner");
  const spec = {
    appId: "app_" + crypto.randomUUID(),
    version: 1,
    generation: 2,
    port: 50123,
    folder: { computerId: identity.runnerId, path: "/tmp/test-app" },
    agentHome: { computerId: identity.runnerId, path: "/tmp" },
    command: "node server.js",
  };
  try {
    await registerAttached(
      registry,
      {
        ...identity,
        modules: {
          ...identity.modules,
          agents: {
            ...identity.modules.agents!,
          },
        },
      },
      peer,
    );
    const requestId = crypto.randomUUID();
    const pending = registry.requestApp(
      identity.runnerId,
      registry.identityForRunner(identity.runnerId)!.connectionId,
      {
        type: "host.app.start",
        spec,
        requestId,
      },
      AbortSignal.timeout(2_000),
    );
    const sent = peer.messages.findLast((message) => message.type === "host.app.start");
    expect(sent).toMatchObject({
      requestId,
      spec,
      fence: {
        ...fenceOf(peer),
        environmentId,
        bindingGeneration: spec.generation,
      },
    });
    if (!sent || sent.type !== "host.app.start") throw new Error("App start never reached Runner");
    await registry.handle(peer, {
      type: "runner.app.result",
      appId: spec.appId,
      requestId,
      fence: sent.fence,
      ok: true,
      generation: spec.generation,
      port: spec.port,
    });
    await expect(pending).resolves.toMatchObject({
      ok: true,
    });
    await expect(
      registry.requestApp(
        identity.runnerId,
        registry.identityForRunner(identity.runnerId)!.connectionId,
        {
          type: "host.app.start",
          spec: {
            ...spec,
            folder: { ...spec.folder, computerId: createId("runner") },
          },
          requestId: crypto.randomUUID(),
        },
        AbortSignal.timeout(2_000),
      ),
    ).rejects.toMatchObject({
      code: "bad_request",
    });
    const abort = new AbortController();
    const canceledId = crypto.randomUUID();
    const canceled = registry.requestApp(
      identity.runnerId,
      registry.identityForRunner(identity.runnerId)!.connectionId,
      {
        type: "host.app.connect",
        spec,
        requestId: canceledId,
        ticket: "one-use",
      },
      abort.signal,
    );
    const rejection = expect(canceled).rejects.toThrow();
    abort.abort();
    await rejection;
    expect(peer.messages).toContainEqual(
      expect.objectContaining({
        type: "host.app.cancel",
        requestId: canceledId,
      }),
    );
    const cancelMessage = peer.messages.findLast((message) => message.type === "host.app.cancel");
    expect(HostAppRequestSchema.parse(cancelMessage).type).toBe("host.app.cancel");
    const lifetime = registry.appConnection(identity.runnerId)!.signal;
    const closed = registry.requestApp(
      identity.runnerId,
      registry.identityForRunner(identity.runnerId)!.connectionId,
      {
        type: "host.app.connect",
        spec,
        requestId: crypto.randomUUID(),
        ticket: "one-use",
      },
      AbortSignal.timeout(2_000),
    );
    const failed = expect(closed).rejects.toThrow();
    await registry.close();
    await failed;
    expect(lifetime.aborted).toBe(true);
  } finally {
    await registry.close();
  }
});
describe("long Request holds", () => {
  it("uses the advertised driver on the Run's environment and treats older Runners as short holds", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    const environmentId = createId("environment");
    const peer = new MemoryRunnerPeer("holds");
    try {
      await registerAttached(
        registry,
        hello(createId("runner"), environmentId, "boot-holds", [
          {
            accessModes: ThreadAccessModeSchema.options,
            driverKind: HarnessIdSchema.parse("native"),
            readiness: "configured",
            sources: harnessSources("native", "Native"),
            steering: false,
            longRequestHold: true,
          },
          {
            accessModes: ThreadAccessModeSchema.options,
            driverKind: HarnessIdSchema.parse("codex"),
            readiness: "configured",
            sources: harnessSources("codex", "Codex"),
            steering: false,
          },
          {
            driverKind: HarnessIdSchema.parse("claude"),
            readiness: "unavailable",
            reason: "Not installed",
          },
        ]),
        peer,
      );
      expect(registry.supportsLongRequestHold(environmentId, HarnessIdSchema.parse("native"))).toBe(
        true,
      );
      expect(registry.supportsLongRequestHold(environmentId, HarnessIdSchema.parse("codex"))).toBe(
        false,
      );
      expect(registry.supportsLongRequestHold(environmentId, HarnessIdSchema.parse("claude"))).toBe(
        false,
      );
      expect(
        registry.supportsLongRequestHold(createId("environment"), HarnessIdSchema.parse("native")),
      ).toBe(false);
    } finally {
      await registry.close();
    }
  });
});

describe("Agent home files and output image hooks", () => {
  it("knows a main computer that still takes over Agent home after a move", async () => {
    let handover: object | undefined = { seedId: `ahs_${"a".repeat(32)}`, token: "t".repeat(43) };
    const ready = vi.fn();
    const environmentId = createId("environment");
    const runnerId = createId("runner");
    const registry = new RunnerRegistry({
      hooks: {
        authorize: async () => undefined,
        onEvent: commitThrough,
        agentHome: async () => ({
          agentHome: { computerId: runnerId, path: "/home/me/Opensteer" },
          agentHomeIsProvisional: true as const,
          ...(handover ? { agentHomeHandover: handover as never } : {}),
        }),
        onAgentHomeReady: ready,
        onAgentHomeReport: async () => true,
      },
    });
    const connect = async (peer: MemoryRunnerPeer, connectionGeneration: number) => {
      const identity = hello(runnerId, environmentId, `rbt_${crypto.randomUUID()}`);
      await registerAttached(
        registry,
        {
          ...identity,
          capabilities: [...identity.capabilities, "agent-home-files-v1"],
          connectionGeneration,
        },
        peer,
      );
    };
    try {
      expect(registry.isAgentHomeArriving(runnerId)).toBe(false);
      const peer = new MemoryRunnerPeer("arriving-runner");
      await connect(peer, 1);
      expect(registry.isAgentHomeArriving(runnerId)).toBe(true);
      await registry.handle(peer, {
        ...fenceOf(peer),
        environmentId,
        path: "/home/me/Opensteer",
        rootIdentity: { fileId: "99", kind: "posix", volumeId: "1" },
        type: "runner.agent-home.report",
      });
      expect(registry.isAgentHomeArriving(runnerId)).toBe(false);
      expect(ready).toHaveBeenCalledOnce();

      // Every later connection only has to find it again, which nobody is told of.
      handover = undefined;
      await connect(new MemoryRunnerPeer("arrived-runner"), 2);
      expect(registry.isAgentHomeArriving(runnerId)).toBe(false);
    } finally {
      await registry.close();
    }
  });

  it("gates requestHomeFile on connection and agent-home-files-v1, cancels on abort, and routes reports", async () => {
    const agentHomeReports: unknown[] = [];
    const outputImagePublishes: unknown[] = [];
    const registry = new RunnerRegistry({
      hooks: {
        authorize: async () => undefined,
        onEvent: commitThrough,
        onAgentHomeReport: async (_identity, report) => {
          agentHomeReports.push(report);
          return true;
        },
        onOutputImagePublish: async (_identity, request) => {
          outputImagePublishes.push(request);
          return { status: "exists" };
        },
      },
    });
    const environmentId = createId("environment");
    const runnerId = createId("runner");
    const peer = new MemoryRunnerPeer("home-files-runner");
    try {
      // Offline Runner -> runner_offline.
      await expect(
        registry.requestHomeFile(
          runnerId,
          { limit: 10, offset: 0, pathSegmentsBase64: [], type: "host.home-files.list" },
          AbortSignal.timeout(1_000),
        ),
      ).rejects.toMatchObject({ code: "runner_offline" });

      // Connected Runner without agent-home-files-v1 -> conflict / unsupported-runner.
      const baseIdentity = hello(runnerId, environmentId, `rbt_${crypto.randomUUID()}`);
      await registerAttached(
        registry,
        {
          ...baseIdentity,
          capabilities: baseIdentity.capabilities.filter((cap) => cap !== "agent-home-files-v1"),
        },
        peer,
      );
      await expect(
        registry.requestHomeFile(
          runnerId,
          { limit: 10, offset: 0, pathSegmentsBase64: [], type: "host.home-files.list" },
          AbortSignal.timeout(1_000),
        ),
      ).rejects.toMatchObject({ code: "conflict", reason: "unsupported-runner" });

      // Reconnect with agent-home-files-v1 -> routes request, response, cancel, and reports.
      const peer2 = new MemoryRunnerPeer("home-files-runner-2");
      await registerAttached(
        registry,
        {
          ...hello(runnerId, environmentId, `rbt_${crypto.randomUUID()}`),
          capabilities: [...baseIdentity.capabilities, "agent-home-files-v1"],
          connectionGeneration: baseIdentity.connectionGeneration + 1,
        },
        peer2,
      );
      const fence = fenceOf(peer2);
      const list = {
        limit: 10,
        offset: 0,
        pathSegmentsBase64: [],
        type: "host.home-files.list",
      } as const;
      await expect(
        registry.requestHomeFile(
          runnerId,
          { ...list, pathSegmentsBase64: [] },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "folder_unavailable" });

      await registry.handle(peer2, {
        ...fence,
        environmentId,
        path: "/Users/alice/Opensteer",
        rootIdentity: { fileId: "99", kind: "posix", volumeId: "1" },
        type: "runner.agent-home.report",
      });
      await registry.handle(peer2, {
        ...fence,
        environmentId,
        path: "/Users/alice/Elsewhere",
        rootIdentity: { fileId: "100", kind: "posix", volumeId: "1" },
        type: "runner.agent-home.report",
      });
      expect(agentHomeReports).toMatchObject([{ path: "/Users/alice/Opensteer" }]);

      const publishRequestId = crypto.randomUUID();
      await registry.handle(peer2, {
        ...fence,
        extension: "png",
        mediaType: "image/png",
        requestId: publishRequestId,
        sha256: "a".repeat(64),
        sizeBytes: 128,
        type: "runner.output-image.publish",
      });
      expect(outputImagePublishes).toHaveLength(1);
      expect(peer2.messages.findLast((m) => m.type === "host.output-image.upload")).toMatchObject({
        requestId: publishRequestId,
        status: "exists",
      });

      const pending = registry.requestHomeFile(
        runnerId,
        { limit: 10, offset: 0, pathSegmentsBase64: [], type: "host.home-files.list" },
        AbortSignal.timeout(2_000),
      );
      const sent = peer2.messages.findLast((m) => m.type === "host.home-files.list");
      expect(sent).toBeDefined();
      if (!sent || sent.type !== "host.home-files.list") throw new Error("expected list");
      const rev = "b".repeat(43);
      await registry.handle(peer2, {
        ...fence,
        data: {
          kind: "list",
          listing: { directoryRevision: rev, entries: [], hasMore: false, nextOffset: 0 },
          rootScope: rev,
        },
        ok: true,
        requestId: sent.requestId,
        type: "runner.home-files.result",
      });
      await expect(pending).resolves.toMatchObject({ ok: true, data: { kind: "list" } });

      // Abort sends host.home-files.cancel.
      const abort = new AbortController();
      const canceled = registry.requestHomeFile(
        runnerId,
        { limit: 10, offset: 0, pathSegmentsBase64: [], type: "host.home-files.list" },
        abort.signal,
      );
      const sent2 = peer2.messages.findLast((m) => m.type === "host.home-files.list");
      abort.abort(new Error("caller canceled"));
      await expect(canceled).rejects.toThrow("caller canceled");
      expect(peer2.messages.findLast((m) => m.type === "host.home-files.cancel")).toMatchObject({
        requestId: sent2?.type === "host.home-files.list" ? sent2.requestId : "",
      });

      vi.spyOn(peer2, "send").mockImplementationOnce(() => new Promise<void>(() => undefined));
      const disconnected = registry.requestHomeFile(
        runnerId,
        { ...list, pathSegmentsBase64: [] },
        new AbortController().signal,
      );
      registry.disconnect(peer2);
      await expect(disconnected).rejects.toThrow(/disconnected/i);
    } finally {
      await registry.close();
    }
  });

  it("separates permanent phone refusal from the 0.1.808 withoutPluginServers flag in appConnection", async () => {
    const registry = new RunnerRegistry({
      hooks: {
        authorize: vi.fn(async () => undefined),
        onEvent: vi.fn(commitThrough),
      },
    });
    try {
      const phoneId = createId("runner");
      const oldMacId = createId("runner");
      const currentMacId = createId("runner");
      await registerAttached(
        registry,
        {
          ...hello(phoneId, createId("environment"), "boot-phone"),
          capabilities: [],
          modules: { integrations: { platform: "ios", protocolVersion: 4 } },
        },
        new MemoryRunnerPeer("phone"),
      );
      await registerAttached(
        registry,
        {
          ...hello(oldMacId, createId("environment"), "boot-old"),
          capabilities: [],
          modules: { integrations: { platform: "darwin", protocolVersion: 4 } },
        },
        new MemoryRunnerPeer("old-mac"),
      );
      await registerAttached(
        registry,
        {
          ...hello(currentMacId, createId("environment"), "boot-cur"),
          capabilities: [pluginServersCapability],
          modules: { integrations: { platform: "darwin", protocolVersion: 4 } },
        },
        new MemoryRunnerPeer("cur-mac"),
      );
      const phoneConn = registry.appConnection(phoneId);
      expect(phoneConn?.phone).toBe(true);
      expect(phoneConn?.withoutPluginServers).toBeUndefined();
      const oldConn = registry.appConnection(oldMacId);
      expect(oldConn?.phone).toBeUndefined();
      expect(oldConn?.withoutPluginServers).toBe(pluginServersUpdateReason);
      const curConn = registry.appConnection(currentMacId);
      expect(curConn?.phone).toBeUndefined();
      expect(curConn?.withoutPluginServers).toBeUndefined();
    } finally {
      await registry.close();
    }
  });
});
