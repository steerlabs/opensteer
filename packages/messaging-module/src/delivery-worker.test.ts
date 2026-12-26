import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChannelDeliveryError,
  createChannelId,
  slackChannelProviderManifest,
  type ChannelAdapter,
} from "@opensteer/channel-core";
import type { ClaimedChannelDelivery } from "@opensteer/channel-protocol";
import { ChannelAdapterRegistry } from "./adapter-registry.js";
import type { ChannelHostClient } from "./host-client.js";
import { ChannelDeliveryWorker } from "./delivery-worker.js";

describe("ChannelDeliveryWorker", () => {
  it("claims work only while a fenced messaging stream is authoritative", async () => {
    const claimDelivery = vi.fn(async () => null);
    const worker = new ChannelDeliveryWorker(host({ claimDelivery }), registry(adapter()));
    worker.start();
    worker.wake();
    expect(claimDelivery).not.toHaveBeenCalled();

    worker.resume({ hostWakes: false });
    await vi.waitFor(() => expect(claimDelivery).toHaveBeenCalledOnce());
    await worker.pause();
    worker.wake();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(claimDelivery).toHaveBeenCalledOnce();
    await worker.close();
  });

  it("clamps a provider's retry delay to what the wire accepts", async () => {
    const outbound = adapter({
      send: vi.fn(async () => {
        throw new ChannelDeliveryError("slow down", "retryable", { retryAfterSeconds: 1_000_000 });
      }),
    });
    const client = host({ claim: claimed() });

    await run(client, outbound);

    expect(client.finishDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "retryable-failed", retryAfterSeconds: 86_400 }),
    );
  });

  it("separates a refusal from a lost answer", async () => {
    const dead = adapter({
      send: vi.fn(async () => {
        throw new ChannelDeliveryError("the bot is not in that channel", "dead");
      }),
    });
    const deadClient = host({ claim: claimed() });
    await run(deadClient, dead);
    expect(deadClient.finishDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "dead" }),
    );

    const lost = adapter({
      send: vi.fn(async () => {
        throw new Error("socket hang up");
      }),
    });
    const lostClient = host({ claim: claimed() });
    await run(lostClient, lost);
    expect(lostClient.finishDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "unknown" }),
    );
  });

  it("kills a delivery no installed adapter can carry", async () => {
    const client = host({ claim: claimed({ provider: "unknown-provider" }) });
    await run(client, adapter());
    expect(client.finishDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "dead", error: expect.stringContaining("adapter") }),
    );
  });

  it("does not poll or claim while inactive with zero assigned connections, and wakes immediately when activated", async () => {
    vi.useFakeTimers();
    try {
      const claimDelivery = vi.fn(async () => null);
      const worker = new ChannelDeliveryWorker(host({ claimDelivery }), registry(adapter()), {
        active: false,
      });
      worker.start();
      worker.resume({ hostWakes: false });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(claimDelivery).not.toHaveBeenCalled();

      worker.setActive(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(claimDelivery).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(claimDelivery).toHaveBeenCalledTimes(3);

      worker.setActive(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(claimDelivery).toHaveBeenCalledTimes(3);
      await worker.close();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("when the Host says there is work", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    function wakeable(claimDelivery: ChannelHostClient["claimDelivery"]) {
      const client = host({ claimDelivery });
      const outbound = adapter();
      const worker = new ChannelDeliveryWorker(client, registry(outbound));
      worker.start();
      worker.resume({ hostWakes: true });
      return { client, outbound, worker };
    }

    it("asks as it connects, then once a minute instead of twice a second", async () => {
      const claimDelivery = vi.fn(async () => null);
      const { worker } = wakeable(claimDelivery);
      await vi.advanceTimersByTimeAsync(0);
      expect(claimDelivery).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(claimDelivery).toHaveBeenCalledTimes(1 + 60);
      await worker.close();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("sends what a wake announces at once, and what a lost one did within a minute", async () => {
      const waiting: ClaimedChannelDelivery[] = [];
      const { outbound, worker } = wakeable(async () => waiting.shift() ?? null);
      await vi.advanceTimersByTimeAsync(0);
      waiting.push(claimed());
      worker.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(outbound.outbound.send).toHaveBeenCalledOnce();
      waiting.push(claimed());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(outbound.outbound.send).toHaveBeenCalledTimes(2);
      await worker.close();
    });

    it("asks again for a delivery committed while the Host answered that there was none", async () => {
      const answer = Promise.withResolvers<null>();
      const claimDelivery = vi
        .fn<ChannelHostClient["claimDelivery"]>()
        .mockReturnValueOnce(answer.promise)
        .mockResolvedValueOnce(claimed())
        .mockResolvedValue(null);
      const { outbound, worker } = wakeable(claimDelivery);
      worker.wake();
      answer.resolve(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(outbound.outbound.send).toHaveBeenCalledOnce();
      await worker.close();
    });

    it("asks again soon after a claim that failed, until the Host answers one", async () => {
      const claimDelivery = vi
        .fn<ChannelHostClient["claimDelivery"]>()
        .mockRejectedValueOnce(new Error("The Host did not answer"))
        .mockRejectedValueOnce(new Error("The Host did not answer"))
        .mockResolvedValue(null);
      const { worker } = wakeable(claimDelivery);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(claimDelivery).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(claimDelivery).toHaveBeenCalledTimes(3);
      await worker.close();
    });

    it("sends everything one wake announces, in the order it is claimed", async () => {
      const waiting = Array.from({ length: 250 }, () => claimed());
      const order = waiting.map(({ delivery }) => delivery.id);
      const { client, worker } = wakeable(async () => waiting.shift() ?? null);
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(client.finishDelivery).toHaveBeenCalledTimes(250));
      expect(vi.mocked(client.startDelivery).mock.calls.map(([id]) => id)).toEqual(order);
      await worker.close();
    });
  });

  describe("when its last connection goes", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("claims nothing more after the send under way, and still finishes that send", async () => {
      const sending = Promise.withResolvers<{ receipt: { ts: string } }>();
      const send = vi.fn(() => sending.promise);
      const claimDelivery = vi.fn(async () => claimed());
      const client = host({ claimDelivery });
      const worker = new ChannelDeliveryWorker(client, registry(adapter({ send })));
      worker.start();
      worker.resume({ hostWakes: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledOnce();
      // Another pass waits behind the running one; more deliveries are pending for both.
      worker.wake();
      worker.setActive(false);
      sending.resolve({ receipt: { ts: "2.2" } });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(claimDelivery).toHaveBeenCalledOnce();
      expect(client.finishDelivery).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ outcome: "sent", receipt: { ts: "2.2" } }),
      );
      await worker.close();
    });

    it("sends and finishes a delivery whose claim is answered afterwards", async () => {
      const answer = Promise.withResolvers<ClaimedChannelDelivery>();
      const claimDelivery = vi.fn(() => answer.promise);
      const client = host({ claimDelivery });
      const outbound = adapter();
      const worker = new ChannelDeliveryWorker(client, registry(outbound));
      worker.start();
      worker.resume({ hostWakes: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(claimDelivery).toHaveBeenCalledOnce();
      worker.setActive(false);
      const claim = claimed();
      answer.resolve(claim);
      await vi.advanceTimersByTimeAsync(2_000);
      // The Host leased it to this worker, with what the send needs: it is not left to expire.
      expect(client.startDelivery).toHaveBeenCalledExactlyOnceWith(
        claim.delivery.id,
        claim.claimToken,
      );
      expect(outbound.outbound.send).toHaveBeenCalledOnce();
      expect(client.finishDelivery).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ deliveryId: claim.delivery.id, outcome: "sent" }),
      );
      expect(claimDelivery).toHaveBeenCalledOnce();
      await worker.close();
    });
  });
});

async function run(client: ChannelHostClient, installed: ChannelAdapter): Promise<void> {
  const worker = new ChannelDeliveryWorker(client, registry(installed));
  worker.resume({ hostWakes: false });
  worker.wake();
  await vi.waitFor(() => expect(client.finishDelivery).toHaveBeenCalled());
  await worker.close();
}

function registry(installed: ChannelAdapter): ChannelAdapterRegistry {
  return new ChannelAdapterRegistry([installed]);
}

function adapter(outbound: Partial<ChannelAdapter["outbound"]> = {}): ChannelAdapter {
  return {
    connection: { inspect: vi.fn(), run: vi.fn() },
    manifest: slackChannelProviderManifest,
    outbound: {
      send: vi.fn(async () => ({ receipt: { ts: "2.2" } })),
      ...outbound,
    },
  };
}

function claimed(overrides: Partial<ClaimedChannelDelivery> = {}): ClaimedChannelDelivery {
  return {
    claimToken: "t".repeat(40),
    delivery: {
      accountId: createChannelId("account"),
      attempts: 1,
      audience: "conversation",
      content: [{ text: "hello", type: "text" }],
      conversationId: createChannelId("conversation"),
      createdAt: "2026-08-10T00:00:00.000Z",
      id: createChannelId("delivery"),
      kind: "reply",
      lastError: null,
      messageId: null,
      receipt: null,
      status: "leased",
      updatedAt: "2026-08-10T00:00:00.000Z",
    },
    destination: {
      externalConversationId: "C1",
      externalScopeId: "T1",
      externalThreadId: "1786320000.000100",
      externalUserId: null,
    },
    lease: {
      accountId: createChannelId("account"),
      externalAccountId: "T1",
      purpose: "delivery",
      secrets: { botToken: "xoxb-test" },
    },
    provider: "slack",
    ...overrides,
  };
}

function host(
  options: {
    readonly claim?: ClaimedChannelDelivery;
    readonly claimDelivery?: ChannelHostClient["claimDelivery"];
  } = {},
): ChannelHostClient {
  const remaining = options.claim ? [options.claim] : [];
  return {
    claimDelivery: options.claimDelivery ?? vi.fn(async () => remaining.shift() ?? null),
    commitIngress: vi.fn(async () => undefined),
    finishDelivery: vi.fn(async () => undefined),
    reportConnectionHealth: vi.fn(async () => undefined),
    resolveCredential: vi.fn(),
    startDelivery: vi.fn(async () => undefined),
  };
}
