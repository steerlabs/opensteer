import type { RunnerConfig } from "@opensteer/config";
import { createId } from "@opensteer/core";
import {
  RunnerAuxiliaryStreamIdSchema,
  RunnerBootIdSchema,
  RunnerChallengeIdSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
  RunnerToHostMessageSchema,
  type RunnerConnectionFence,
} from "@opensteer/protocol";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { prepareMessagingModule, type PreparedMessagingModule } from "../messaging/prepare.js";
import { ReconnectingHostConnection } from "./host-connection.js";

const expiresAt = () => new Date(Date.now() + 120_000).toISOString();
const challenge = () => ({
  challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
  expiresAt: expiresAt(),
  hostSessionId: "h".repeat(32),
  nonce: "n".repeat(32),
});

/**
 * A Host that admits every module, and says `afterWelcome` to a messaging stream in the same
 * breath as its welcome, as the real one does on every connection.
 */
async function startHost(afterWelcome: readonly object[]) {
  const server = createServer();
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const sockets = new WebSocketServer({ perMessageDeflate: false, server });
  const ready: string[] = [];
  const messaging: { readonly [key: string]: unknown }[] = [];
  let fence: RunnerConnectionFence | undefined;
  sockets.on("connection", (socket, request) => {
    const say = (message: object) => socket.send(JSON.stringify(message));
    const module = /\/auxiliary\/(\w+)$/u.exec(request.url ?? "")?.[1];
    if (module) {
      say({ ...challenge(), module, type: "host.auxiliary.challenge" });
      let stream: object | undefined;
      socket.on("message", (raw) => {
        const message = JSON.parse(raw.toString()) as { readonly [key: string]: unknown };
        if (stream) {
          if (module === "messaging") messaging.push(message);
          // Nothing waits to be sent; every other request is taken.
          if (message.type === "runtime.request")
            say({
              ...stream,
              ok: true,
              requestId: message.requestId,
              result: message.operation === "delivery.claim" ? { claimed: null } : {},
              type: "host.response",
            });
          return;
        }
        stream = {
          ...fence,
          auxiliaryStreamId: RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`),
          module,
        };
        say({
          ...stream,
          ...(module === "messaging" ? { deliveryWake: 1 } : {}),
          heartbeatIntervalMs: 60_000,
          serverTime: new Date().toISOString(),
          streamLeaseExpiresAt: expiresAt(),
          type: "host.auxiliary.welcome",
        });
        if (module === "messaging") for (const frame of afterWelcome) say({ ...stream, ...frame });
      });
      return;
    }
    say({ ...challenge(), proofFormatVersion: 2, runEventsVersion: 2, type: "host.challenge" });
    socket.on("message", (raw) => {
      const message = RunnerToHostMessageSchema.parse(JSON.parse(raw.toString()));
      if (message.type === "runner.enroll") {
        fence = {
          bootId: message.descriptor.bootId,
          connectionGeneration: 1,
          connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
          connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
          runnerId: message.descriptor.runnerId,
        };
        say({
          ...fence,
          allowedModules: ["messaging", "shell"],
          connectionLeaseExpiresAt: expiresAt(),
          environmentIds: [],
          heartbeatIntervalMs: 60_000,
          serverTime: new Date().toISOString(),
          type: "host.welcome",
        });
      } else if (message.type === "runner.auxiliary.ticket-request")
        say({
          ...fence,
          expiresAt: expiresAt(),
          module: message.module,
          requestId: message.requestId,
          ticket: "ticket.for.module",
          type: "host.auxiliary.ticket",
        });
      else if (message.type === "runner.modules.report")
        ready.push(...message.modules.map(({ module: name }) => name));
    });
  });
  return {
    messaging,
    ready,
    url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    close: async () => {
      for (const client of sockets.clients) client.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function connect(hostUrl: URL, messagingModule: PreparedMessagingModule) {
  const pair = generateKeyPairSync("ed25519");
  const runnerId = createId("runner");
  const identity = {
    createdAt: new Date().toISOString(),
    environmentId: createId("environment"),
    lastConnectionGeneration: 0,
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
    runnerId,
    version: 3 as const,
  };
  return new ReconnectingHostConnection({
    bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
    config: {
      dataDirectory: "/tmp/opensteer-module-attach-test",
      deploymentShape: { kind: "personal" },
      enrollmentToken: "r".repeat(32),
      hostUrl,
      mode: "development",
      modules: ["messaging", "shell"],
      name: "A Mac",
      nodeExecutable: process.execPath,
      runnerId,
      runnerKind: "local",
    } as unknown as RunnerConfig,
    identity,
    identityStore: {
      acceptHostConnection: async ({ connectionGeneration }) => ({
        ...identity,
        lastConnectionGeneration: connectionGeneration,
      }),
    },
    logger: { error: () => undefined, info: () => undefined },
    messagingModule,
    runtimeVersion: "test",
    shellModule: {
      descriptor: {
        hostPublicKey:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
        platform: "darwin",
      },
      helperBinary: process.execPath,
      hostKeyPath: "/runner/shell_host_ed25519",
    },
  });
}

it("keeps what the Host says with its welcome until messaging is attached, and holds up no other stream", async () => {
  const requestId = "crq_aaaaaaaaaaaaaaaaaaaaaaaa";
  const host = await startHost([
    {
      operation: "connections.sync",
      payload: {
        connections: [
          {
            accountId: "cha_00000000-0000-4000-8000-000000000001",
            connectionId: "con_00000000-0000-4000-8000-000000000001",
            credentialGeneration: 1,
            externalAccountId: "apple-account",
            initialCursor: null,
            provider: "imessage",
            transportKind: "computer",
          },
        ],
      },
      requestId,
      type: "host.request",
    },
    { type: "host.deliveries.available" },
  ]);
  // A Mac without the desktop app: it takes the account, and says what it lacks.
  const messaging = prepareMessagingModule({
    bridge: undefined,
    dataDirectory: "/tmp/opensteer-module-attach-test",
    platform: "darwin",
  })!;
  const { module } = messaging;
  const attaching = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const attach = module.attach.bind(module);
  module.attach = async (stream) => {
    attaching.resolve();
    await release.promise;
    await attach(stream);
  };
  const connection = connect(host.url, messaging);
  const stop = new AbortController();
  const running = connection.run(stop.signal);
  try {
    await attaching.promise;
    // Messaging is still attaching: the shell's stream opens beside it all the same.
    await vi.waitFor(() => expect(host.ready).toEqual(["shell"]));
    expect(host.messaging).toEqual([]);
    release.resolve();
    // The accounts it was given are taken, and the reply that waits is asked for.
    await vi.waitFor(() => {
      expect(host.messaging).toContainEqual(
        expect.objectContaining({ ok: true, requestId, type: "runtime.response" }),
      );
      expect(host.messaging).toContainEqual(
        expect.objectContaining({ operation: "delivery.claim", type: "runtime.request" }),
      );
    });
    expect(host.ready).toEqual(["shell", "messaging"]);
  } finally {
    release.resolve();
    stop.abort();
    await running;
    connection.close();
    await module.close();
    await host.close();
  }
});
