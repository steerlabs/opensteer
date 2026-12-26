import { slackChannelProviderManifest, type ChannelAdapter } from "@opensteer/channel-core";
import { RunnerAuxiliaryFrameFenceSchema } from "@opensteer/protocol";
import type { RunnerModuleStream } from "@opensteer/runner-client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MessagingModule } from "./messaging-module.js";

const fence = RunnerAuxiliaryFrameFenceSchema.parse({
  auxiliaryStreamId: "rax_11111111-1111-4111-8111-111111111111",
  bootId: "rbt_11111111-1111-4111-8111-111111111111",
  connectionGeneration: 1,
  connectionId: "rcn_11111111-1111-4111-8111-111111111111",
  connectionLeaseId: "rls_11111111-1111-4111-8111-111111111111",
  module: "messaging",
  runnerId: "rnr_11111111-1111-4111-8111-111111111111",
});

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** A module on one stream of a Host that has nothing to send, holding one Slack account. */
async function attached(negotiated: Pick<RunnerModuleStream, "deliveryWake">) {
  const adapter: ChannelAdapter = {
    connection: {
      inspect: vi.fn(),
      run: ({ signal }) =>
        new Promise((resolve) => signal.addEventListener("abort", () => resolve())),
    },
    manifest: slackChannelProviderManifest,
    outbound: { send: vi.fn() },
  };
  const module = new MessagingModule([adapter]);
  let claims = 0;
  const receive = (frame: object) =>
    module.handleFrame(Buffer.from(JSON.stringify({ ...fence, ...frame })), false);
  const stream: RunnerModuleStream = {
    ...negotiated,
    browserAttachPublicKeys: undefined,
    fence,
    send: async (frame) => {
      const { operation, requestId, type } = JSON.parse(String(frame));
      if (type !== "runtime.request") return;
      if (operation === "delivery.claim") claims += 1;
      const result =
        operation === "delivery.claim"
          ? { claimed: null }
          : operation === "credential.resolve"
            ? {
                accountId: "cha_00000000-0000-4000-8000-000000000001",
                externalAccountId: "T1",
                purpose: "transport",
                secrets: {},
              }
            : {};
      await receive({ ok: true, requestId, result, type: "host.response" });
    },
  };
  /** Connects, and is told by the Host which account it holds, as on every connection. */
  const connect = async () => {
    await module.attach(stream);
    await receive({
      operation: "connections.sync",
      payload: {
        connections: [
          {
            accountId: "cha_00000000-0000-4000-8000-000000000001",
            connectionId: "con_00000000-0000-4000-8000-000000000001",
            credentialGeneration: 1,
            externalAccountId: "T1",
            initialCursor: null,
            provider: "slack",
            transportKind: "socket",
          },
        ],
      },
      requestId: "crq_aaaaaaaaaaaaaaaaaaaaaaaa",
      type: "host.request",
    });
    await vi.advanceTimersByTimeAsync(0);
  };
  await connect();
  return { claims: () => claims, connect, module, receive };
}

it("offers the wake, and waits for it once the Host confirmed it", async () => {
  const { claims, module, receive } = await attached({ deliveryWake: 1 });
  expect(module.descriptor()).toMatchObject({ deliveryWake: 1 });
  expect(claims()).toBe(1);
  await vi.advanceTimersByTimeAsync(59_000);
  expect(claims()).toBe(1);
  await receive({ type: "host.deliveries.available" });
  await vi.advanceTimersByTimeAsync(0);
  expect(claims()).toBe(2);
  await module.detach();
  await module.close();
});

it("keeps asking twice a second on a stream of a Host that did not", async () => {
  const { claims, module } = await attached({});
  expect(claims()).toBe(1);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(claims()).toBe(21);
  await module.detach();
  await module.close();
});

it("asks at once on every reconnect, and never while disconnected", async () => {
  const { claims, connect, module } = await attached({ deliveryWake: 1 });
  await module.detach();
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(claims()).toBe(1);
  await connect();
  expect(claims()).toBe(2);
  await module.detach();
  await module.close();
});
