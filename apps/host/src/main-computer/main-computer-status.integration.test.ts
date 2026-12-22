import {
  createPersonalStreamCache,
  HttpHostClient,
  type PersonalStreamCache,
  type WebSocketClient,
} from "@opensteer/client/host";
import { memoryCheckpointStorage } from "@opensteer/client/test-support";
import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import type { ScopedHostMessage } from "@opensteer/protocol/personal-sync";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  startPrivateMachineHost,
  type PrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";
import { AccountRetry } from "../access/account-retry.js";
import { MainComputerLeaseKeeper } from "./lease-keeper.js";
import { databaseMainComputerState } from "./main-computer-state.js";
import { FakeMainComputerAccount } from "./main-computer.test-support.js";

/** An app a person runs. One opened over the `streamCache` of another starts from what it kept. */
function app(host: PrivateMachineHost, streamCache?: PersonalStreamCache) {
  let sockets = 0;
  const attached: { readonly cursor?: unknown }[] = [];
  const told: ScopedHostMessage[] = [];
  const client = new HttpHostClient({
    baseUrl: host.origin,
    ...(streamCache ? { streamCache } : {}),
    fetch: (url, init) =>
      fetch(url, {
        ...init,
        headers: { ...Object.fromEntries(new Headers(init?.headers)), ...host.ownerHeaders },
      }),
    webSocketFactory: (url) => {
      sockets += 1;
      const socket = new WebSocket(url, { headers: host.ownerHeaders });
      const send = socket.send.bind(socket) as (data: string) => void;
      socket.send = (data: string) => {
        const message = JSON.parse(data) as { type: string; cursor?: unknown };
        if (message.type === "client.attach") attached.push(message);
        send(data);
      };
      socket.on("message", (data: Buffer) => {
        const frame = JSON.parse(data.toString()) as ScopedHostMessage;
        if ("scope" in frame && frame.scope.kind === "shell") told.push(frame);
      });
      return socket as unknown as WebSocketClient;
    },
  });
  const shows = (state: "ok" | "waiting-to-confirm") =>
    vi.waitFor(() => expect(client.getSnapshot().mainComputer?.state).toBe(state), {
      timeout: 10_000,
      interval: 20,
    });
  return { client, shows, attached, told, sockets: () => sockets };
}

it("a pause the network ends is over by itself: in the app left open and in the one opened again", async () => {
  const clone = await cloneTestDatabase("host");
  const account = new FakeMainComputerAccount();
  let host: PrivateMachineHost | undefined;
  const keepers: MainComputerLeaseKeeper[] = [];
  /** Opensteer starts, as at a launch: it holds no lease until the Account grants one. */
  const start = async () => {
    keepers.at(-1)?.close();
    const keeper = new MainComputerLeaseKeeper({
      state: databaseMainComputerState(host!.store.database),
      account,
      deploymentId: DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd"),
      hostInstanceId: HostInstanceIdSchema.parse("hst_01234567-89ab-4cde-8f01-23456789abcd"),
      kind: "mac",
      fallbackName: () => "host.local",
      linked: async () => true,
      retry: new AccountRetry(() => 50),
    });
    keepers.push(keeper);
    await keeper.start();
  };
  const opened: HttpHostClient[] = [];
  const open = (streamCache?: PersonalStreamCache) => {
    const next = app(host!, streamCache);
    opened.push(next.client);
    return next;
  };
  try {
    host = await startPrivateMachineHost(clone.url, { logger: false });
    account.reachable = false;
    await start();

    const left = open();
    await left.client.load();
    await left.shows("waiting-to-confirm");
    account.reachable = true;
    await left.shows("ok");
    expect(left.sockets()).toBe(1);

    // Paused again, seen by an app that is closed before the pause ends.
    const cache = createPersonalStreamCache(memoryCheckpointStorage());
    account.reachable = false;
    await start();
    const closed = open(cache);
    await closed.client.load();
    await closed.shows("waiting-to-confirm");
    await left.shows("waiting-to-confirm");
    const kept = () => cache.latestShell();
    await vi.waitFor(
      async () =>
        expect((await kept())?.state.mainComputer).toMatchObject({ state: "waiting-to-confirm" }),
      { timeout: 10_000 },
    );
    closed.client.dispose();
    account.reachable = true;
    await left.shows("ok");

    // It goes on from what it kept, and is told the pause is over, not everything anew.
    const { cursor } = (await kept())!;
    const reopened = open(cache);
    await reopened.client.load();
    await reopened.shows("ok");
    expect(reopened.attached[0]).toMatchObject({ cursor });
    expect(reopened.told.map(({ type }) => type)).not.toContain("host.snapshot");
    expect(
      reopened.told.flatMap((frame) => (frame.type === "host.changes" ? frame.changes : [])),
    ).toContainEqual(
      expect.objectContaining({
        entityKind: "main-computer",
        value: expect.objectContaining({ state: "ok" }),
      }),
    );
  } finally {
    keepers.at(-1)?.close();
    for (const client of opened) client.dispose();
    await host?.close();
    await clone.drop();
  }
});
