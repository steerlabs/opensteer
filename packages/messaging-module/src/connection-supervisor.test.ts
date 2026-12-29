import {
  createChannelId,
  slackChannelProviderManifest,
  type ChannelAdapter,
  type ChannelConnectionInspection,
} from "@opensteer/channel-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunnerAuxiliaryFrameFenceSchema } from "@opensteer/protocol";
import { ChannelAdapterRegistry } from "./adapter-registry.js";
import { ChannelConnectionSupervisor, reconnectDelayMs } from "./connection-supervisor.js";
import type { ChannelHostClient } from "./host-client.js";

describe("Channel connection supervisor", () => {
  it("aborts provider sessions on stream loss and recreates them only after a newer sync", async () => {
    const runs: AbortSignal[] = [];
    const adapter: ChannelAdapter = {
      connection: {
        inspect: vi.fn(async () => inspection),
        async run(input) {
          runs.push(input.signal);
          await input.onReady();
          await new Promise<void>((resolve) => {
            input.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
      manifest: slackChannelProviderManifest,
      outbound: { send: vi.fn() },
    };
    const supervisor = new ChannelConnectionSupervisor(
      host(),
      new ChannelAdapterRegistry([adapter]),
    );
    const request = syncRequest();
    await supervisor.opened(1);
    await supervisor.handle(request, context(1));
    await vi.waitFor(() => expect(runs).toHaveLength(1));

    await supervisor.disconnected(1);
    expect(runs[0]?.aborted).toBe(true);
    await supervisor.opened(2);
    expect(runs).toHaveLength(1);
    await expect(supervisor.handle(request, context(1))).rejects.toThrow(/superseded/);

    await supervisor.handle(request, context(2));
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    await supervisor.close();
  });
});

it("starts a channel anew when its Mac's app is another version, and only then", async () => {
  const apps: (string | undefined)[] = [];
  const adapter: ChannelAdapter = {
    connection: {
      inspect: vi.fn(async () => inspection),
      async run(input) {
        apps.push(input.app?.sha256);
        await input.onReady();
        await new Promise<void>((resolve) => {
          input.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    },
    manifest: slackChannelProviderManifest,
    outbound: { send: vi.fn() },
  };
  const supervisor = new ChannelConnectionSupervisor(host(), new ChannelAdapterRegistry([adapter]));
  const request = syncRequest();
  const withApp = (digit: string) => ({
    ...request,
    payload: {
      connections: request.payload.connections.map((connection) => ({
        ...connection,
        app: {
          build: 1,
          bundleId: "com.opensteer.plugin.apple-messages",
          name: "Opensteer Messages",
          sha256: digit.repeat(64),
          size: 10,
          type: "mac-app" as const,
          url: `https://catalog.opensteer.com/blobs/${digit.repeat(64)}.zip`,
        },
      })),
    },
  });
  await supervisor.opened(1);
  for (const digit of ["a", "a", "b", "b", "a"]) {
    await supervisor.handle(withApp(digit), context(1));
    // It is on before the next sync: this transport hears only a stop that comes while it runs.
    await vi.waitFor(() => expect(apps.at(-1)?.[0]).toBe(digit));
  }
  await vi.waitFor(() => expect(apps.map((sha256) => sha256?.[0])).toEqual(["a", "b", "a"]));
  await supervisor.close();
});

describe("reconnectDelayMs", () => {
  it("backs off exponentially up to half a minute", () => {
    expect(reconnectDelayMs(0, () => 0.5)).toBe(500);
    expect(reconnectDelayMs(1, () => 0.5)).toBe(1_000);
    expect(reconnectDelayMs(6, () => 0.5)).toBe(30_000);
    expect(reconnectDelayMs(20, () => 0.5)).toBe(30_000);
  });

  it("jitters by a fifth in each direction, so a provider outage does not stampede", () => {
    expect(reconnectDelayMs(1, () => 0)).toBe(800);
    expect(reconnectDelayMs(1, () => 1)).toBe(1_200);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const delay = reconnectDelayMs(attempt);
      const base = Math.min(30_000, 500 * 2 ** Math.min(attempt, 6));
      expect(delay).toBeGreaterThanOrEqual(base * 0.8);
      expect(delay).toBeLessThanOrEqual(base * 1.2);
    }
  });
});

it("forgets earlier failures once a connection proves itself", async () => {
  const runs: number[] = [];
  const adapter: ChannelAdapter = {
    connection: {
      inspect: vi.fn(async () => inspection),
      async run(input) {
        runs.push(Date.now());
        // Two connections that never reach `hello`, then connections that do
        // and are then dropped. Each of those proved itself, so the wait after
        // it is the first step of the backoff and not the fourth.
        if (runs.length > 2) await input.onReady();
        throw new Error("Slack Socket Mode disconnected");
      },
    },
    manifest: slackChannelProviderManifest,
    outbound: { send: vi.fn() },
  };
  const supervisor = new ChannelConnectionSupervisor(host(), new ChannelAdapterRegistry([adapter]));
  await supervisor.opened(1);
  await supervisor.handle(syncRequest(), context(1));

  await vi.waitFor(() => expect(runs.length).toBeGreaterThanOrEqual(5), { timeout: 4_000 });
  await supervisor.close();
  // 500 + 1000 before readiness, then ~500 twice more; an un-reset backoff
  // would have spent 2000 + 4000 on those last two waits alone.
  expect(runs[4]! - runs[0]!).toBeLessThan(3_500);
});

describe("a message", () => {
  const event = {
    accountExternalId: "T123",
    actor: { displayName: "Ada", externalUserId: "U1" },
    content: [{ text: "hi", type: "text" as const }],
    conversation: {
      displayName: null,
      externalConversationId: "D1",
      externalScopeId: "T123",
      externalThreadId: null,
      type: "dm" as const,
    },
    eventId: "E1",
    occurredAt: "2026-09-22T10:00:00Z",
    provider: "slack",
    providerMessageId: "1.1",
    trigger: "direct-message" as const,
  };
  type RunInput = Parameters<ChannelAdapter["connection"]["run"]>[0];

  /** A connected session whose transport does what `transport` does. */
  async function connected(
    client: ChannelHostClient,
    transport: (input: RunInput) => Promise<void>,
  ) {
    const adapter: ChannelAdapter = {
      connection: {
        inspect: vi.fn(async () => inspection),
        async run(input) {
          await input.onReady();
          await transport(input);
          await new Promise<void>((resolve) => {
            input.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
      manifest: slackChannelProviderManifest,
      outbound: { send: vi.fn() },
    };
    const supervisor = new ChannelConnectionSupervisor(
      client,
      new ChannelAdapterRegistry([adapter]),
    );
    await supervisor.opened(1);
    await supervisor.handle(syncRequest(), context(1));
    return supervisor;
  }
  const said = (client: ChannelHostClient) =>
    vi.mocked(client.reportConnectionHealth).mock.calls.map(([{ detail }]) => detail);

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(["not_found", "bad_request", "forbidden", "unauthorized"])(
    "leaves a refused health report at rest (%s)",
    async (code) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const client = host();
      const report = vi
        .mocked(client.reportConnectionHealth)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValue(Object.assign(new Error("Declined"), { code }));
      const supervisor = await connected(client, async () => undefined);
      try {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(report.mock.calls.map(([input]) => input.status)).toEqual([
          "connecting",
          "connected",
        ]);
      } finally {
        await supervisor.close();
      }
    },
  );

  it("reports a quiet connection until the Home confirms it is ready", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const client = host();
    const report = vi
      .mocked(client.reportConnectionHealth)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        Object.assign(new Error("Home unavailable"), { code: "internal", retryable: false }),
      )
      .mockRejectedValueOnce(new Error("Home unavailable"));
    const running = vi.fn(async () => undefined);
    const supervisor = await connected(client, running);
    try {
      await vi.advanceTimersByTimeAsync(499);
      expect(running).toHaveBeenCalledOnce();
      expect(report).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(report).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(60_000);
      const ready = { ...report.mock.calls[0]![0], detail: null, status: "connected" };
      expect(report.mock.calls.slice(1)).toEqual([[ready], [ready], [ready]]);
      expect(client.resolveCredential).toHaveBeenCalledOnce();
    } finally {
      await supervisor.close();
    }
  });

  it("only repeats the latest status and stops when the session closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const client = host();
    const report = vi.mocked(client.reportConnectionHealth).mockRejectedValue(new Error("Busy"));
    const supervisor = await connected(client, async () => undefined);
    await vi.advanceTimersByTimeAsync(600);
    await supervisor.disconnected(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(report.mock.calls.map(([input]) => input.status)).toEqual([
      "connecting",
      "connected",
      "connected",
    ]);
  });

  it("sends the current note after an earlier readiness retry finishes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const client = host();
    const slow = Promise.withResolvers<void>();
    const report = vi
      .mocked(client.reportConnectionHealth)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Home unavailable"))
      .mockReturnValueOnce(slow.promise);
    let transport!: RunInput;
    const supervisor = await connected(client, async (input) => {
      transport = input;
    });
    try {
      await vi.advanceTimersByTimeAsync(600);
      expect(report).toHaveBeenCalledTimes(3);
      transport.onPassedOver("2.2", "unreadable");
      await vi.advanceTimersByTimeAsync(0);
      expect(report).toHaveBeenCalledTimes(3);
      slow.reject(new Error("Home unavailable"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(report).toHaveBeenCalledTimes(4);
      expect(said(client).at(-1)).toContain("could not take in every message");
    } finally {
      await supervisor.close();
    }
  });

  it("waits whatever the Host answers, and only one nobody can read is passed over; both are said", async () => {
    const outcomes: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const client = host();
    // What a Host of an earlier version says of a message it cannot take in.
    vi.mocked(client.commitIngress).mockRejectedValueOnce(new Error("Request is invalid"));
    const next = Promise.withResolvers<void>();
    const supervisor = await connected(client, async (input) => {
      const hand = (message: typeof event) =>
        input.onEvent(message).then(
          () => outcomes.push("went on"),
          () => outcomes.push("repeats"),
        );
      await hand(event);
      await next.promise;
      await hand(event);
      await hand({ ...event, eventId: "", providerMessageId: "2.2" });
    });
    await vi.waitFor(() =>
      expect(said(client).at(-1)).toContain("could not take in a message from Slack yet"),
    );
    expect(outcomes).toEqual(["repeats"]);
    next.resolve();
    await vi.waitFor(() =>
      expect(said(client).at(-1)).toBe(
        "Opensteer could not take in every message from Slack. Look in Slack for what is missing.",
      ),
    );
    expect(outcomes).toEqual(["repeats", "went on", "went on"]);
    expect(client.commitIngress).toHaveBeenCalledTimes(2);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('"providerMessageId":"2.2"'));
    await supervisor.close();
  });

  it("is taken in once the Host hears that its connection stands, however often it missed it", async () => {
    const client = host();
    let known = false;
    const supervisor = await connected(client, async (input) => {
      while (!known) {
        await input.onEvent(event).catch(() => undefined);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await input.onEvent(event);
    });
    let missed = 0;
    vi.mocked(client.reportConnectionHealth).mockImplementation(async ({ status }) => {
      if ((missed += 1) <= 3) throw new Error("The Host could not save this");
      known = status === "connected";
    });
    vi.mocked(client.commitIngress).mockImplementation(async () => {
      if (!known) throw new Error("Channel account not found");
    });
    await vi.waitFor(() => expect(said(client).at(-1)).toBeNull());
    expect(known).toBe(true);
    await supervisor.close();
  });

  it("does not wait for the reports about those before it, which are told as one", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const client = host();
    const slow = Promise.withResolvers<void>();
    const supervisor = await connected(client, async (input) => {
      vi.mocked(client.reportConnectionHealth).mockClear().mockReturnValue(slow.promise);
      for (let row = 0; row < 10; row += 1) {
        input.onPassedOver(`${row}`, "unreadable");
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await input.onEvent(event);
    });
    await vi.waitFor(() => expect(client.commitIngress).toHaveBeenCalledTimes(1));
    expect(said(client)).toHaveLength(1);
    slow.resolve();
    await vi.waitFor(() => expect(said(client)).toHaveLength(2));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(said(client)).toHaveLength(2);
    await supervisor.close();
  });

  it("no longer waits once the provider stops offering it, and is said to be missing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const client = host();
    vi.mocked(client.commitIngress).mockRejectedValue(new Error("Request is invalid"));
    const again = Promise.withResolvers<void>();
    const supervisor = await connected(client, async (input) => {
      await input.onEvent(event).catch(() => undefined);
      await again.promise;
      await input.onEvent(event).catch(() => undefined);
    });
    await vi.waitFor(() => expect(said(client).at(-1)).toContain("will try again"));
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    again.resolve();
    await vi.waitFor(() => expect(client.commitIngress).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(said(client).at(-1)).toContain("will try again");
    await vi.advanceTimersByTimeAsync(60_000);
    // Enough to find it and send it again.
    expect(said(client).at(-1)).toMatch(
      /^Opensteer could not take in every message from Slack\. The last one was from “Ada”, Sep 2[123], .+\. Look in Slack/u,
    );
    await supervisor.close();
  });
});

/**
 * The fence every messaging-stream frame repeats. It names the Runner, its
 * boot, the primary connection this stream was granted beside, and the stream
 * itself, so a frame can never be replayed onto a later connection.
 */
const messagingFence = RunnerAuxiliaryFrameFenceSchema.parse({
  auxiliaryStreamId: "rax_11111111-1111-4111-8111-111111111111",
  bootId: "rbt_11111111-1111-4111-8111-111111111111",
  connectionGeneration: 1,
  connectionId: "rcn_11111111-1111-4111-8111-111111111111",
  connectionLeaseId: "rls_11111111-1111-4111-8111-111111111111",
  module: "messaging",
  runnerId: "rnr_11111111-1111-4111-8111-111111111111",
});

const inspection: ChannelConnectionInspection = {
  capabilities: ["messages.receive"],
  identity: {
    accountDisplayName: "Opensteer",
    connectionDisplayName: "Opensteer · Acme",
    externalAccountId: "T123",
    externalIdentityId: "U123",
    handle: "@opensteer",
    metadata: {},
  },
  issues: [],
  ready: true,
};

function host(): ChannelHostClient {
  return {
    claimDelivery: vi.fn(async () => null),
    commitIngress: vi.fn(async () => undefined),
    finishDelivery: vi.fn(async () => undefined),
    reportConnectionHealth: vi.fn(async () => undefined),
    resolveCredential: vi.fn(async () => ({
      accountId: createChannelId("account"),
      externalAccountId: "T123",
      purpose: "transport" as const,
      secrets: { token: "secret-value" },
    })),
    startDelivery: vi.fn(async () => undefined),
  };
}

function context(generation: number) {
  return { generation, signal: new AbortController().signal };
}

function syncRequest() {
  return {
    ...messagingFence,
    operation: "connections.sync" as const,
    payload: {
      connections: [
        {
          accountId: createChannelId("account"),
          connectionId: createChannelId("connection"),
          credentialGeneration: 1,
          externalAccountId: "T123",
          initialCursor: null,
          provider: "slack" as const,
          transportKind: "socket" as const,
        },
      ],
    },
    requestId: `crq_${"d".repeat(24)}`,
    type: "host.request" as const,
  };
}
