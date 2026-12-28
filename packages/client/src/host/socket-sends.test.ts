import { createId } from "@opensteer/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPersonalHost } from "../mock/mock-personal-host.js";
import { HttpHostClient } from "./host-session-client.js";

/*
 * On a phone a connection can die and say nothing. A message goes out on the live socket, where an
 * answer to "are you there?" speaks for it; HTTP stays the way of every Home that does not offer it.
 */

const disposals: (() => void)[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.useRealTimers();
});

type Sent = {
  type: string;
  id: string;
  nonce: string;
  command: { type: string; idempotencyKey: string };
};

async function phone(options: { readonly offers: boolean }) {
  const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  const overHttp: string[] = [];
  const urls: string[] = [];
  /** Whether what is sent now kills its connection, and whether the Home answers messages. */
  const link = { dead: false, answers: true, httpDead: false };
  const sends: Sent[] = [];
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    reconnectBaseDelayMs: 0,
    realtimeLiveness: { idleMs: 15_000, deadlineMs: 6_000, urgentDeadlineMs: 3_000 },
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/v1/rpc/commands.dispatch") {
        const command = JSON.parse(String(init!.body)) as { type: string; idempotencyKey: string };
        overHttp.push(command.idempotencyKey);
        if (link.httpDead) return new Promise<Response>(() => undefined);
      }
      return host.fetch(input, init);
    },
    webSocketFactory: (url) => {
      urls.push(url);
      const socket = host.connect();
      let dead = false;
      const transmit = socket.send.bind(socket);
      socket.send = (data) => {
        const frame = JSON.parse(String(data)) as Sent;
        if (frame.type === "client.send") sends.push(frame);
        // Once dead, a connection stays dead: only a new one reaches the Home.
        dead ||= link.dead;
        if (dead) return;
        if (frame.type === "client.attach" && options.offers)
          socket.deliver({ type: "host.sends" } as never);
        if (frame.type === "client.send") {
          if (!link.answers) return;
          void host
            .fetch("http://scoped-host/v1/rpc/commands.dispatch", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(frame.command),
            })
            .then(async (response) =>
              socket.deliver({
                type: "host.send.result",
                id: frame.id,
                status: response.status,
                body: await response.text(),
              } as never),
            );
          return;
        }
        transmit(data);
      };
      return socket;
    },
  });
  disposals.push(() => {
    client.dispose();
    host.dispose();
  });
  const loaded = client.load();
  await vi.advanceTimersByTimeAsync(500);
  await loaded;
  expect(client.getSnapshot().connection).toBe("connected");
  // The client keeps only tasks somebody opened; the mock Home knows them all.
  const threadId = host.client.getSnapshot().threads[0]!.id;
  const send = (idempotencyKey: string) =>
    client.dispatch({
      type: "thread.sendMessage",
      threadId,
      content: [{ type: "text", text: "Are you there?" }],
      idempotencyKey,
    });
  return { client, host, link, overHttp, sends, send, threadId, urls };
}

it("sends a message on the live socket once the Home offers it", async () => {
  const { overHttp, send, sends, urls } = await phone({ offers: true });
  expect(new URL(urls[0]!).searchParams.get("opensteer_sends")).toBe("1");
  const sent = send("live");
  await vi.advanceTimersByTimeAsync(10);
  expect(await sent).toMatchObject({ type: "thread.sendMessage" });
  expect(sends.map(({ command }) => command.idempotencyKey)).toEqual(["live"]);
  expect(overHttp).toEqual([]);
});

it("goes over HTTP at once with a Home that offers nothing", async () => {
  const { overHttp, send, sends } = await phone({ offers: false });
  const sent = send("older-home");
  await vi.advanceTimersByTimeAsync(10);
  expect(await sent).toMatchObject({ type: "thread.sendMessage" });
  expect(overHttp).toEqual(["older-home"]);
  expect(sends).toEqual([]);
});

it("replaces a socket that says nothing within five seconds of a message", async () => {
  const { client, link, overHttp, send, sends, urls } = await phone({ offers: true });
  link.dead = true;
  const before = urls.length;
  const failed = send("silent").catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(4_900);
  expect(urls).toHaveLength(before);
  link.dead = false;
  await vi.advanceTimersByTimeAsync(200);
  // Its fate is unknown, so the outbox sends it again under the same key.
  expect(await failed).toBeInstanceOf(Error);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(urls.length).toBeGreaterThan(before);
  expect(client.getSnapshot().connection).toBe("connected");
  const again = send("silent");
  await vi.advanceTimersByTimeAsync(10);
  expect(await again).toMatchObject({ type: "thread.sendMessage" });
  expect(sends.map(({ command }) => command.idempotencyKey)).toEqual(["silent", "silent"]);
  expect(overHttp).toEqual([]);
});

it("never cuts off a living connection because the Home takes long", async () => {
  const { link, send, sends, urls } = await phone({ offers: true });
  link.answers = false;
  const before = urls.length;
  const failed = send("slow").catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(urls).toHaveLength(before);
  expect(sends).toHaveLength(1);
  // The limit of an unanswered request is the one HTTP has.
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await failed).toBeInstanceOf(Error);
  expect(sends).toHaveLength(1);
});

it("stops on the live socket", async () => {
  const { client, overHttp, sends, threadId } = await phone({ offers: true });
  const stopped = client.stopTask(threadId);
  await vi.advanceTimersByTimeAsync(10);
  await stopped;
  expect(sends.map(({ command }) => command.type)).toEqual(["thread.stop"]);
  expect(overHttp).toEqual([]);
});

/** A task with a reply under way, open on this phone. */
async function working(app: Awaited<ReturnType<typeof phone>>) {
  const task = app.host.client.getSnapshot().threads.find(({ status }) => status === "running")!;
  app.client.activateThread(task.id);
  await vi.advanceTimersByTimeAsync(500);
  return task.id;
}

it("stops a reply by itself on the next connection when this one is dead, with one press", async () => {
  const app = await phone({ offers: true });
  const { client, link, overHttp, sends } = app;
  const task = await working(app);
  link.dead = true;
  let done = false;
  const stopped = client.stopRun(task).then(() => (done = true));
  await vi.advanceTimersByTimeAsync(4_900);
  link.dead = false;
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(done).toBe(true);
  await stopped;
  expect(sends.map(({ command }) => command.type)).toEqual(["run.interrupt", "run.interrupt"]);
  expect(new Set(sends.map(({ command }) => command.idempotencyKey)).size).toBe(1);
  expect(overHttp).toEqual([]);
});

it("stops the reply a screen names while it reconnects, over whatever road is alive", async () => {
  const app = await phone({ offers: true });
  const { client, host, link, overHttp, sends } = app;
  const task = await working(app);
  const run = client.getThreadTranscript(task)!.getSnapshot().runQueue[0]!.id;
  link.httpDead = true;
  for (const socket of host.sockets) socket.close();
  let done = false;
  const stopped = client.stopRun(task, run).then(() => (done = true));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(done).toBe(true);
  await stopped;
  // Sent, on one key on both roads: the Home stops once.
  const keys = [...overHttp, ...sends.map(({ command }) => command.idempotencyKey)];
  expect(new Set(keys).size).toBe(1);
});

it("never repeats a Stop of a whole task, which names no Run", async () => {
  const { client, link, overHttp, sends, threadId } = await phone({ offers: true });
  link.dead = true;
  const failed = client.stopTask(threadId).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(4_900);
  link.dead = false;
  await vi.advanceTimersByTimeAsync(1_500);
  // By now other work may run in that task. The person is told, and decides.
  expect(await failed).toBeInstanceOf(Error);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sends.map(({ command }) => command.type)).toEqual(["thread.stop"]);
  expect(overHttp).toEqual([]);
});

it("sends a Stop of a whole task once, as soon as the connection it is waiting for is back", async () => {
  const { client, host, link, overHttp, sends, threadId } = await phone({ offers: true });
  link.httpDead = true;
  for (const socket of host.sockets) socket.close();
  const stopped = client.stopTask(threadId);
  await vi.advanceTimersByTimeAsync(2_000);
  await stopped;
  expect(sends.map(({ command }) => command.type)).toEqual(["thread.stop"]);
  expect(overHttp).toEqual([]);
});

it("says after five seconds that a Stop of a whole task did not go out, having sent nothing", async () => {
  const { client, host, link, overHttp, sends, threadId } = await phone({ offers: true });
  link.dead = true;
  for (const socket of host.sockets) socket.close();
  let failed: unknown;
  void client.stopTask(threadId).catch((error: unknown) => (failed = error));
  await vi.advanceTimersByTimeAsync(4_900);
  expect(failed).toBeUndefined();
  await vi.advanceTimersByTimeAsync(200);
  expect(failed).toBeInstanceOf(Error);
  link.dead = false;
  await vi.advanceTimersByTimeAsync(60_000);
  expect([...sends, ...overHttp]).toEqual([]);
});

it("sends no Stop of a whole task from a phone that slept meanwhile", async () => {
  const { client, host, link, overHttp, sends, threadId } = await phone({ offers: true });
  for (const socket of host.sockets) socket.close();
  link.dead = true;
  const failed = client.stopTask(threadId).catch((error: unknown) => error);
  // The clock went on for an hour while no timer ran.
  vi.setSystemTime(Date.now() + 3_600_000);
  link.dead = false;
  for (const socket of host.sockets) socket.close();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(await failed).toBeInstanceOf(Error);
  expect([...sends, ...overHttp]).toEqual([]);
});

it("gives up a Stop of a whole task at once when the app lets go of this Home", async () => {
  const { client, host, link, threadId } = await phone({ offers: true });
  link.dead = true;
  for (const socket of host.sockets) socket.close();
  let failed: unknown;
  void client.stopTask(threadId).catch((error: unknown) => (failed = error));
  await vi.advanceTimersByTimeAsync(100);
  client.dispose();
  await vi.advanceTimersByTimeAsync(10);
  expect(failed).toBeInstanceOf(Error);
});

it.each(["the sign-in ends", "the app lets go of this Home"] as const)(
  "gives up a waiting Stop when %s",
  async (ending) => {
    const app = await phone({ offers: true });
    const { client, host, link, sends } = app;
    const task = await working(app);
    link.dead = true;
    let failed: unknown;
    void client.stopRun(task).catch((error: unknown) => (failed = error));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(failed).toBeUndefined();
    if (ending === "the sign-in ends")
      for (const socket of host.sockets) socket.emit("close", { code: 4401, reason: "" });
    else client.dispose();
    await vi.advanceTimersByTimeAsync(10);
    expect(failed).toBeInstanceOf(Error);
    link.dead = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sends).toHaveLength(1);
  },
);

it("says a refused Stop at once and does not repeat it", async () => {
  const { client, sends } = await phone({ offers: true });
  const refused = client.stopTask(createId("thread")).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(10);
  expect(await refused).toBeInstanceOf(Error);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sends).toHaveLength(1);
});
