import { slackChannelProviderManifest } from "@opensteer/channel-core";
import { RunnerIdSchema } from "@opensteer/core";
import type { RunnerAuxiliaryStream } from "@opensteer/orchestration";
import {
  RunnerAuxiliaryFrameFenceSchema,
  RunnerBootIdSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
} from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { MessagingRelayHub, type MessagingRelayPeer } from "./messaging-relay-hub.js";

describe("MessagingRelayHub", () => {
  it("retains a flapped assignment through the renewed auxiliary lease", () => {
    let now = Date.parse("2026-09-12T12:00:00.000Z");
    const hub = new MessagingRelayHub({ now: () => now });
    const peer: MessagingRelayPeer = {
      close: vi.fn(),
      id: "peer-1",
      send: vi.fn(async () => undefined),
    };
    const initial = stream(new Date(now + 1_000).toISOString());
    hub.attach(peer, initial);
    hub.renew(peer, stream(new Date(now + 60_000).toISOString()));
    now += 2_000;

    hub.detach(peer, "transport-disconnected");

    expect(hub.assignableRunnerIds()).toEqual([initial.identity.runnerId]);
  });

  it("says when a computer's messaging service connected or went away, once each", () => {
    const changed: string[] = [];
    const hub = new MessagingRelayHub({ onChanged: (runnerId) => changed.push(runnerId) });
    const peer = { close: () => undefined, id: "messaging-peer", send: async () => undefined };
    const attached = stream(new Date(Date.now() + 30_000).toISOString());
    const { runnerId } = attached.identity;
    hub.attach(peer, attached);
    hub.renew(peer, attached);
    expect(changed).toEqual([runnerId]);
    hub.detach(peer, "transport-disconnected");
    hub.detach(peer, "transport-disconnected");
    expect(changed).toEqual([runnerId, runnerId]);
  });

  it("ends a request whose computer goes away while it is still being sent", async () => {
    const hub = new MessagingRelayHub();
    const sent = Promise.withResolvers<void>();
    const peer = { close: () => undefined, id: "messaging-peer", send: () => sent.promise };
    const attached = stream(new Date(Date.now() + 30_000).toISOString());
    hub.attach(peer, attached);
    const answer = hub.request(attached.identity.runnerId, "connections.sync", {});
    hub.detach(peer, "transport-disconnected");
    // The caller has nothing to listen to yet: an unheard failure would end the Home here.
    await new Promise((resolve) => setImmediate(resolve));
    sent.resolve();
    await expect(answer).rejects.toMatchObject({ code: "conflict", retryable: true });
  });

  it("announces a delivery only to a connected computer that takes the announcement", () => {
    const hub = new MessagingRelayHub();
    const send = vi.fn(async () => {
      throw new Error("The socket closed");
    });
    const peer = { close: () => undefined, id: "messaging-peer", send };
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    const older = stream(expiresAt);
    const { runnerId } = older.identity;
    hub.deliveriesAvailable(runnerId);
    hub.attach(peer, older);
    hub.deliveriesAvailable(runnerId);
    expect(send).not.toHaveBeenCalled();
    hub.detach(peer, "transport-disconnected");
    hub.attach(peer, stream(expiresAt, { deliveryWake: 1 }));
    // Its socket failing is not the caller's concern: the computer asks as it connects again.
    hub.deliveriesAvailable(runnerId);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      ...older.fence,
      type: "host.deliveries.available",
    });
  });
});

function stream(
  streamLeaseExpiresAt: string,
  offered: { readonly deliveryWake?: 1 } = {},
): RunnerAuxiliaryStream {
  const runnerId = RunnerIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111");
  const bootId = RunnerBootIdSchema.parse("rbt_11111111-1111-4111-8111-111111111111");
  const connectionId = RunnerConnectionIdSchema.parse("rcn_11111111-1111-4111-8111-111111111111");
  const connectionLeaseId = RunnerConnectionLeaseIdSchema.parse(
    "rls_11111111-1111-4111-8111-111111111111",
  );
  const fence = RunnerAuxiliaryFrameFenceSchema.parse({
    auxiliaryStreamId: "rax_11111111-1111-4111-8111-111111111111",
    bootId,
    connectionGeneration: 1,
    connectionId,
    connectionLeaseId,
    module: "messaging",
    runnerId,
  });
  return {
    auxiliaryStreamId: fence.auxiliaryStreamId,
    fence,
    identity: {
      allowedModules: ["messaging"],
      bootId,
      capabilities: [],
      connectionGeneration: 1,
      personalRemoteAccessGeneration: null,
      connectionId,
      connectionLeaseId,
      environmentIds: [],
      fence,
      modules: {
        messaging: {
          ...offered,
          capabilities: [
            {
              manifest: slackChannelProviderManifest,
              provider: "slack",
              transportKinds: ["socket"],
            },
          ],
        },
      },
      name: "Messaging service",
      runnerId,
      runnerKind: "managed",
      runtimeVersion: "test",
    },
    streamLeaseExpiresAt,
  };
}
