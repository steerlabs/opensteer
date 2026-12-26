import { standardCdpMaxPending } from "@opensteer/browser-core/session-cdp-router";
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { HostedCdp } from "./hosted-cdp.js";

afterEach(() => {
  vi.useRealTimers();
});
async function fixture(standard = true) {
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
    standard,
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
  return { cdp, send, frame, receive, held, sessionId, socket };
}

it.each([false, true])(
  "answers a pending tab call from its close alone (confirmed %s)",
  async (confirmed) => {
    const f = await fixture(false);
    try {
      const { result } = await f.cdp.dispatch({
        method: "Runtime.evaluate",
        sessionId: f.sessionId,
        parameters: { expression: "submit()" },
        ...(confirmed ? { replyBudget: { maxBytes: 2048, maxEntries: 64, maxDepth: 8 } } : {}),
      });
      const answer = result.catch((error: unknown) => error);
      f.receive({ method: "Target.targetDestroyed", params: { targetId: "page" } });
      // No advance of the clock and no answer from the destroyed page.
      const error = await Promise.race([answer, new Promise((resolve) => setImmediate(resolve))]);
      expect(error).toBeInstanceOf(OperationOutcomeUnknown);
      expect(error).toMatchObject({ message: "the tab was closed while this ran" });
      expect(f.held).toHaveLength(1);
    } finally {
      f.cdp.close();
    }
  },
);

it.each([false, true])(
  "keeps a write answered just before its tab closes (confirmed %s)",
  async (confirmed) => {
    const f = await fixture(false);
    try {
      const { result } = await f.cdp.dispatch({
        method: "Input.insertText",
        parameters: { text: "a" },
        sessionId: f.sessionId,
        ...(confirmed ? { replyBudget: { maxBytes: 2048, maxEntries: 64, maxDepth: 8 } } : {}),
      });
      f.receive({ id: f.held[0], result: { received: true } });
      f.receive({ method: "Target.targetDestroyed", params: { targetId: "page" } });
      await expect(result).resolves.toEqual({ received: true });
    } finally {
      f.cdp.close();
    }
  },
);

it("ends a read on the closed tab without implying it might have acted", async () => {
  const f = await fixture(false);
  try {
    const { result } = await f.cdp.dispatch({
      method: "Runtime.evaluate",
      parameters: { expression: "document" },
      sessionId: f.sessionId,
    });
    f.receive({ method: "Target.targetDestroyed", params: { targetId: "page" } });
    await expect(result).rejects.toMatchObject({
      code: "conflict",
      message: "the tab was closed while this ran",
    });
  } finally {
    f.cdp.close();
  }
});

it("answers a pending write on explicit detach without saying the tab closed", async () => {
  const f = await fixture(false);
  try {
    const { result } = await f.send();
    const answer = result.catch((error: unknown) => error);
    await f.cdp.request({
      method: "Target.detachFromTarget",
      parameters: { sessionId: f.sessionId },
    });
    const error = await Promise.race([answer, new Promise((resolve) => setImmediate(resolve))]);
    expect(error).toBeInstanceOf(OperationOutcomeUnknown);
    expect(error).not.toMatchObject({ message: "the tab was closed while this ran" });
  } finally {
    f.cdp.close();
  }
});

it("keeps an interrupted write unknown when the connection breaks, unlike a read", async () => {
  const f = await fixture(false);
  try {
    const write = await f.send();
    const read = await f.cdp.dispatch({
      method: "Runtime.evaluate",
      parameters: { expression: "document" },
      sessionId: f.sessionId,
    });
    const answers = Promise.allSettled([write.result, read.result]);
    f.socket.emit("close");
    const [sent, observed] = await answers;
    expect(sent).toMatchObject({ status: "rejected", reason: expect.any(OperationOutcomeUnknown) });
    expect(sent).toMatchObject({
      reason: {
        message:
          "the connection broke while this ran; it may have happened. Look at the page before doing it again.",
      },
    });
    expect(observed.status).toBe("rejected");
    if (observed.status === "rejected")
      expect(observed.reason).not.toBeInstanceOf(OperationOutcomeUnknown);
    expect(f.held).toHaveLength(2);
  } finally {
    f.cdp.close();
  }
});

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

/** A cloud browser whose tabs the test sets, and what the Home hears of them. */
async function tabs(...ids: string[]) {
  const socket = new EventEmitter();
  const receive = (frame: unknown) => socket.emit("message", JSON.stringify(frame));
  const row = (id: string) => ({
    id: "tab-" + id,
    targetId: id,
    title: id,
    url: "https://example.test/" + id,
    openerId: null,
    documentId: id,
  });
  const f = {
    open: ids,
    closed: [] as string[],
    /** How often the browser was asked for its list. */
    looks: 0,
    says: (method: string, targetId: string) =>
      receive({
        method: "Target." + method,
        params:
          method === "targetDestroyed" ? { targetId } : { targetInfo: { type: "page", targetId } },
      }),
  };
  const wire = Object.assign(socket, {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    terminate: () => {},
    send(frame: string) {
      const { id, method } = JSON.parse(frame);
      const answer = () =>
        receive({ id, result: method === "Opensteer.tabs" ? { tabs: f.open.map(row) } : {} });
      if (method === "Opensteer.tabs") f.looks++;
      answer();
    },
  });
  const cdp = new HostedCdp({
    standard: true,
    grant: async () => "ws://example.test",
    authorize: async () => {},
    connect: () => wire as unknown as WebSocket,
    onEvent: () => {},
    targets: async (_tabs, closed) => {
      f.closed.push(...(closed ?? []));
    },
  });
  await cdp.request({ method: "Target.getTargets" });
  return { ...f, f, cdp };
}

it.each([
  ["the word that it is gone comes alone", ["targetDestroyed"]],
  ["another word of it comes first", ["targetInfoChanged", "targetDestroyed"]],
  ["another word comes after it", ["targetDestroyed", "targetInfoChanged"]],
])("says once that a tab is closed when %s", async (_, words) => {
  const { cdp, f } = await tabs("one", "two");
  try {
    f.open = ["one"];
    for (const word of words) f.says(word, "two");
    await vi.waitFor(() => expect(f.closed).toEqual(["tab-two"]));
    f.says("targetInfoChanged", "one");
    await cdp.request({ method: "Target.getTargets" });
    expect(f.closed).toEqual(["tab-two"]);
  } finally {
    cdp.close();
  }
});

it("says that a tab is closed when the browser's own list still had it at the first look", async () => {
  const { cdp, f } = await tabs("one", "two");
  try {
    const { looks } = f;
    f.says("targetDestroyed", "two");
    await vi.waitFor(() => expect(f.looks).toBeGreaterThan(looks));
    expect(f.closed).toEqual([]);
    // Nothing more is heard of it.
    f.open = ["one"];
    await vi.waitFor(() => expect(f.closed).toEqual(["tab-two"]));
  } finally {
    cdp.close();
  }
});

it.each([
  ["Chrome says so first", ["targetDestroyed", "list"]],
  ["the list loses it first", ["list", "targetInfoChanged", "targetDestroyed"]],
])(
  "answers an agent's close once the Home has heard that the tab is gone: %s",
  async (_, words) => {
    const { cdp, f } = await tabs("one", "two");
    try {
      const answered = vi.fn();
      const close = cdp
        .request({ method: "Target.closeTarget", parameters: { targetId: "two" } })
        .then(() => {
          answered(f.closed.slice());
          // The agent's script ends here.
          cdp.close();
        });
      for (const word of words) {
        // The browser has answered the close, and a look at its list after the last word.
        const { looks } = f;
        if (word !== "targetDestroyed" || words[0] !== word)
          await cdp.request({ method: "Target.getTargets" });
        expect(answered).not.toHaveBeenCalled();
        if (word === "list") f.open = ["one"];
        else {
          f.says(word, word === "targetInfoChanged" ? "one" : "two");
          await vi.waitFor(() => expect(f.looks).toBeGreaterThan(looks));
        }
      }
      await close;
      expect(answered).toHaveBeenCalledExactlyOnceWith(["tab-two"]);
    } finally {
      cdp.close();
    }
  },
);

it("does not hold up the close of a tab that stays, as one whose page asks first", async () => {
  const { cdp, f } = await tabs("one", "two");
  try {
    const from = Date.now();
    await cdp.request({ method: "Target.closeTarget", parameters: { targetId: "two" } });
    expect(Date.now() - from).toBeLessThan(3_000);
    expect(f.closed).toEqual([]);
  } finally {
    cdp.close();
  }
});

it("never takes a tab for closed that is only missing from the list, or has a new target", async () => {
  const { cdp, f } = await tabs("one", "two");
  try {
    f.open = ["one"];
    f.says("targetInfoChanged", "one");
    await cdp.request({ method: "Target.getTargets" });
    f.open = ["one", "two"];
    f.says("targetInfoChanged", "two");
    await cdp.request({ method: "Target.getTargets" });
    expect(f.closed).toEqual([]);
  } finally {
    cdp.close();
  }
});

/** An attachment whose browser is still being opened: its address has not come yet. */
function opening() {
  const address = Promise.withResolvers<string>();
  const asked: (AbortSignal | undefined)[] = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    terminate: () => {},
    send(frame: string) {
      const { id, method } = JSON.parse(frame);
      const result = method === "Opensteer.tabs" ? { tabs: [] } : { product: "Chrome" };
      socket.emit("message", JSON.stringify({ id, result }));
    },
  });
  const cdp = new HostedCdp({
    standard: true,
    grant: (signal) => {
      asked.push(signal);
      signal?.addEventListener("abort", () => address.reject(signal.reason), { once: true });
      return address.promise;
    },
    authorize: async () => {},
    connect: () => socket as unknown as WebSocket,
    onEvent: () => {},
    targets: async () => {},
  });
  return { cdp, asked, open: () => address.resolve("ws://example.test") };
}

it("ends a stopped command's wait for the browser, and opens it for the next command", async () => {
  const { cdp, asked, open } = opening();
  try {
    const stop = new AbortController();
    const stopped = cdp.request({ method: "Browser.getVersion" }, stop.signal);
    const next = cdp.request({ method: "Browser.getVersion" });
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    stop.abort(new Error("stopped by the person"));
    await expect(stopped).rejects.toThrow("stopped by the person");
    expect(asked[0]?.aborted).toBe(false);
    open();
    await expect(next).resolves.toBeDefined();
    expect(asked).toHaveLength(1);
  } finally {
    cdp.close();
  }
});

it("asks no longer for a browser's address once its attachment is closed", async () => {
  const { cdp, asked } = opening();
  const waiting = cdp.request({ method: "Browser.getVersion" });
  const refused = expect(waiting).rejects.toThrow();
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  cdp.close();
  expect(asked[0]?.aborted).toBe(true);
  await refused;
});
