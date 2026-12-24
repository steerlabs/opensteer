import { once } from "node:events";
import type { Socket } from "node:net";
import { expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { hostedStandard } from "./hosted-cdp.js";

it("gives an agent the cloud browser's answers and events in the order they were sent, also out of one packet", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No mock port");
  server.on("connection", (socket) => {
    const wire = Reflect.get(socket, "_socket") as Socket;
    socket.on("message", (raw) => {
      const { id, method, sessionId } = JSON.parse(raw.toString()) as {
        id: number;
        method: string;
        sessionId?: string;
      };
      const page = { targetId: "page", url: "https://example.test/", title: "Page" };
      const targetInfo = { ...page, type: "page", attached: true, canAccessOpener: false };
      const answers: Record<string, object> = {
        "Opensteer.tabs": { tabs: [{ ...page, id: "tab", openerId: null }] },
        "Target.attachToTarget": { sessionId: "physical" },
        "Target.getTargetInfo": { targetInfo },
        "Target.getTargets": { targetInfos: [targetInfo] },
      };
      wire.cork();
      socket.send(JSON.stringify({ id, sessionId, result: answers[method] ?? {} }));
      if (method === "Page.getFrameTree")
        socket.send(JSON.stringify({ sessionId, method: "Page.loadEventFired", params: {} }));
      wire.uncork();
    });
  });
  const life = new AbortController();
  const agent = hostedStandard(
    {
      grant: async () => `ws://127.0.0.1:${address.port}`,
      authorize: async () => {},
      targets: async () => {},
    },
    life.signal,
  );
  const heard: { id?: number; method?: string; result?: { sessionId?: string } }[] = [];
  agent.onFrame((frame) => heard.push(JSON.parse(frame.toString()) as (typeof heard)[number]));
  const ask = async (id: number, method: string, more: object = {}) => {
    await agent.send(Buffer.from(JSON.stringify({ id, method, ...more })));
    await expect.poll(() => heard.some((message) => message.id === id)).toBe(true);
  };
  try {
    await ask(1, "Target.attachToTarget", { params: { targetId: "page", flatten: true } });
    const sessionId = heard.find(({ id }) => id === 1)?.result?.sessionId;
    await ask(2, "Page.enable", { sessionId });
    heard.length = 0;
    await ask(3, "Page.getFrameTree", { sessionId });
    await expect.poll(() => heard.length).toBe(2);
    expect(heard.map(({ id, method }) => id ?? method)).toEqual([3, "Page.loadEventFired"]);
  } finally {
    life.abort();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
