import {
  createPersonalStreamCache,
  HttpHostClient,
  type PersonalStreamCache,
  type WebSocketClient,
} from "@opensteer/client/host";
import { memoryCheckpointStorage } from "@opensteer/client/test-support";
import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  startPrivateMachineHost,
  type PrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";
import { MainComputerLeaseKeeper } from "./lease-keeper.js";
import { databaseMainComputerState } from "./main-computer-state.js";
import { FakeMainComputerAccount } from "./main-computer.test-support.js";

/** An app a person runs. One opened over the `streamCache` of another starts from what it kept. */
function app(host: PrivateMachineHost, streamCache?: PersonalStreamCache) {
  let sockets = 0;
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
      return new WebSocket(url, { headers: host.ownerHeaders }) as unknown as WebSocketClient;
    },
  });
  const shows = (state: "ok" | "waiting-to-confirm") =>
    vi.waitFor(() => expect(client.getSnapshot().mainComputer?.state).toBe(state), {
      timeout: 10_000,
      interval: 20,
    });
  return { client, shows, sockets: () => sockets };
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
      retryDelay: () => 50,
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
    const storage = memoryCheckpointStorage();
    account.reachable = false;
    await start();
    const closed = open(createPersonalStreamCache(storage));
    await closed.client.load();
    await closed.shows("waiting-to-confirm");
    await left.shows("waiting-to-confirm");
    await vi.waitFor(() => expect(storage.values.size).toBeGreaterThan(0), { timeout: 10_000 });
    closed.client.dispose();
    account.reachable = true;
    await left.shows("ok");

    const reopened = open(createPersonalStreamCache(storage));
    await reopened.client.load();
    await reopened.shows("ok");
  } finally {
    keepers.at(-1)?.close();
    for (const client of opened) client.dispose();
    await host?.close();
    await clone.drop();
  }
});
