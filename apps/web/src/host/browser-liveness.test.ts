import { HttpHostClient } from "@opensteer/client/host";
import { MockPersonalHost, type MockPersonalSocket } from "@opensteer/client/mock";
import { socketPartsParameter } from "@opensteer/protocol/personal-sync";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserLiveness } from "./browser-liveness.js";

const disposals: (() => void)[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.useRealTimers();
});

/** A browser on a line that opens a socket in `opensInMs`, and answers nothing while `silent`. */
function browser(opensInMs: number, options: { readonly parts?: boolean } = {}) {
  const host = new MockPersonalHost();
  const line = { opensInMs, silent: false };
  const sockets: MockPersonalSocket[] = [];
  const client = new HttpHostClient({
    baseUrl: "http://home",
    capabilities: [],
    fetch: host.fetch,
    random: () => 1,
    realtimeLiveness: browserLiveness,
    webSocketFactory: (url) => {
      expect(new URL(url).searchParams.has(socketPartsParameter)).toBe(true);
      const socket = host.connect();
      // The mock opens at once, by a microtask of its own: this one opens when the line lets it.
      socket.readyState = 0.5;
      const opens = setTimeout(() => {
        if (socket.readyState === 3) return;
        socket.readyState = 1;
        socket.emit("open", {});
      }, line.opensInMs);
      const close = socket.close.bind(socket);
      socket.close = () => {
        clearTimeout(opens);
        close();
      };
      const send = socket.send.bind(socket);
      const deliver = socket.deliver.bind(socket);
      socket.deliver = (frame) => {
        if (!line.silent) deliver(frame);
      };
      const waiting: string[] = [];
      socket.send = (data) => {
        const { type } = JSON.parse(String(data)) as { type: string };
        if (line.silent) return void waiting.push(String(data));
        for (const held of waiting.splice(0)) send(held);
        send(data);
        if (type === "client.attach" && options.parts !== false)
          socket.deliver({ type: "host.parts", count: 0 });
      };
      sockets.push(socket);
      return socket;
    },
  });
  disposals.push(() => {
    client.dispose();
    host.dispose();
  });
  client.connection.retry();
  return { client, line, sockets, phase: () => client.connection.getSnapshot().phase };
}
const text = { type: "host.text", h: 9, o: 0, n: 6, t: "hello " } as const;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

it("connects a line that needs almost fifteen seconds at the first attempt, as ever", async () => {
  const { phase, sockets } = browser(14_500);
  await pass(14_400);
  expect(phase()).toBe("connecting");
  await pass(600);
  expect(phase()).toBe("ready");
  expect(sockets).toHaveLength(1);
});

it("takes short turns once a line went silent, and none after one that closed", async () => {
  const quick = browser(300);
  await pass(20_000);
  expect(quick.phase()).toBe("ready");
  quick.sockets[0]!.deliver(text);
  quick.line.silent = true;
  quick.line.opensInMs = 1_000_000;
  await pass(14_100);
  expect(quick.sockets).toHaveLength(2);
  await pass(4_000);
  expect(quick.sockets).toHaveLength(3);

  const slow = browser(300);
  await pass(2_000);
  expect(slow.phase()).toBe("ready");
  slow.line.opensInMs = 13_000;
  slow.sockets[0]!.close();
  await pass(14_000);
  expect(slow.phase()).toBe("ready");
  expect(slow.sockets).toHaveLength(2);
});

it("keeps a line that is busy with one large message in the middle of a reply", async () => {
  const { line, phase, sockets } = browser(300);
  await pass(2_000);
  const [socket] = sockets;
  socket!.deliver(text);
  // 512 KiB at 300 kbit/s: fourteen seconds in which nothing else gets through.
  socket!.deliver({ type: "host.parts", count: 32 });
  line.silent = true;
  const whole = JSON.stringify({ ...text, t: "x".repeat(3_200) });
  const size = Math.ceil(whole.length / 32);
  for (let part = 0; part < 32; part++) {
    await pass(440);
    socket!.emit("message", { data: whole.slice(part * size, (part + 1) * size) });
    expect(phase()).toBe("ready");
  }
  line.silent = false;
  socket!.deliver(text);
  await pass(60_000);
  expect(phase()).toBe("ready");
  expect(sockets).toHaveLength(1);
});

it("refuses parts as soon as they are more than any message may be", async () => {
  const { phase, sockets } = browser(300);
  await pass(2_000);
  const [socket] = sockets;
  socket!.deliver({ type: "host.parts", count: 1_000 });
  const part = "é".repeat(64 * 1_024);
  for (let sent = 0; sent < 8; sent++) socket!.emit("message", { data: part });
  expect(phase()).toBe("ready");
  socket!.emit("message", { data: "x" });
  expect(phase()).toBe("recovering");
  expect(socket!.readyState).toBe(3);
});

it("waits for a large message that an older Home sends whole", async () => {
  const { line, phase, sockets } = browser(300, { parts: false });
  await pass(2_000);
  sockets[0]!.deliver(text);
  line.silent = true;
  await pass(20_000);
  line.silent = false;
  sockets[0]!.deliver(text);
  await pass(60_000);
  expect(phase()).toBe("ready");
  expect(sockets).toHaveLength(1);
});

it("replaces a line that goes dead in the middle of a reply, or of a large message", async () => {
  for (const within of [false, true]) {
    const { line, sockets } = browser(300);
    await pass(2_000);
    sockets[0]!.deliver(text);
    if (within) {
      sockets[0]!.deliver({ type: "host.parts", count: 32 });
      sockets[0]!.emit("message", { data: "{" });
    }
    line.silent = true;
    await pass(13_900);
    expect(sockets).toHaveLength(1);
    await pass(200);
    expect(sockets).toHaveLength(2);
  }
});
