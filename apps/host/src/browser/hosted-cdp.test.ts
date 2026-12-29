import { type CdpEvent, standardCdpMaxPending } from "@opensteer/browser-core/session-cdp-router";
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { TabIdSchema, isRaisedBeforeEffect } from "@opensteer/core";
import { isBrowserNotOpened } from "./browser-not-opened.js";
import type { HostedCatalog } from "./hosted-catalog.js";
import { BrowserConnectionLost, HostedCdp, hostedStandard } from "./hosted-cdp.js";

afterEach(() => {
  vi.useRealTimers();
});
async function fixture(standard: boolean | "script" = true, lost = vi.fn()) {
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
  let tabs = [page];
  const retire = (replacement?: string) => {
    tabs = replacement ? [{ ...page, targetId: replacement }] : [];
    receive({ method: "Target.targetDestroyed", params: { targetId: "page" } });
  };
  const held: number[] = [];
  const sent: { method: string; params?: Record<string, unknown>; sessionId?: string }[] = [];
  let attached = 0;
  const wire = Object.assign(socket, {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    terminate: () => {},
    send(frame: string) {
      const { id, method, params, sessionId } = JSON.parse(frame);
      sent.push({ method, params, sessionId });
      if (method === "Target.attachToTarget") {
        // The agent's, and then the Home's own on the same page.
        const next = attached++ === 0 ? "wire" : "own";
        receive({ id, result: { sessionId: next } });
        return;
      }
      if (sessionId === "own" && method === "Page.getFrameTree") {
        receive({ id, result: { frameTree: { frame: { id: "page", url: page.url } } } });
        return;
      }
      if (method === "Target.getTargetInfo") {
        receive({ id, result: { targetInfo: { ...page, type: "page", attached: false } } });
        return;
      }
      if (
        method.startsWith("Input.") ||
        method === "Runtime.evaluate" ||
        method === "Target.closeTarget"
      ) {
        held.push(id);
        return;
      }
      const result = method === "Opensteer.tabs" ? { tabs } : {};
      receive({ id, result });
    },
  });
  const tab = TabIdSchema.parse("hbt:fixture:desk");
  const events: CdpEvent[] = [];
  const cdp = new HostedCdp({
    standard: standard === true,
    ...(standard === "script"
      ? {
          script: tab,
          catalog: {
            id: () => tab,
            target: async () => page.targetId,
            observeTargets: () => () => {},
          } as unknown as HostedCatalog,
        }
      : {}),
    lost,
    grant: async () => "ws://example.test",
    authorize: async () => {},
    homeAddresses: () => ({
      origins: ["https://home.example"],
      loopbackPorts: [4310],
      accountOrigins: ["https://accounts.example"],
    }),
    connect: () => wire as unknown as WebSocket,
    onEvent: (event) => {
      events.push(event);
      // browser_use closes its relay as soon as the script's root ends.
      if (standard === "script" && event.method === "Target.targetDestroyed") cdp.close();
    },
    targets: async () => {},
  });
  const { sessionId } = (await cdp.request({
    method: "Target.attachToTarget",
    parameters: { targetId: "page", flatten: true },
  })) as { sessionId: string };
  // The first command that works in a tab is what the Home's own session there comes with.
  await cdp.request({ method: "DOM.getDocument", sessionId });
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
  return { cdp, send, frame, receive, held, sent, sessionId, socket, retire, events };
}

it.each([true, "script"] as const)(
  "keeps a lost child write uncertain and settles reads (%s)",
  async (standard) => {
    const lost = vi.fn();
    const f = await fixture(standard, lost);
    try {
      f.receive({
        sessionId: "wire",
        method: "Target.attachedToTarget",
        params: {
          sessionId: "frame",
          targetInfo: { type: "iframe", targetId: "frame", url: "https://frame.example/" },
        },
      });
      const sessionId = String(
        f.events.findLast((e) => e.method === "Target.attachedToTarget")!.parameters.sessionId,
      );
      const write = await f.cdp.dispatch({
        method: "Runtime.evaluate",
        sessionId,
        parameters: { expression: "window.name='set'" },
      });
      const read = await f.cdp.dispatch({ method: "Page.enable", sessionId });
      const answers = Promise.allSettled([write.result, read.result]);
      if (standard === true)
        f.receive({
          sessionId: "wire",
          method: "Target.detachedFromTarget",
          params: { sessionId: "frame" },
        });
      else {
        f.socket.emit("close");
        expect(lost).toHaveBeenCalledWith(expect.any(OperationOutcomeUnknown), "browser");
      }
      const result = await Promise.race([answers, new Promise((resolve) => setImmediate(resolve))]);
      expect(result).toMatchObject([
        { status: "rejected", reason: expect.any(OperationOutcomeUnknown) },
        { status: "rejected", reason: expect.any(Error) },
      ]);
      expect((await answers)[1]).not.toMatchObject({ reason: expect.any(OperationOutcomeUnknown) });
    } finally {
      f.cdp.close();
    }
  },
);

it("keeps listening to the hosted page and its sibling frames after one detaches", async () => {
  const f = await fixture();
  try {
    const emit = (method: string, params: object) =>
      f.receive({ sessionId: "wire", method, params });
    const ended = () => f.events.filter((e) => e.method === "Target.detachedFromTarget");
    for (const id of ["first", "second"])
      emit("Target.attachedToTarget", {
        sessionId: id,
        targetInfo: { type: "iframe", targetId: id, url: "https://frame.example/" },
      });
    emit("Target.detachedFromTarget", { sessionId: "first" });
    await vi.waitFor(() => expect(ended()).toHaveLength(1));
    await expect(f.cdp.request({ method: "Page.enable", sessionId: f.sessionId })).resolves.toEqual(
      {},
    );
    emit("Target.detachedFromTarget", { sessionId: "second" });
    await vi.waitFor(() => expect(ended()).toHaveLength(2));
    expect(f.sent).not.toContainEqual(
      expect.objectContaining({ method: "Target.detachFromTarget" }),
    );
  } finally {
    f.cdp.close();
  }
});

it("keeps Opensteer's own pages with the person in a cloud browser as well", async () => {
  const f = await fixture();
  try {
    const go = (url: string) =>
      f.cdp.request({ method: "Page.navigate", sessionId: f.sessionId, parameters: { url } });
    for (const url of ["https://accounts.example/consent", "https://home.example/settings"])
      await expect(go(url)).rejects.toMatchObject({ code: "not_found" });
    // What answers on the cloud browser's own loopback is somebody's work, not the Home.
    await expect(go("http://localhost:4310/")).resolves.toBeDefined();
    f.sent.length = 0;
    f.receive({
      method: "Target.targetInfoChanged",
      params: {
        targetInfo: { type: "page", targetId: "page", url: "https://accounts.example/sign-in" },
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.sent.some((call) => call.method === "Opensteer.tabs")).toBe(false);
    await expect(go("https://example.test/")).rejects.toMatchObject({ code: "not_found" });
  } finally {
    f.cdp.close();
  }
});

it("leaves a cloud browser's page before it loads one of the person's own", async () => {
  const f = await fixture();
  try {
    // On a session of the Home's own, beside the agent's: the browser's root takes no Fetch.
    const enabled = f.sent.filter(({ method }) => method.startsWith("Fetch."));
    expect(enabled).toMatchObject([{ method: "Fetch.enable", sessionId: "own" }]);
    f.receive({
      method: "Fetch.requestPaused",
      sessionId: "own",
      params: { requestId: "one", request: { url: "https://accounts.example/consent" } },
    });
    await vi.waitFor(() =>
      expect(f.sent.slice(-2)).toMatchObject([
        { method: "Target.detachFromTarget", params: { sessionId: "wire" } },
        // With its own session the Home lets go of the page.
        { method: "Target.detachFromTarget", params: { sessionId: "own" } },
      ]),
    );
  } finally {
    f.cdp.close();
  }
});

it.each([false, true])(
  "answers a pending tab call when its target and stable tab are both gone (confirmed %s)",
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
      f.retire();
      // No advance of the clock and no answer from the destroyed page.
      const error = await Promise.race([answer, new Promise((resolve) => setImmediate(resolve))]);
      expect(error).toBeInstanceOf(OperationOutcomeUnknown);
      expect(error).toMatchObject({
        message: "The tab was closed while this ran. The action may have happened.",
      });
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
    f.retire();
    await expect(result).rejects.toMatchObject({
      code: "conflict",
      message: "The tab was closed while this ran.",
    });
  } finally {
    f.cdp.close();
  }
});

it("confirms the tab's status before the script ends its relay on target destruction", async () => {
  const f = await fixture("script");
  try {
    const { result } = await f.send();
    f.retire();
    await expect(result).rejects.toBeInstanceOf(OperationOutcomeUnknown);
    await expect(result).rejects.toThrow(/tab was closed.*may have happened/i);
    expect(f.held).toHaveLength(1);
  } finally {
    f.cdp.close();
  }
});

it("does not call a new target for the same tab a close", async () => {
  const f = await fixture(false);
  try {
    const { result } = await f.send();
    f.retire("replacement");
    await expect(result).rejects.toBeInstanceOf(OperationOutcomeUnknown);
    await expect(result).rejects.toThrow(/did not confirm/i);
    expect(f.held).toHaveLength(1);
  } finally {
    f.cdp.close();
  }
});

it("preserves a submitted browser-root write when the standard connection breaks", async () => {
  const f = await fixture();
  try {
    const { result } = await f.cdp.dispatch({
      method: "Target.closeTarget",
      parameters: { targetId: "page" },
    });
    expect(f.held).toHaveLength(1);
    f.socket.emit("close");
    await expect(result).rejects.toBeInstanceOf(OperationOutcomeUnknown);
    expect(f.held).toHaveLength(1);
  } finally {
    f.cdp.close();
  }
});

it("does not treat an error from a disappearing target as proof that a write failed", async () => {
  const f = await fixture(false);
  try {
    const { result } = await f.send();
    f.retire();
    f.receive({ id: f.held[0], error: { code: -32000, message: "Session ended." } });
    await expect(result).rejects.toBeInstanceOf(OperationOutcomeUnknown);
    await expect(result).rejects.toThrow(/tab was closed.*may have happened/i);
    expect(f.held).toHaveLength(1);
  } finally {
    f.cdp.close();
  }
});

it("keeps an unconfirmed target end uncertain even if the tab list still shows it", async () => {
  const f = await fixture();
  try {
    const { result } = await f.send("Runtime.evaluate");
    const check = expect(result).rejects.toThrow(/did not confirm/i);
    f.receive({ method: "Target.targetDestroyed", params: { targetId: "page" } });
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    await expect(result).rejects.toBeInstanceOf(OperationOutcomeUnknown);
    expect(f.held).toHaveLength(1);
  } finally {
    f.cdp.close();
  }
});

it("preserves the unknown outcome through the standard client and its disconnect hook", async () => {
  const lost = vi.fn();
  const f = await fixture(true, lost);
  try {
    const { result } = await f.send();
    f.socket.emit("close");
    await expect(result).rejects.toBeInstanceOf(OperationOutcomeUnknown);
    expect(lost).toHaveBeenCalledWith(expect.any(OperationOutcomeUnknown), "browser");
    expect(f.held).toHaveLength(1);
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
    expect(error).toMatchObject({ message: expect.stringMatching(/did not confirm/i) });
  } finally {
    f.cdp.close();
  }
});

it.each([1006, 1013])(
  "keeps an interrupted write unknown when the connection breaks, unlike a read (code %i)",
  async (code) => {
    const f = await fixture(false);
    try {
      const write = await f.send();
      const read = await f.cdp.dispatch({
        method: "Runtime.evaluate",
        parameters: { expression: "document" },
        sessionId: f.sessionId,
      });
      const answers = Promise.allSettled([write.result, read.result]);
      f.socket.emit("close", code);
      const [sent, observed] = await answers;
      expect(sent).toMatchObject({
        status: "rejected",
        reason: expect.any(OperationOutcomeUnknown),
      });
      expect(sent).toMatchObject({
        reason: {
          message:
            "The connection broke while this ran. The action may have happened. Check the page before trying again.",
        },
      });
      expect(observed.status).toBe("rejected");
      if (observed.status === "rejected")
        expect(observed.reason).not.toBeInstanceOf(OperationOutcomeUnknown);
      expect(f.held).toHaveLength(2);
    } finally {
      f.cdp.close();
    }
  },
);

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

it("reports a hosted write interrupted on the upstream socket through the transport", async () => {
  const socket = new EventEmitter();
  const lost = vi.fn();
  const wire = Object.assign(socket, {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    terminate: () => {},
    send: (raw: string) => {
      const { id, method } = JSON.parse(raw);
      if (method === "Target.createTarget") return;
      socket.emit(
        "message",
        JSON.stringify({ id, result: method === "Opensteer.tabs" ? { tabs: [] } : {} }),
      );
    },
  });
  const transport = hostedStandard(
    {
      lost,
      grant: async () => "ws://example.test",
      authorize: async () => {},
      connect: () => wire as unknown as WebSocket,
      targets: async () => {},
    },
    new AbortController().signal,
  );
  await transport.send(
    Buffer.from(
      JSON.stringify({ id: 1, method: "Target.createTarget", params: { url: "about:blank" } }),
    ),
  );
  socket.emit("close");
  await transport.settled;
  expect(lost).toHaveBeenCalledWith(expect.any(OperationOutcomeUnknown), "browser");
});

it("reports router refusals but keeps browser errors private on a hosted connection", async () => {
  const socket = new EventEmitter();
  const reply = (value: unknown) => socket.emit("message", JSON.stringify(value));
  const isPinned = vi.fn(async () => true);
  const wire = Object.assign(socket, {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    terminate: () => {},
    send(frame: string) {
      const { id, method } = JSON.parse(frame);
      if (method === "Target.setDiscoverTargets")
        reply({
          method: "Target.targetCreated",
          params: {
            targetInfo: { type: "page", targetId: "page", url: "https://home.example/settings" },
          },
        });
      if (method === "Browser.getVersion")
        return void reply({ id, error: { code: -32000, message: "another tab" } });
      reply({
        id,
        result:
          method === "Opensteer.tabs"
            ? {
                tabs: [
                  {
                    id: "tab",
                    targetId: "page",
                    title: "Desk",
                    url: "https://example.test",
                    openerId: null,
                    documentId: "doc",
                  },
                ],
              }
            : {},
      });
    },
  });
  const transport = hostedStandard(
    {
      catalog: {
        id: (id: string) => id,
        observeTargets: () => () => {},
        tabs: { isPinned },
      } as unknown as HostedCatalog,
      connection: true,
      grant: async () => "ws://example.test",
      connect: () => wire as unknown as WebSocket,
      authorize: async () => {},
      targets: async () => {},
      homeAddresses: () => ({
        origins: ["https://home.example"],
        loopbackPorts: [],
        accountOrigins: [],
      }),
    },
    new AbortController().signal,
  );
  const ask = async (method: string, params = {}) => {
    const answer = Promise.withResolvers<string>();
    transport.onFrame((frame) => {
      const msg = JSON.parse(frame.toString());
      if (msg.id === 1) answer.resolve(msg.error?.message);
    });
    await transport.send(Buffer.from(JSON.stringify({ id: 1, method, params })));
    return answer.promise;
  };
  try {
    expect(await ask("Target.createBrowserContext")).toBe(
      "This browser already has its context. Open a page in it: browser.contexts()[0].newPage() in Playwright, browser.newPage() in Puppeteer.",
    );
    expect(await ask("Browser.getVersion")).toBe("Browser command refused or interrupted.");
    expect(await ask("Target.createTarget", { url: "https://home.example/" })).toBe(
      "That page is not available here.",
    );
    for (const method of ["Target.activateTarget", "Target.closeTarget", "Target.attachToTarget"])
      for (const targetId of ["page", "absent"])
        expect(await ask(method, { targetId, flatten: true })).toBe(
          "That page is not available here.",
        );
    expect(isPinned).not.toHaveBeenCalled();
  } finally {
    transport.close();
  }
});

/** A cloud browser whose tabs the test sets, and what the Home hears of them. */
async function tabs(...ids: string[]) {
  const socket = new EventEmitter();
  const receive = (frame: unknown) => socket.emit("message", JSON.stringify(frame));
  const guestIds = new Map<string, string>();
  const row = (id: string) => ({
    id: guestIds.get(id) ?? "tab-" + id,
    targetId: id,
    title: id,
    url: "https://example.test/" + id,
    openerId: null,
    documentId: id,
  });
  const events: CdpEvent[] = [];
  const sent: string[] = [];
  const f = {
    receive,
    socket,
    guestIds,
    hold: false,
    held: [] as (() => void)[],
    fail: false,
    lost: vi.fn(),
    observed: vi.fn(),
    snapshots: [] as string[][],
    events,
    sent,
    open: ids,
    closed: [] as string[],
    /** How often the browser was asked for its list. */
    looks: 0,
    says: (method: string, targetId: string, openerId?: string) =>
      receive({
        method: "Target." + method,
        params:
          method === "targetDestroyed"
            ? { targetId }
            : { targetInfo: { type: "page", targetId, openerId } },
      }),
  };
  const wire = Object.assign(socket, {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    terminate: () => {},
    send(frame: string) {
      const { id, method } = JSON.parse(frame);
      sent.push(method);
      if (method === "Opensteer.tabs") f.looks++;
      if (f.hold) {
        const tabs = f.open.map(row);
        f.held.push(() => {
          receive({ id, result: { tabs } });
        });
        return;
      }
      if (method === "Target.getTargetInfo")
        return void receive({
          id,
          result: {
            targetInfo: {
              ...row(JSON.parse(frame).params.targetId),
              type: "page",
              attached: false,
            },
          },
        });
      if (method === "Target.attachToTarget")
        return void receive({ id, result: { sessionId: "session-" + id } });
      const answer = () =>
        receive({
          id,
          result:
            method === "Opensteer.tabs"
              ? { tabs: f.open.map(row) }
              : method === "Target.getTargets"
                ? {
                    targetInfos: f.open.map((id) => ({
                      ...row(id),
                      type: "page",
                      attached: false,
                    })),
                  }
                : {},
        });
      answer();
    },
  });
  const cdp = new HostedCdp({
    standard: true,
    lost: f.lost,
    catalog: {
      observeTargets: f.observed,
      id: (id: string) => id,
      tabs: { isPinned: async () => false },
    } as unknown as HostedCatalog,
    grant: async () => "ws://example.test",
    authorize: async () => {},
    connect: () => wire as unknown as WebSocket,
    onEvent: (event) => events.push(event),
    targets: async (_tabs, closed) => {
      if (f.fail) throw new Error("database unavailable");
      f.snapshots.push(_tabs.map((t) => t.targetId));
      f.closed.push(...(closed ?? []));
    },
  });
  await cdp.request({ method: "Target.getTargets" });
  return { ...f, f, cdp };
}

it("rejects a pending write at stop without asking for a final snapshot", async () => {
  const f = await fixture();
  const { result } = await f.send();
  f.receive({
    method: "Target.targetInfoChanged",
    params: { targetInfo: { type: "page", targetId: "page" } },
  });
  f.sent.length = 0;
  f.cdp.close(false);
  f.receive({ id: f.held[0], result: {} });
  await expect(result).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  await f.cdp.settled;
  expect(f.sent).toEqual([]);
});

it("checks each owned popup up to eight times between commands, including overlapping notices", async () => {
  const { cdp, f } = await tabs("one");
  try {
    await cdp.request({ method: "Target.setDiscoverTargets", parameters: { discover: true } });
    f.sent.length = 0;
    f.hold = true;
    const popup = (id: string) => {
      f.open.push(id);
      f.says("targetCreated", id, "one");
    };
    popup("first");
    await vi.waitFor(() => expect(f.held).toHaveLength(1));
    popup("second");
    f.hold = false;
    f.held[0]!();
    await vi.waitFor(() =>
      expect(f.events.at(-1)).toMatchObject({ parameters: { targetInfo: { targetId: "second" } } }),
    );
    for (let n = 3; n <= 9; n++) {
      popup("child-" + n);
      await new Promise((resolve) => setImmediate(resolve));
      expect(f.sent).toHaveLength(Math.min(n, 8));
    }
    await cdp.request({ method: "Target.getTargets" });
    f.sent.length = 0;
    popup("next");
    await vi.waitFor(() => expect(f.sent).toEqual(["Opensteer.tabs"]));
  } finally {
    cdp.close();
  }
});

it("looks once on orderly close without leaving an agent reader on the catalog", async () => {
  const { cdp, f } = await tabs("one", "two");
  expect(f.observed).not.toHaveBeenCalled();
  f.open = ["one"];
  f.says("targetInfoChanged", "one");
  f.says("targetDestroyed", "two");
  f.sent.length = 0;
  cdp.close();
  await cdp.settled;
  expect(f.sent).toEqual(["Opensteer.tabs"]);
  expect(f.snapshots.at(-1)).toEqual(["one"]);
  expect(f.closed).toEqual(["tab-two"]);
});

it("bounds the last look even when the browser stops answering", async () => {
  const { cdp, f } = await tabs("one");
  vi.useFakeTimers();
  f.hold = true;
  f.says("targetInfoChanged", "one");
  cdp.close();
  await vi.advanceTimersByTimeAsync(1001);
  await cdp.settled;
  expect(f.looks).toBe(2);
});

it("does not take a last look on upstream loss", async () => {
  const { cdp, f } = await tabs("one");
  f.says("targetInfoChanged", "one");
  f.socket.emit("close");
  cdp.close();
  await cdp.settled;
  expect(f.looks).toBe(1);
  expect(f.lost).toHaveBeenCalledWith(undefined, "browser");
});

it("does not report a catalog failure as a browser restart", async () => {
  const { cdp, f } = await tabs("one");
  await cdp.request({ method: "Target.setDiscoverTargets", parameters: { discover: true } });
  f.fail = true;
  f.says("targetCreated", "two");
  await vi.waitFor(() => expect(f.lost).toHaveBeenCalledWith(undefined, "home"));
  cdp.close();
});

it("auto-attaches a new target on a browser alias and accepts a reused target id", async () => {
  const { cdp, f } = await tabs("one");
  try {
    const { sessionId } = (await cdp.request({ method: "Target.attachToBrowserTarget" })) as {
      sessionId: string;
    };
    await cdp.request({
      method: "Target.setAutoAttach",
      sessionId,
      parameters: { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
    });
    f.events.length = 0;
    f.says("targetDestroyed", "one");
    f.guestIds.set("one", "replacement");
    f.says("targetCreated", "one");
    await vi.waitFor(() =>
      expect(f.events).toContainEqual(
        expect.objectContaining({
          method: "Target.attachedToTarget",
          sessionId,
          parameters: expect.objectContaining({
            targetInfo: expect.objectContaining({ targetId: "one" }),
          }),
        }),
      ),
    );
    expect(f.closed).toEqual(["tab-one"]);
  } finally {
    cdp.close();
  }
});

it("leaves more than five quiet minutes between unsolicited popup checks", async () => {
  const { cdp, f } = await tabs("one");
  try {
    await cdp.request({ method: "Target.setDiscoverTargets", parameters: { discover: true } });
    vi.useFakeTimers({ toFake: ["performance"] });
    f.sent.length = 0;
    for (let n = 0; n <= 6; n++) {
      f.says("targetCreated", "child-" + n);
      await new Promise((resolve) => setImmediate(resolve));
      expect(f.sent).toHaveLength(n === 6 ? 2 : 1);
      vi.advanceTimersByTime(60000);
    }
  } finally {
    cdp.close();
  }
});

it("keeps a minute of tab and icon changes off the wire and looks once before the next command", async () => {
  const { cdp, f } = await tabs("one", "two");
  try {
    await cdp.request({ method: "Target.setDiscoverTargets", parameters: { discover: true } });
    vi.useFakeTimers();
    f.sent.length = 0;
    for (let n = 0; n < 120; n++) {
      f.receive({
        method: "Target.targetInfoChanged",
        params: {
          targetInfo: {
            type: "page",
            targetId: "two",
            url: "https://example.test/" + n,
            title: String(n),
          },
        },
      });
      f.receive({ method: "Opensteer.tabIconsChanged" });
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(f.events.at(-1)).toMatchObject({
      method: "Target.targetInfoChanged",
      parameters: { targetInfo: { title: "119" } },
    });
    f.open = ["one"];
    f.says("targetDestroyed", "two");
    await vi.advanceTimersByTimeAsync(100);
    expect(f.events.at(-1)).toMatchObject({
      method: "Target.targetDestroyed",
      parameters: { targetId: "two" },
    });
    expect(f.sent).toEqual([]);
    await cdp.request({ method: "Target.getTargets" });
    expect(f.sent).toEqual(["Opensteer.tabs", "Target.getTargets"]);
    expect(f.closed).toEqual(["tab-two"]);
  } finally {
    cdp.close();
  }
});

it("confirms a discovered popup once while the agent waits", async () => {
  const { cdp, f } = await tabs("one");
  try {
    await cdp.request({ method: "Target.setDiscoverTargets", parameters: { discover: true } });
    f.sent.length = 0;
    f.open.push("child");
    f.says("targetCreated", "child");
    await vi.waitFor(() =>
      expect(f.events.at(-1)).toMatchObject({
        method: "Target.targetCreated",
        parameters: { targetInfo: { targetId: "child" } },
      }),
    );
    f.open.push("other");
    f.says("targetCreated", "other");
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.sent).toEqual(["Opensteer.tabs"]);
    await cdp.request({ method: "Target.getTargets" });
    expect(f.sent).toEqual(["Opensteer.tabs", "Opensteer.tabs", "Target.getTargets"]);
  } finally {
    cdp.close();
  }
});

it.each([
  ["the word that it is gone comes alone", ["targetDestroyed"]],
  ["another word of it comes first", ["targetInfoChanged", "targetDestroyed"]],
  ["another word comes after it", ["targetDestroyed", "targetInfoChanged"]],
])("says once that a tab is closed when %s", async (_, words) => {
  const { cdp, f } = await tabs("one", "two");
  try {
    f.open = ["one"];
    for (const word of words) f.says(word, "two");
    await cdp.request({ method: "Target.getTargets" });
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
    expect(f.looks).toBe(looks);
    expect(f.closed).toEqual([]);
    // A stale inventory must not give the agent the destroyed target back.
    await expect(
      cdp.request({ method: "Target.closeTarget", parameters: { targetId: "two" } }),
    ).rejects.toThrow("That page is not available here.");
    // Nothing more is heard of it. The next request confirms the stable tab is gone.
    f.open = ["one"];
    await cdp.request({ method: "Target.getTargets" });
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
      // Start both event orders at the physical close. Before dispatch the
      // target could already be gone, and a stale list cannot bring it back.
      const { result } = await cdp.dispatch({
        method: "Target.closeTarget",
        parameters: { targetId: "two" },
      });
      const close = result.then(() => {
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
          if (word === "targetDestroyed")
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

/** A browser that lets the Home in at once and may still be asleep: nothing is answered by itself. */
function letIn(options: { isolated?: boolean; authorize?: () => Promise<void> } = {}) {
  const asked: { id: number; method: string }[] = [];
  let socket = new EventEmitter();
  const cdp = new HostedCdp({
    standard: true,
    grant: async () => "ws://example.test",
    authorize: async () => {},
    connect: () => {
      socket = Object.assign(new EventEmitter(), {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        terminate: () => {},
        send: (frame: string) => void asked.push(JSON.parse(frame)),
      });
      return socket as unknown as WebSocket;
    },
    onEvent: () => {},
    targets: async () => {},
    ...options,
  });
  return {
    cdp,
    asked,
    /** Waits for the Home's next question, and answers it. */
    answer: async (nth: number, result: unknown) => {
      await vi.waitFor(() => expect(asked).toHaveLength(nth));
      socket.emit("message", JSON.stringify({ id: asked[nth - 1]!.id, result }));
    },
    end: async (nth: number, code: number) => {
      await vi.waitFor(() => expect(asked).toHaveLength(nth));
      socket.emit("close", code);
    },
  };
}
const failure = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

it.each([false, true])(
  "says that nothing was done when a browser let the Home in and did not wake (isolated %s)",
  async (isolated) => {
    const f = letIn({ isolated });
    const opening = failure(f.cdp.open());
    await f.end(1, 1013);
    const error = await opening;
    expect(isBrowserNotOpened(error)).toBe(true);
    expect(isRaisedBeforeEffect(error)).toBe(true);

    // A command that waited for the browser hears the same, and was never sent.
    const waiting = failure(f.cdp.request({ method: "Browser.getVersion" }));
    await f.end(2, 1013);
    expect(isBrowserNotOpened(await waiting)).toBe(true);
    expect(f.asked.map(({ method }) => method)).not.toContain("Browser.getVersion");
    f.cdp.close();
  },
);

it("calls a connection lost that ended otherwise, or after the browser's first answer", async () => {
  const otherwise = letIn();
  const first = failure(otherwise.cdp.open());
  await otherwise.end(1, 1006);
  expect(await first).toBeInstanceOf(BrowserConnectionLost);

  const answered = letIn();
  const second = failure(answered.cdp.open());
  await answered.answer(1, {});
  await answered.end(2, 1013);
  expect(await second).toBeInstanceOf(BrowserConnectionLost);
});

it("does not say that nothing was done once a browser has answered before", async () => {
  const f = letIn();
  const opened = f.cdp.open();
  await f.answer(1, {});
  await f.answer(2, { tabs: [] });
  await opened;
  await f.end(2, 1006);
  const again = failure(f.cdp.open());
  await f.end(3, 1013);
  const error = await again;
  expect(isBrowserNotOpened(error)).toBe(true);
  expect(isRaisedBeforeEffect(error)).toBe(false);
});

it("tells whoever lost access while the browser did not wake of that only", async () => {
  let allowed = true;
  const f = letIn({
    authorize: async () => {
      if (!allowed) throw new Error("No access");
    },
  });
  const opening = failure(f.cdp.open());
  await vi.waitFor(() => expect(f.asked).toHaveLength(1));
  allowed = false;
  await f.end(1, 1013);
  expect(await opening).toMatchObject({ message: "No access" });
});
