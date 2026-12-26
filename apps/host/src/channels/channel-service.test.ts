import { createId, OpensteerError } from "@opensteer/core";
import type { ChannelStore } from "@opensteer/database";
import { createIntegrationId } from "@opensteer/integration-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelService } from "./channel-service.js";

vi.mock("@opensteer/database", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opensteer/database")>()),
  wakeChatQueues: vi.fn(),
}));

const environmentId = createId("environment");
const otherEnvironmentId = createId("environment");
const offlineEnvironmentId = createId("environment");

function channelServiceFixture(
  options: {
    readonly pending?: number;
    readonly canonicalOrigin?: string;
    /** This Home's main computer row, as it stands now. */
    readonly mainComputer?: () => object | undefined;
  } = {},
) {
  const onExecutionQueued = vi.fn();
  let remaining = options.pending ?? 1;
  const channels = {
    nextIngressDeadline: vi.fn(async (_asOf: Date): Promise<Date | null> => null),
    hasOpenDeliveries: vi.fn(async () => true),
    settleDeliveryLeases: vi.fn(async (_asOf: Date): Promise<Date | null> => null),
    claimableDeliveryRunners: vi.fn(
      async (): Promise<Awaited<ReturnType<ChannelStore["claimableDeliveryRunners"]>>> => ({
        nextDue: null,
        runnerIds: [],
      }),
    ),
    pruneHistory: vi.fn(async () => undefined),
    claimIngress: vi.fn(async (_workerId: string, _asOf?: Date) =>
      remaining-- > 0
        ? {
            accountId: "cha_00000000-0000-4000-8000-000000000001",
            claimToken: "claim-token",
            event: {
              actor: { displayName: "Ada", externalUserId: "U1" },
              content: [{ text: "ship it", type: "text" }],
              occurredAt: new Date().toISOString(),
              provider: "slack",
              trigger: "mention",
            },
            id: "chi_00000000-0000-4000-8000-000000000001",
            receivedAt: new Date(),
          }
        : null,
    ),
  };
  const deliveriesAvailable = vi.fn();
  const service = new ChannelService({
    channels: channels as never,
    credentials: {} as never,
    bridgeTools: () => ({ callTool: async () => ({}) }),
    relay: { deliveriesAvailable } as never,
    store: {
      announceRevokedGrants: () => undefined,
      // No main computer row: this Home is not account-managed and is never held.
      database: {
        selectFrom: () => ({
          selectAll: () => ({
            where: () => ({ executeTakeFirst: async () => options.mainComputer?.() }),
          }),
        }),
      },
      listEnvironments: async () => [
        { id: otherEnvironmentId, kind: "local", name: "Person's Mac" },
        { id: offlineEnvironmentId, kind: "managed", name: "Asleep" },
        { id: environmentId, kind: "managed", name: "Managed Runner" },
      ],
    } as never,
  });
  return { channels, deliveriesAvailable, onExecutionQueued, service };
}

describe("ChannelService", () => {
  it("cleans names when a chat account is checked (the wire caps length)", async () => {
    const account = "T-FIXTURE";
    const connectionId = createIntegrationId("connection");
    const runnerId = createId("runner");
    const userId = createId("user");
    const handle = "Work\u200DOps";
    const cases = [
      ["Helper\u202E\nDisconnected", "Helper Disconnected"],
      ["#ops\u202E\nOnly you can message this chat", "#ops Only you can message this chat"],
      ["Work\u200DOps", "WorkOps"],
      ["Tab\tName", "Tab Name"],
    ] as const;
    const request = vi.fn();
    const service = new ChannelService({
      channels: {
        claimIngress: async () => null,
        connectionForCheck: async () => ({
          credentialId: null,
          externalTenantId: account,
          provider: "slack",
          runnerId,
          transportKind: "socket",
        }),
        assignedRuntimeConnections: async () => [],
        nextIngressDeadline: async () => null,
        hasOpenDeliveries: async () => false,
        pruneHistory: async () => {},
        setConnectionStatus: async () => {},
        setRuntimeConnectionHealth: async () => {},
      } as never,
      credentials: {} as never,
      bridgeTools: () => ({ callTool: async () => ({}) }),
      relay: { connectedRunnerIds: () => [], isConnected: () => true, request } as never,
      store: {} as never,
    });
    const actual = [];
    const expected = [];
    try {
      for (const [index, [name, cleanName]] of cases.entries()) {
        const externalAccountId = index % 2 ? "T-OTHER" : account;
        const identity = {
          accountDisplayName: name,
          connectionDisplayName: name,
          externalAccountId,
          externalIdentityId: null,
          handle,
          metadata: {},
        };
        request.mockResolvedValueOnce({ capabilities: [], identity, issues: [], ready: true });
        const result = await service.checkConnection(connectionId, userId);
        actual.push({ identity: result.identity, ready: result.ready });
        expected.push({
          identity: {
            ...identity,
            accountDisplayName: cleanName,
            connectionDisplayName: cleanName,
          },
          ready: externalAccountId === account,
        });
      }
      expect(actual).toEqual(expected);
    } finally {
      await service.close();
    }
  });

  it("has a computer open an app for its messages only once a restored Home goes on", async () => {
    const runnerId = createId("runner");
    const slack = { provider: "slack" };
    const iMessage = { app: { bundleId: "com.opensteer.plugin.imessage" }, provider: "imessage" };
    const request = vi.fn();
    let restorePending = true;
    const service = new ChannelService({
      bridgeTools: () => ({ callTool: async () => ({}) }),
      channels: {
        assignedRuntimeConnections: async () => [slack, iMessage],
        reassignDisconnectedRuntimeConnections: async () => undefined,
      } as never,
      credentials: {} as never,
      relay: {
        assignableRunnerIds: () => [runnerId],
        capabilities: () => [],
        connectedRunnerIds: () => [runnerId],
        request,
      } as never,
      restorePending: () => restorePending,
      store: {} as never,
    });
    try {
      await service.syncRuntimes();
      expect(request).toHaveBeenLastCalledWith(runnerId, "connections.sync", {
        connections: [slack],
      });
      restorePending = false;
      await service.syncRuntimes();
      expect(request).toHaveBeenLastCalledWith(runnerId, "connections.sync", {
        connections: [slack, iMessage],
      });
    } finally {
      await service.close();
    }
  });

  it("tells a computer its chat accounts again when it did not hear, on the same connection", async () => {
    vi.useFakeTimers();
    const [slow, healthy] = [createId("runner"), createId("runner")];
    const failure = new OpensteerError({
      code: "timeout",
      message: "Messaging service did not answer in time",
      retryable: true,
    });
    const refusal = new OpensteerError({ code: "bad_request", message: "It refused" });
    const answers = [failure, refusal];
    const request = vi.fn(async (runnerId: string) => {
      const error = runnerId === slow ? answers.shift() : undefined;
      if (error) throw error;
      return {};
    });
    const told = (runnerId: string) => request.mock.calls.filter(([id]) => id === runnerId).length;
    const onError = vi.fn();
    const service = new ChannelService({
      bridgeTools: () => ({ callTool: async () => ({}) }),
      channels: {
        assignedRuntimeConnections: async () => [{ provider: "slack" }],
        reassignDisconnectedRuntimeConnections: async () => undefined,
      } as never,
      credentials: {} as never,
      onError,
      relay: {
        assignableRunnerIds: () => [slow, healthy],
        capabilities: () => [],
        connectedRunnerIds: () => [slow, healthy],
        request,
      } as never,
      store: {} as never,
    });
    try {
      await service.syncRuntimes();
      expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
      await vi.advanceTimersByTimeAsync(5_000);
      // One that heard is left alone, also when it refused.
      expect([told(slow), told(healthy)]).toEqual([2, 1]);
      await vi.advanceTimersByTimeAsync(600_000);
      expect([told(slow), told(healthy)]).toEqual([2, 1]);
    } finally {
      await service.close();
      vi.useRealTimers();
    }
  });

  it("judges an unclaimable exhausted event at the pass's own time and backs off", async () => {
    vi.useFakeTimers();
    try {
      const fixture = channelServiceFixture({ pending: 0 });
      // The store answers an exhausted event (another transaction holds it) as
      // due at the time it is asked about; asked later, it reads as later.
      fixture.channels.nextIngressDeadline.mockImplementation(async (asOf) => asOf);
      fixture.service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.channels.claimIngress).toHaveBeenCalledOnce();
      const claimedAt = fixture.channels.claimIngress.mock.calls[0]![1];
      expect(fixture.channels.nextIngressDeadline.mock.calls[0]![0]).toBe(claimedAt);
      // Claimed nothing while something was due: one retry 5 s later, no spin.
      await vi.advanceTimersByTimeAsync(4_999);
      expect(fixture.channels.claimIngress).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(fixture.channels.claimIngress).toHaveBeenCalledTimes(2);
      await fixture.service.close();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("announcing deliveries", () => {
    const runnerId = createId("runner");
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("looks once whether anything is open as it starts, and at nothing in an idle hour", async () => {
      const { channels, deliveriesAvailable, service } = channelServiceFixture({ pending: 0 });
      channels.hasOpenDeliveries.mockResolvedValue(false);
      service.start();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(channels.hasOpenDeliveries).toHaveBeenCalledOnce();
      expect(channels.settleDeliveryLeases).not.toHaveBeenCalled();
      expect(channels.claimableDeliveryRunners).not.toHaveBeenCalled();
      expect(deliveriesAvailable).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      await service.close();
    });

    it("looks at nothing before it starts, as on a Home that moved away, nor once closed", async () => {
      const mainComputer = vi.fn(() => undefined);
      const { channels, service } = channelServiceFixture({ mainComputer, pending: 0 });
      service.wakeDeliveries();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mainComputer).not.toHaveBeenCalled();
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(channels.hasOpenDeliveries).toHaveBeenCalledOnce();
      await service.close();
      mainComputer.mockClear();
      service.wakeDeliveries();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mainComputer).not.toHaveBeenCalled();
      expect(channels.hasOpenDeliveries).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("looks again when a computer or plugin changes only while a reply is open", async () => {
      const { channels, deliveriesAvailable, service } = channelServiceFixture({ pending: 0 });
      channels.hasOpenDeliveries.mockResolvedValueOnce(false);
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      service.computersChanged();
      await vi.advanceTimersByTimeAsync(0);
      expect(channels.hasOpenDeliveries).toHaveBeenCalledOnce();
      // One is made while its Mac is turned off: open, and nobody's to send yet.
      service.wakeDeliveries();
      await vi.advanceTimersByTimeAsync(0);
      expect(deliveriesAvailable).not.toHaveBeenCalled();
      channels.claimableDeliveryRunners.mockResolvedValueOnce({
        nextDue: null,
        runnerIds: [runnerId],
      });
      service.computersChanged();
      await vi.advanceTimersByTimeAsync(0);
      expect(deliveriesAvailable).toHaveBeenCalledExactlyOnceWith(runnerId);
      await service.close();
    });

    it("looks again when a computer changes while it is still reading the reply it holds", async () => {
      const { channels, deliveriesAvailable, service } = channelServiceFixture({ pending: 0 });
      const read = Promise.withResolvers<{ nextDue: null; runnerIds: [] }>();
      channels.claimableDeliveryRunners.mockReturnValueOnce(read.promise);
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      channels.claimableDeliveryRunners.mockResolvedValueOnce({
        nextDue: null,
        runnerIds: [runnerId],
      });
      service.computersChanged();
      read.resolve({ nextDue: null, runnerIds: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(deliveriesAvailable).toHaveBeenCalledExactlyOnceWith(runnerId);
      await service.close();
    });

    it("tells the computer once when a delivery is made, and again when its retry is due", async () => {
      const { channels, deliveriesAvailable, service } = channelServiceFixture({ pending: 0 });
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      channels.claimableDeliveryRunners.mockResolvedValueOnce({
        nextDue: new Date(Date.now() + 10_000),
        runnerIds: [],
      });
      service.wakeDeliveries();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(deliveriesAvailable).not.toHaveBeenCalled();
      channels.claimableDeliveryRunners.mockResolvedValueOnce({
        nextDue: null,
        runnerIds: [runnerId],
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(deliveriesAvailable).toHaveBeenCalledExactlyOnceWith(runnerId);
      // Told, it claims by itself: time alone never tells it twice.
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(deliveriesAvailable).toHaveBeenCalledOnce();
      await service.close();
    });

    it("reads again for a delivery committed while it was reading", async () => {
      const { channels, deliveriesAvailable, service } = channelServiceFixture({ pending: 0 });
      const read = Promise.withResolvers<{ nextDue: null; runnerIds: [] }>();
      channels.claimableDeliveryRunners.mockReturnValueOnce(read.promise);
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      channels.claimableDeliveryRunners.mockResolvedValueOnce({
        nextDue: null,
        runnerIds: [runnerId],
      });
      service.wakeDeliveries();
      read.resolve({ nextDue: null, runnerIds: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(deliveriesAvailable).toHaveBeenCalledExactlyOnceWith(runnerId);
      await service.close();
    });

    it("announces nothing while this Home may not start work, and looks once it may", async () => {
      let sealedAt: Date | null = new Date();
      const { channels, deliveriesAvailable, service } = channelServiceFixture({
        mainComputer: () => ({
          leaseUntil: new Date(Date.now() + 60 * 60_000),
          sealedAt,
          supersededEpoch: null,
        }),
        pending: 0,
      });
      channels.claimableDeliveryRunners.mockResolvedValue({ nextDue: null, runnerIds: [runnerId] });
      service.start();
      service.wakeDeliveries();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(channels.hasOpenDeliveries).not.toHaveBeenCalled();
      expect(deliveriesAvailable).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      sealedAt = null;
      service.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(deliveriesAvailable).toHaveBeenCalledExactlyOnceWith(runnerId);
      await service.close();
    });

    it("looks again when a lease runs out, before a later retry", async () => {
      const { channels, service } = channelServiceFixture({ pending: 0 });
      channels.settleDeliveryLeases.mockResolvedValueOnce(new Date(Date.now() + 30_000));
      channels.claimableDeliveryRunners.mockResolvedValueOnce({
        nextDue: new Date(Date.now() + 45_000),
        runnerIds: [],
      });
      service.start();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(channels.settleDeliveryLeases).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(channels.settleDeliveryLeases).toHaveBeenCalledTimes(2);
      await service.close();
    });
  });

  it("keeps external providers connectable and wakes an on-demand messaging runtime once", async () => {
    const runnerId = createId("runner");
    const userId = createId("user");
    let attached = false;
    const ensureRuntime = vi.fn(async () => {
      attached = true;
    });
    const request = vi.fn(async () => ({
      capabilities: ["mention"],
      identity: {
        accountDisplayName: "Acme",
        connectionDisplayName: "Acme Slack",
        externalAccountId: "T-ACME",
        externalIdentityId: "U-BOT",
        handle: "acme",
        metadata: {},
      },
      issues: [],
      ready: true,
    }));
    const dashboard = vi.fn(async (_owner, providers) => ({
      accounts: [],
      connections: [],
      providers,
    }));
    const service = new ChannelService({
      bridgeTools: () => ({ callTool: async () => ({}) }),
      channels: {
        assignedRuntimeConnections: async () => [],
        claimIngress: async () => null,
        createConnection: async () => ({ account: { id: "cha_1" }, connection: { id: "inc_1" } }),
        dashboard,
        messagesComputers: async () => [],
        nextIngressDeadline: async () => null,
        pruneHistory: async () => {},
        setRuntimeConnectionHealth: async () => {},
      } as never,
      credentials: {
        prepare: async () => ({ id: "crd_1" }),
      } as never,
      ensureRuntime,
      relay: {
        connectedRunnerIds: () => (attached ? [runnerId] : []),
        isConnected: (id: string) => attached && id === runnerId,
        request,
        selectRunner: () => (attached ? runnerId : null),
        supports: () => attached,
      } as never,
      store: {} as never,
    });
    try {
      const view = await service.dashboard(userId);
      const slack = view.providers.find((provider) => provider.provider === "slack");
      expect(slack?.availability).toBe("available");
      expect(ensureRuntime).not.toHaveBeenCalled();

      await service.createConnection({
        createdBy: userId,
        credentials: { appToken: "xapp-test-token", botToken: "xoxb-test-token" },
        provider: "slack",
        routingMode: "shared",
      });
      expect(ensureRuntime).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledWith(
        runnerId,
        "connection.inspect",
        expect.objectContaining({ provider: "slack" }),
      );
    } finally {
      await service.close();
    }
  });
});
