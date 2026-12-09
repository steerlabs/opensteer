import {
  BrowserAttachTicketClaimsSchema,
  browserRuntimeWireVersion,
  LocalProfileBindingSchema,
  RunnerAuxiliaryFrameFenceSchema,
  type HeldLocalProfile,
} from "@opensteer/protocol";
import {
  BrowserCapabilityLeaseSchema,
  BrowserChannelIdSchema,
  createBrowserRelayToHostMessageSchema,
} from "@opensteer/protocol/browser-relay";
import { gate } from "@opensteer/shared/test-support/observation";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BrowserRelayError, LocalBrowserRuntimeBridge } from "./browser-bridge.js";
import { BrowserModuleRelay } from "./browser-relay.js";
import type { RunnerModuleStream } from "./module-connection.js";

const storage = { storageInstanceId: randomUUID(), engine: "chromium" as const };
const binding = LocalProfileBindingSchema.parse({
  version: 1,
  engine: storage.engine,
  storageInstanceId: storage.storageInstanceId,
  bindingId: randomUUID(),
  deploymentId: `dep_${randomUUID()}`,
  runnerId: `rnr_${randomUUID()}`,
  profileId: `bpr_${randomUUID()}`,
});
function fixture(negotiated = true, stopped = false) {
  const bridge = new LocalBrowserRuntimeBridge({
    bridgeToken: "x".repeat(64),
    runtimeId: "runtime_test",
    url: new URL("http://127.0.0.1:4312"),
  });
  vi.spyOn(bridge, "capabilities").mockResolvedValue({
    wireVersion: 2,
    localProfileStorage: storage,
  });
  const relay = new BrowserModuleRelay(bridge, stopped);
  const messages: Record<string, unknown>[] = [];
  const notices = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const fence = RunnerAuxiliaryFrameFenceSchema.parse({
    auxiliaryStreamId: `rax_${randomUUID()}`,
    bootId: `rbt_${randomUUID()}`,
    connectionId: `rcn_${randomUUID()}`,
    connectionGeneration: 1,
    connectionLeaseId: `rls_${randomUUID()}`,
    module: "browser",
    runnerId: binding.runnerId,
  });
  const keys = generateKeyPairSync("ed25519");
  const stream: RunnerModuleStream = {
    ...(negotiated ? { browserWireVersion: 2 } : {}),
    fence,
    browserAttachPublicKeys: [
      {
        keyId: "test",
        publicKeyPem: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
      },
    ],
    send: async (frame) => {
      const message = createBrowserRelayToHostMessageSchema().parse(JSON.parse(String(frame)));
      messages.push(message);
      notices.get(message.type)?.resolve();
    },
  };
  const inventory = vi
    .spyOn(bridge, "localProfileInventory")
    .mockResolvedValue({ storage, profiles: [] });
  const lease = BrowserCapabilityLeaseSchema.parse({
    capabilityGeneration: 1,
    capabilityLeaseId: `bcl_${randomUUID()}`,
    runtimeId: "runtime_test",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const capability = {
    capabilityGeneration: lease.capabilityGeneration,
    capabilityLeaseId: lease.capabilityLeaseId,
    runtimeId: lease.runtimeId,
  };
  const send = (message: object) =>
    relay.handleFrame(
      Buffer.from(JSON.stringify({ ...fence, requestId: "test-request", ...message })),
      false,
    );
  const wait = (type: string) => {
    const pending = Promise.withResolvers<void>();
    notices.set(type, pending);
    return withTimeout(pending.promise, 2000, {
      timeoutError: () => new Error(`${type} never arrived`),
    });
  };
  return { bridge, relay, stream, inventory, messages, lease, capability, send, wait };
}

it("refuses an agent attach in stopped mode before asking the local browser", async () => {
  const f = fixture(true, true);
  const attach = vi.spyOn(f.bridge, "attach");
  try {
    await f.relay.attach(f.stream);
    await f.send({ type: "capability.grant", lease: f.lease });
    const failed = f.wait("browser.command-error");
    await f.send({
      type: "browser.attach",
      capability: f.capability,
      channelId: `bch_${randomUUID()}`,
      attachTicket: "abc.def.ghi",
    });
    await failed;
    expect(f.messages.at(-1)).toMatchObject({
      type: "browser.command-error",
      error: { reason: "device-stopped" },
    });
    expect(attach).not.toHaveBeenCalled();
  } finally {
    f.relay.detach();
  }
});

it("relays a person's attachment in stopped mode", async () => {
  const f = fixture(true, true);
  const attach = vi.spyOn(f.bridge, "attach").mockResolvedValue({ type: "browser.attached" });
  const now = new Date().toISOString();
  const claims = BrowserAttachTicketClaimsSchema.parse({
    access: "read-write",
    actor: "person",
    audience: "opensteer-browser-runtime",
    creationOrigin: "person",
    expiresAt: now,
    identity: { kind: "fresh" },
    issuedAt: now,
    nonce: randomUUID(),
    operationExpiresAt: now,
    remainingBudgetMs: 1000,
    runtimeId: "runtime_test",
    sessionId: `bsn_${randomUUID()}`,
    subject: "person",
    wireVersion: browserRuntimeWireVersion,
  });
  const attachTicket = `test.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test`;
  try {
    await f.relay.attach(f.stream);
    await f.send({ type: "capability.grant", lease: f.lease });
    const attached = f.wait("browser.attached");
    await f.send({
      type: "browser.attach",
      capability: f.capability,
      channelId: `bch_${randomUUID()}`,
      attachTicket,
    });
    await attached;
    expect(attach).toHaveBeenCalledOnce();
  } finally {
    f.relay.detach();
  }
});

describe("BrowserModuleRelay native profiles", () => {
  it.each([
    [true, 1011, "a pool guest's runtime that did not take the close"],
    [false, 1000, "a local runtime, as before"],
  ] as const)("answers a Host's close with %s → %s (%s)", async (pooled, code, _case) => {
    const f = fixture();
    vi.spyOn(f.bridge, "attach").mockResolvedValue({ type: "browser.attached" });
    vi.spyOn(f.bridge, "pooled", "get").mockReturnValue(pooled);
    const receipt = vi.spyOn(f.bridge, "closeWithReceipt").mockResolvedValue(1011);
    const close = vi.spyOn(f.bridge, "close");
    try {
      await f.relay.attach(f.stream);
      await f.send({ type: "capability.grant", lease: f.lease });
      const channelId = BrowserChannelIdSchema.parse(`bch_${randomUUID()}`);
      const attached = f.wait("browser.attached");
      await f.send({
        type: "browser.attach",
        capability: f.capability,
        channelId,
        attachTicket: "abc.def.ghi",
      });
      await attached;
      const closed = f.wait("browser.closed");
      await f.send({ type: "browser.close", capability: f.capability, channelId });
      await closed;
      expect(f.messages.at(-1)).toMatchObject({ type: "browser.closed", channelId, code });
      expect(receipt).toHaveBeenCalledTimes(pooled ? 1 : 0);
      expect(close).toHaveBeenCalledTimes(pooled ? 0 : 1);
    } finally {
      f.relay.detach();
    }
  });

  it("opens relay channel 33", async () => {
    const f = fixture();
    vi.spyOn(f.bridge, "attach").mockResolvedValue({ type: "browser.attached" });
    try {
      await f.relay.attach(f.stream);
      await f.send({ type: "capability.grant", lease: f.lease });
      for (let index = 0; index < 33; index++) {
        const channelId = BrowserChannelIdSchema.parse(`bch_${randomUUID()}`);
        const attached = f.wait("browser.attached");
        await f.send({
          type: "browser.attach",
          capability: f.capability,
          channelId,
          attachTicket: "abc.def.ghi",
        });
        await attached;
        expect(f.messages.at(-1)).toMatchObject({ type: "browser.attached", channelId });
      }
      expect(f.messages.filter((message) => message.type === "browser.attached")).toHaveLength(33);
    } finally {
      f.relay.detach();
    }
  });

  it("sends every inventory claim in bounded batches before execution admission", async () => {
    const f = fixture();
    const profiles: HeldLocalProfile[] = Array.from({ length: 257 }, () => ({
      phase: "ready",
      binding: {
        ...binding,
        profileId: LocalProfileBindingSchema.shape.profileId.parse(`bpr_${randomUUID()}`),
      },
    }));
    f.inventory.mockResolvedValue({ storage, profiles });
    try {
      await f.relay.attach(f.stream);
      expect(f.messages.map((m) => [(m.profiles as unknown[])?.length, m.complete])).toEqual([
        [128, false],
        [128, false],
        [1, true],
      ]);
      expect(f.messages.flatMap((m) => m.profiles)).toEqual(profiles);
    } finally {
      f.relay.detach();
    }
  });
  it("never marks an interrupted multi-batch inventory complete", async () => {
    const f = fixture();
    const claim: HeldLocalProfile = {
      phase: "ready",
      binding,
    };
    f.inventory.mockResolvedValue({ storage, profiles: Array.from({ length: 129 }, () => claim) });
    let batches = 0;
    const stream: RunnerModuleStream = {
      ...f.stream,
      send: async (frame, binary) => {
        if (++batches === 2) throw new Error("inventory transport interrupted");
        await f.stream.send(frame, binary);
      },
    };
    try {
      await expect(f.relay.attach(stream)).rejects.toThrow(/interrupted/);
      expect(f.messages).toHaveLength(1);
      expect(f.messages[0]).toMatchObject({ complete: false });
    } finally {
      f.relay.detach();
    }
  });

  it("does not claim an unreadable inventory is complete and refuses execution", async () => {
    const f = fixture();
    f.inventory.mockRejectedValue(new Error("unreadable marker"));
    try {
      await expect(f.relay.attach(f.stream)).rejects.toThrow("unreadable");
      expect(f.messages).toHaveLength(0);
      await f.send({ type: "capability.grant", lease: f.lease });
      const failed = f.wait("browser.command-error");
      await f.send({
        type: "browser.attach",
        capability: f.capability,
        channelId: `bch_${randomUUID()}`,
        attachTicket: "abc.def.ghi",
      });
      await failed;
      expect(f.messages.at(-1)).toMatchObject({
        error: { message: expect.stringContaining("inventory") },
      });
    } finally {
      f.relay.detach();
    }
  });
  it("refuses an outdated Host before sending inventory", async () => {
    const f = fixture(false);
    try {
      await expect(f.relay.attach(f.stream)).rejects.toThrow("Update this Host");
      expect(f.inventory).not.toHaveBeenCalled();
      expect(f.messages).toHaveLength(0);
    } finally {
      f.relay.detach();
    }
  });
  it("does not serialize unrelated attaches behind an engine start and forwards readiness", async () => {
    const f = fixture();
    const held = gate({ label: "first browser attachment", deadlineMs: 2000 });
    const firstId = BrowserChannelIdSchema.parse(`bch_${randomUUID()}`);
    const secondId = BrowserChannelIdSchema.parse(`bch_${randomUUID()}`);
    vi.spyOn(f.bridge, "attach").mockImplementation(async (channelId) => {
      if (channelId === firstId) await held.enter();
      return {
        type: "browser.attached",
        initialPage: {
          operationKey: channelId,
          surfaceId: `bsf_${randomUUID()}` as import("@opensteer/protocol").BrowserSurfaceId,
          navigation: "submitted",
        },
      };
    });
    try {
      await f.relay.attach(f.stream);
      await f.send({ type: "capability.grant", lease: f.lease });
      await f.send({
        type: "browser.attach",
        capability: f.capability,
        channelId: firstId,
        attachTicket: "abc.def.ghi",
      });
      await held.entered;
      const ready = f.wait("browser.attached");
      await f.send({
        type: "browser.attach",
        capability: f.capability,
        channelId: secondId,
        attachTicket: "abc.def.ghi",
      });
      await ready;
      expect(f.messages.at(-1)).toMatchObject({
        channelId: secondId,
        initialPage: { operationKey: secondId },
      });
    } finally {
      held.release();
      f.relay.detach();
    }
  });
  it.each(["attach", "delete"] as const)(
    "keeps an admitted %s correlated across capability renewal",
    async (operation) => {
      const f = fixture();
      const held = gate({ label: "admitted operation", deadlineMs: 2000 });
      const channelId = BrowserChannelIdSchema.parse(`bch_${randomUUID()}`);
      vi.spyOn(f.bridge, "attach").mockImplementation(async () => {
        await held.enter();
        return { type: "browser.attached", retained: true };
      });
      vi.spyOn(f.bridge, "deleteLocalProfile").mockImplementation(async () => {
        await held.enter();
        return "deleted";
      });
      try {
        await f.relay.attach(f.stream);
        await f.send({ type: "capability.grant", lease: f.lease });
        await f.send(
          operation === "attach"
            ? {
                type: "browser.attach",
                channelId,
                capability: f.capability,
                attachTicket: "abc.def.ghi",
              }
            : {
                type: "browser.profile.delete",
                capability: f.capability,
                binding,
                deletionId: randomUUID(),
              },
        );
        await held.entered;
        await f.send({
          type: "capability.grant",
          lease: { ...f.lease, capabilityGeneration: 2, capabilityLeaseId: `bcl_${randomUUID()}` },
        });
        const done = f.wait(
          operation === "attach" ? "browser.attached" : "browser.profile.delete.result",
        );
        held.release();
        await done;
        expect(f.messages.at(-1)).toMatchObject({
          capability: f.capability,
          requestId: "test-request",
        });
        expect(f.messages.some((message) => message.type === "browser.command-error")).toBe(false);
      } finally {
        held.release();
        f.relay.detach();
      }
    },
  );
  it("closes the exact attachment when revoked during readiness", async () => {
    const f = fixture();
    const held = gate({ label: "revoked attach", deadlineMs: 2000 });
    const channelId = BrowserChannelIdSchema.parse(`bch_${randomUUID()}`);
    const close = vi.spyOn(f.bridge, "close");
    vi.spyOn(f.bridge, "attach").mockImplementation(async () => {
      await held.enter();
      return { type: "browser.attached", retained: true };
    });
    try {
      await f.relay.attach(f.stream);
      await f.send({ type: "capability.grant", lease: f.lease });
      await f.send({
        type: "browser.attach",
        channelId,
        capability: f.capability,
        attachTicket: "abc.def.ghi",
      });
      await held.entered;
      await f.send({ type: "capability.revoke", capability: f.capability });
      close.mockClear();
      const done = f.wait("browser.command-error");
      held.release();
      await done;
      expect(close).toHaveBeenCalledWith(channelId, 4003, expect.any(String));
      expect(f.messages.some((message) => message.type === "browser.attached")).toBe(false);
    } finally {
      held.release();
      f.relay.detach();
    }
  });
  it("reports the runtime's own attach refusal to the Host unchanged", async () => {
    const f = fixture();
    const error = {
      code: "conflict",
      message: "The established native browser profile data is missing.",
      reason: "local-profile.storage-invalid",
      retryable: false,
    } as const;
    vi.spyOn(f.bridge, "attach").mockRejectedValue(
      new BrowserRelayError(error.message, { runtimeError: error }),
    );
    try {
      await f.relay.attach(f.stream);
      await f.send({ type: "capability.grant", lease: f.lease });
      const failed = f.wait("browser.command-error");
      await f.send({
        type: "browser.attach",
        capability: f.capability,
        channelId: `bch_${randomUUID()}`,
        attachTicket: "abc.def.ghi",
      });
      await failed;
      expect(f.messages.at(-1)).toMatchObject({ type: "browser.command-error", error });
    } finally {
      f.relay.detach();
    }
  });
  it("routes deletion without a live channel", async () => {
    const f = fixture();
    const deletionId = randomUUID();
    const remove = vi.spyOn(f.bridge, "deleteLocalProfile").mockResolvedValue("pending-restart");
    try {
      await f.relay.attach(f.stream);
      await f.send({ type: "capability.grant", lease: f.lease });
      const done = f.wait("browser.profile.delete.result");
      await f.send({
        type: "browser.profile.delete",
        capability: f.capability,
        binding,
        deletionId,
      });
      await done;
      expect(remove).toHaveBeenCalledWith(binding, deletionId);
      expect(f.messages.at(-1)).toMatchObject({ binding, deletionId, state: "pending-restart" });
    } finally {
      f.relay.detach();
    }
  });
});

it("closes only the channel whose runtime frame exceeds the module byte cap", async () => {
  const f = fixture();
  const sinks = new Map<
    import("@opensteer/protocol/browser-relay").BrowserChannelId,
    import("./browser-bridge.js").BrowserChannelSink
  >();
  vi.spyOn(f.bridge, "attach").mockImplementation(async (id, _ticket, sink) => {
    sinks.set(id, sink);
    return { type: "browser.attached" };
  });
  const close = vi.spyOn(f.bridge, "close").mockImplementation(() => undefined);
  const ids = [
    BrowserChannelIdSchema.parse(`bch_${randomUUID()}`),
    BrowserChannelIdSchema.parse(`bch_${randomUUID()}`),
  ];
  try {
    await f.relay.attach(f.stream);
    await f.send({ type: "capability.grant", lease: f.lease });
    for (const channelId of ids)
      await f.send({
        type: "browser.attach",
        capability: f.capability,
        channelId,
        attachTicket: "abc.def.ghi",
      });
    const failed = f.wait("browser.channel-error");
    sinks.get(ids[0]!)!.onServerMessage(ids[0]!, {
      type: "cdp.result",
      requestId: randomUUID(),
      result: { text: "x".repeat(1.2 * 1024 * 1024) },
    });
    await failed;
    expect(close).toHaveBeenCalledExactlyOnceWith(ids[0], 1011, "browser channel failed");
    expect(f.messages.at(-1)).toMatchObject({ type: "browser.channel-error", channelId: ids[0] });
    const next = f.wait("browser.server-message");
    sinks.get(ids[1]!)!.onServerMessage(ids[1]!, {
      type: "cdp.result",
      requestId: randomUUID(),
      result: { ok: true },
    });
    await next;
    expect(f.messages.at(-1)).toMatchObject({
      type: "browser.server-message",
      channelId: ids[1],
      message: { result: { ok: true } },
    });
  } finally {
    f.relay.detach();
  }
});

it("S1: enforces a live stopped predicate for agent attaches and CDP frames while allowing person frames", async () => {
  const bridge = new LocalBrowserRuntimeBridge({
    bridgeToken: "x".repeat(64),
    runtimeId: "runtime_test",
    url: new URL("http://127.0.0.1:4312"),
  });
  vi.spyOn(bridge, "capabilities").mockResolvedValue({
    wireVersion: 2,
    localProfileStorage: storage,
  });
  vi.spyOn(bridge, "localProfileInventory").mockResolvedValue({ storage, profiles: [] });
  const attach = vi.spyOn(bridge, "attach").mockResolvedValue({ type: "browser.attached" });
  const sendBridge = vi.spyOn(bridge, "send").mockResolvedValue(undefined);
  let stopped = false;
  const relay = new BrowserModuleRelay(bridge, (() => stopped) as unknown as boolean);
  const messages: Record<string, unknown>[] = [];
  const fence = RunnerAuxiliaryFrameFenceSchema.parse({
    auxiliaryStreamId: `rax_${randomUUID()}`,
    bootId: `rbt_${randomUUID()}`,
    connectionId: `rcn_${randomUUID()}`,
    connectionGeneration: 1,
    connectionLeaseId: `rls_${randomUUID()}`,
    module: "browser",
    runnerId: binding.runnerId,
  });
  const keys = generateKeyPairSync("ed25519");
  const lease = BrowserCapabilityLeaseSchema.parse({
    capabilityGeneration: 1,
    capabilityLeaseId: `bcl_${randomUUID()}`,
    runtimeId: "runtime_test",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const capability = {
    capabilityGeneration: lease.capabilityGeneration,
    capabilityLeaseId: lease.capabilityLeaseId,
    runtimeId: lease.runtimeId,
  };
  const send = (message: Record<string, unknown>) =>
    relay.handleFrame(
      Buffer.from(JSON.stringify({ ...fence, requestId: `req:${randomUUID()}`, ...message })),
      false,
    );
  const agentTicket = `h.${Buffer.from(JSON.stringify({ actor: "agent" })).toString("base64url")}.s`;
  const personTicket = `h.${Buffer.from(JSON.stringify({ actor: "person" })).toString("base64url")}.s`;
  try {
    await relay.attach({
      browserWireVersion: 2,
      fence,
      browserAttachPublicKeys: [
        {
          keyId: "test",
          publicKeyPem: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
        },
      ],
      send: async (frame) => {
        messages.push(createBrowserRelayToHostMessageSchema().parse(JSON.parse(String(frame))));
      },
    });
    await send({ type: "capability.grant", lease });
    const openChannel = BrowserChannelIdSchema.parse(`bch_${randomUUID()}`);
    await send({
      type: "browser.attach",
      capability,
      channelId: openChannel,
      attachTicket: personTicket,
    });
    await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(1));

    stopped = true;
    const refusedChannel = BrowserChannelIdSchema.parse(`bch_${randomUUID()}`);
    await send({
      type: "browser.attach",
      capability,
      channelId: refusedChannel,
      attachTicket: agentTicket,
    });
    await vi.waitFor(() =>
      expect(messages.at(-1)).toMatchObject({
        type: "browser.command-error",
        channelId: refusedChannel,
        error: { code: "forbidden" },
      }),
    );
    expect(attach).toHaveBeenCalledTimes(1);

    const cdpRequestId = randomUUID();
    await relay.handleFrame(
      Buffer.from(
        JSON.stringify({
          ...fence,
          type: "browser.client-message",
          capability,
          channelId: openChannel,
          message: {
            type: "cdp.command",
            requestId: cdpRequestId,
            command: { method: "Runtime.evaluate", parameters: { expression: "1" } },
          },
        }),
        "utf8",
      ),
      false,
    );
    await vi.waitFor(() =>
      expect(messages.at(-1)).toMatchObject({
        type: "browser.server-message",
        channelId: openChannel,
        message: { type: "cdp.error", requestId: cdpRequestId, error: { code: "forbidden" } },
      }),
    );
    expect(sendBridge).not.toHaveBeenCalled();

    stopped = false;
    const resumedChannel = BrowserChannelIdSchema.parse(`bch_${randomUUID()}`);
    await send({
      type: "browser.attach",
      capability,
      channelId: resumedChannel,
      attachTicket: agentTicket,
    });
    await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(2));
  } finally {
    relay.detach();
  }
});

it("does not block client messages behind slow browser.health.request or pooled browser.close", async () => {
  const bridge = new LocalBrowserRuntimeBridge({
    bridgeToken: "x".repeat(64),
    runtimeId: "runtime_test",
    url: new URL("http://127.0.0.1:4312"),
  });
  Object.defineProperty(bridge, "pooled", { value: true });
  vi.spyOn(bridge, "capabilities").mockResolvedValue({
    wireVersion: 2,
    localProfileStorage: storage,
  });
  vi.spyOn(bridge, "localProfileInventory").mockResolvedValue({ storage, profiles: [] });
  vi.spyOn(bridge, "attach").mockResolvedValue({ type: "browser.attached" });
  const sendBridge = vi.spyOn(bridge, "send").mockResolvedValue(undefined);

  let resolveHealth!: (v: Awaited<ReturnType<typeof bridge.health>>) => void;
  const healthPromise = new Promise<Awaited<ReturnType<typeof bridge.health>>>((r) => {
    resolveHealth = r;
  });
  vi.spyOn(bridge, "health").mockReturnValue(healthPromise);

  let resolveClose!: (code: number) => void;
  const closePromise = new Promise<number>((r) => {
    resolveClose = r;
  });
  const closeWithReceipt = vi.spyOn(bridge, "closeWithReceipt").mockReturnValue(closePromise);

  const relay = new BrowserModuleRelay(bridge);
  const messages: Record<string, unknown>[] = [];
  const fence = RunnerAuxiliaryFrameFenceSchema.parse({
    auxiliaryStreamId: `rax_${randomUUID()}`,
    bootId: `rbt_${randomUUID()}`,
    connectionId: `rcn_${randomUUID()}`,
    connectionGeneration: 1,
    connectionLeaseId: `rls_${randomUUID()}`,
    module: "browser",
    runnerId: binding.runnerId,
  });
  const keys = generateKeyPairSync("ed25519");
  const lease = BrowserCapabilityLeaseSchema.parse({
    capabilityGeneration: 1,
    capabilityLeaseId: `bcl_${randomUUID()}`,
    runtimeId: "runtime_test",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const capability = {
    capabilityGeneration: lease.capabilityGeneration,
    capabilityLeaseId: lease.capabilityLeaseId,
    runtimeId: lease.runtimeId,
  };
  const send = (message: Record<string, unknown>) =>
    relay.handleFrame(
      Buffer.from(JSON.stringify({ ...fence, requestId: `req:${randomUUID()}`, ...message })),
      false,
    );
  const ticket = `h.${Buffer.from(JSON.stringify({ actor: "person" })).toString("base64url")}.s`;
  try {
    await relay.attach({
      browserWireVersion: 2,
      fence,
      browserAttachPublicKeys: [
        {
          keyId: "test",
          publicKeyPem: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
        },
      ],
      send: async (frame) => {
        messages.push(createBrowserRelayToHostMessageSchema().parse(JSON.parse(String(frame))));
      },
    });
    await send({ type: "capability.grant", lease });
    const chanA = BrowserChannelIdSchema.parse(`bch_${randomUUID()}`);
    const chanB = BrowserChannelIdSchema.parse(`bch_${randomUUID()}`);
    await send({ type: "browser.attach", capability, channelId: chanA, attachTicket: ticket });
    await send({ type: "browser.attach", capability, channelId: chanB, attachTicket: ticket });
    await vi.waitFor(() =>
      expect(messages.filter((m) => m.type === "browser.attached")).toHaveLength(2),
    );

    // Start a stalled health check and a stalled pooled close on chanA.
    await send({ type: "browser.health.request" });
    await send({ type: "browser.close", capability, channelId: chanA });
    expect(closeWithReceipt).toHaveBeenCalledTimes(1);

    // A client message arriving mid-close for chanA is dropped cleanly because chanA was
    // removed synchronously before awaiting closeWithReceipt.
    await relay.handleFrame(
      Buffer.from(
        JSON.stringify({
          ...fence,
          type: "browser.client-message",
          capability,
          channelId: chanA,
          message: {
            type: "input.key",
            surfaceId: "tab_1",
            action: "down",
            key: "a",
            code: "KeyA",
            modifiers: [],
          },
        }),
      ),
      false,
    );
    expect(sendBridge).not.toHaveBeenCalled();

    // Interactive input on chanB proceeds immediately while both health and chanA close are pending.
    await relay.handleFrame(
      Buffer.from(
        JSON.stringify({
          ...fence,
          type: "browser.client-message",
          capability,
          channelId: chanB,
          message: {
            type: "input.key",
            surfaceId: "tab_1",
            action: "down",
            key: "b",
            code: "KeyB",
            modifiers: [],
          },
        }),
      ),
      false,
    );
    expect(sendBridge).toHaveBeenCalledTimes(1);
    expect(sendBridge).toHaveBeenCalledWith(chanB, expect.objectContaining({ key: "b" }));

    resolveHealth({
      state: "ready",
      runtimeId: "runtime_test",
      sessionId: null,
      detail: null,
      checkedAt: new Date().toISOString(),
    });
    resolveClose(1000);
    await vi.waitFor(() => {
      expect(messages.some((m) => m.type === "browser.health")).toBe(true);
      expect(messages.some((m) => m.type === "browser.closed" && m.channelId === chanA)).toBe(true);
    });

    // A slow health probe that resolves after detach must not emit a stale-fenced reply.
    let resolveStaleHealth!: (v: Awaited<ReturnType<typeof bridge.health>>) => void;
    vi.spyOn(bridge, "health").mockReturnValue(
      new Promise((r) => {
        resolveStaleHealth = r;
      }),
    );
    const countBefore = messages.length;
    await send({ type: "browser.health.request" });
    relay.detach();
    resolveStaleHealth({
      state: "ready",
      runtimeId: "runtime_test",
      sessionId: null,
      detail: null,
      checkedAt: new Date().toISOString(),
    });
    // Flush microtasks so the detached health continuation runs to completion.
    await Promise.resolve();
    await Promise.resolve();
    expect(messages).toHaveLength(countBefore);
  } finally {
    relay.detach();
  }
});
