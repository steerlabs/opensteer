import { standardCdpMaxPending } from "@opensteer/browser-core/session-cdp-router";
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { HostedCdp } from "./hosted-cdp.js";

afterEach(() => {
  vi.useRealTimers();
});
async function fixture() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const socket = new EventEmitter();
  const receive = (frame: unknown) => socket.emit("message", JSON.stringify(frame));
  const page = {
    id: "desk",
    targetId: "page",
    title: "Desk",
    url: "https://example.test",
    openerId: null,
    documentId: "doc",
  };
  const held: number[] = [];
  const wire = Object.assign(socket, {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    terminate: () => {},
    send(frame: string) {
      const { id, method } = JSON.parse(frame);
      if (method === "Target.getTargetInfo") {
        receive({ id, result: { targetInfo: { ...page, type: "page", attached: false } } });
        return;
      }
      if (method.startsWith("Input.") || method === "Runtime.evaluate") {
        held.push(id);
        return;
      }
      const result =
        method === "Opensteer.tabs"
          ? { tabs: [page] }
          : method === "Target.attachToTarget"
            ? { sessionId: "wire" }
            : {};
      receive({ id, result });
    },
  });
  const cdp = new HostedCdp({
    standard: true,
    grant: async () => "ws://example.test",
    authorize: async () => {},
    connect: () => wire as unknown as WebSocket,
    onEvent: () => {},
    targets: async () => {},
  });
  const { sessionId } = (await cdp.request({
    method: "Target.attachToTarget",
    parameters: { targetId: "page", flatten: true },
  })) as { sessionId: string };
  const send = (method = "Input.dispatchMouseEvent") =>
    cdp.dispatch({ method, sessionId, parameters: { type: "mousePressed", x: 3, y: 4 } });
  const frame = (method: string, parentId = "page") =>
    receive({
      method: "Target." + method,
      params:
        method === "targetCreated" || method === "targetInfoChanged"
          ? { targetInfo: { type: "iframe", targetId: "frame", parentId } }
          : { targetId: "frame" },
    });
  return { cdp, send, frame, receive, held };
}

it.each(["targetInfoChanged", "targetDestroyed", "targetCrashed"])(
  "ends only outstanding input one second after %s",
  async (method) => {
    const f = await fixture();
    try {
      const first = await f.send();
      const late = await f.send("Input.dispatchKeyEvent");
      const other = await f.send("Runtime.evaluate");
      f.frame("targetCreated", "other");
      f.frame("targetDestroyed");
      f.frame("targetCreated");
      await vi.advanceTimersByTimeAsync(2000);
      f.frame(method);
      const after = await f.send();
      await vi.advanceTimersByTimeAsync(999);
      f.receive({ id: f.held[1], result: {} });
      await expect(late.result).resolves.toEqual({});
      const check = expect(first.result).rejects.toBeInstanceOf(OperationOutcomeUnknown);
      await vi.advanceTimersByTimeAsync(1);
      f.held.forEach((id) => f.receive({ id, result: {} }));
      await check;
      await Promise.all([other.result, after.result]);
      expect(f.held).toHaveLength(4);
    } finally {
      f.cdp.close();
    }
  },
);

it("returns every pending slot after a frame leaves a full attachment", async () => {
  const f = await fixture();
  try {
    for (let round = 0; round < 2; round++) {
      const answers = [];
      for (let i = 0; i < standardCdpMaxPending; i++) {
        const { result } = await f.send();
        answers.push(result.catch((error: unknown) => error));
      }
      f.frame("targetInfoChanged");
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.held).toHaveLength((round + 1) * standardCdpMaxPending);
      for (const answer of await Promise.all(answers))
        expect(answer).toBeInstanceOf(OperationOutcomeUnknown);
    }
  } finally {
    f.cdp.close();
  }
});

it.each(["Page.frameDetached", "Page.frameNavigated"])(
  "uses %s on the attached channel",
  async (method) => {
    const f = await fixture();
    try {
      const { result } = await f.send();
      const check = expect(result).rejects.toBeInstanceOf(OperationOutcomeUnknown);
      f.receive({
        sessionId: "wire",
        method,
        params: { frameId: "frame", frame: { id: "frame", parentId: "page" } },
      });
      await vi.advanceTimersByTimeAsync(1000);
      f.receive({ id: f.held[0], result: {} });
      await check;
    } finally {
      f.cdp.close();
    }
  },
);

it("follows a nested iframe to its page without restarting the grace period", async () => {
  const f = await fixture();
  try {
    f.frame("targetCreated");
    f.receive({
      method: "Target.targetCreated",
      params: { targetInfo: { type: "iframe", targetId: "inner", parentFrameId: "frame" } },
    });
    const { result } = await f.send();
    const check = expect(result).rejects.toBeInstanceOf(OperationOutcomeUnknown);
    f.receive({ method: "Target.targetDestroyed", params: { targetId: "inner" } });
    await vi.advanceTimersByTimeAsync(900);
    f.frame("targetDestroyed");
    await vi.advanceTimersByTimeAsync(100);
    f.receive({ id: f.held[0], result: {} });
    await check;
  } finally {
    f.cdp.close();
  }
});
