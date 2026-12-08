import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createId } from "@opensteer/core";
import { BrowserTabRecordSchema } from "@opensteer/protocol/browser";
import { KeyedStreamPublisher } from "@opensteer/protocol/keyed-stream";
import { BrowserSurfaceIdSchema, createBrowserSessionId } from "@opensteer/protocol";
import {
  HostedBrowserBroker,
  type BrowserConsumerAttachment,
  type BrowserConsumerPeer,
} from "./browser-service.js";

/**
 * A viewer's input at the Host (`browser-service.ts`): never a database read per
 * message, never closed for a refusal, never behind another viewer's write, and every held key
 * released when its socket ends.
 */

class Peer implements BrowserConsumerPeer {
  readonly id = `viewer-${randomUUID()}`;
  readonly frames: Record<string, unknown>[] = [];
  closed: { code: number; reason: string } | null = null;
  close(code: number, reason: string): void {
    this.closed = { code, reason };
  }
  isOpen(): boolean {
    return this.closed === null;
  }
  async send(data: Buffer | string): Promise<void> {
    this.frames.push(JSON.parse(String(data)) as Record<string, unknown>);
  }
  errors(): Record<string, unknown>[] {
    return this.frames.filter((frame) => frame.type === "browser.error");
  }
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** One broker on a runtime socket whose writes the test sees and can hold. */
async function harness(
  options: {
    readonly generation?: () => Promise<number | null>;
    readonly admitViewerSend?: () => (() => void) | undefined;
    /** The engine's editing and clipboard, negotiated by the runtime and the viewer. */
    readonly editing?: 1;
    /** Websites' passkey prompts, answered in the viewer. */
    readonly passkeys?: true;
  } = {},
) {
  const socket = new EventEmitter();
  const written: Record<string, unknown>[] = [];
  let hold: ((message: Record<string, unknown>) => boolean) | null = null;
  const held: (() => void)[] = [];
  Object.assign(socket, {
    readyState: WebSocket.OPEN,
    send: (data: string, _options: unknown, callback: (error?: Error) => void) => {
      const message = JSON.parse(data) as Record<string, unknown>;
      written.push(message);
      if (hold?.(message)) held.push(() => callback());
      else callback();
    },
    close: () => socket.emit("close", 1000, Buffer.from("closed")),
  });
  const sessionId = createBrowserSessionId();
  const personTabGeneration = vi.fn(options.generation ?? (async () => 1));
  const broker = new HostedBrowserBroker({
    socket,
    sessionId,
    groupId: sessionId,
    readSessionState: async () => ({ runs: 0, pinned: [] }),
    profileId: null,
    sharedControl: true,
    connectTimeoutMs: 1000,
    passkeys: options.passkeys === true,
    passkeyOwnOrigins: () => ["https://deployment.test"],
    personTabGeneration,
    onState: async (state: string) => ({ state }),
    onTerminal: () => undefined,
    onTabsChanged: () => undefined,
    onRecordsChanged: () => undefined,
    onPageChanged: () => undefined,
    ...(options.admitViewerSend ? { admitViewerSend: options.admitViewerSend } : {}),
    ...(options.editing ? { editing: options.editing, clipboard: true } : {}),
  } as unknown as ConstructorParameters<typeof HostedBrowserBroker>[0]);
  const emit = (message: unknown) =>
    socket.emit("message", Buffer.from(JSON.stringify(message)), false);
  emit({
    type: "browser.snapshot",
    sessionId,
    access: "read-write",
    state: "ready",
    dialog: null,
    targetedStreamingVersion: 1,
    ...(options.editing ? { editingVersion: options.editing } : {}),
  });
  const surfaceId = BrowserSurfaceIdSchema.parse("page-1");
  const rows = new Map([
    [
      surfaceId,
      BrowserTabRecordSchema.parse({
        id: surfaceId,
        order: 0,
        title: "Tab",
        url: "https://example.com/",
        state: "live",
        icon: null,
        openerId: null,
        documentId: "doc",
        geometryRevision: 1,
        loading: false,
        navigationFailed: false,
        canGoBack: false,
        canGoForward: false,
        sizedByAgent: false,
      }),
    ],
  ]);
  const publisher = new KeyedStreamPublisher({
    ids: () => rows.keys(),
    read: (id) => rows.get(BrowserSurfaceIdSchema.parse(id)),
    meta: () => ({ activeId: surfaceId, inventoryRevision: 1 }),
    targetBytes: 64 * 1024,
    envelopeBytes: 256,
  });
  for (let stream = publisher.next(); stream; stream = publisher.next()) {
    emit({ type: "browser.tabs", stream });
    publisher.settled(stream, true);
  }
  await broker.ready();
  cleanups.push(() => socket.emit("close", 1000, Buffer.from("closed")));
  const userId = createId("user");
  const attach = async (retarget = true) => {
    const peer = new Peer();
    const attachment: BrowserConsumerAttachment = await broker.attach(
      peer,
      "control",
      async () => true,
      () => undefined,
      options.editing,
      options.passkeys ? "native" : undefined,
      false,
      userId,
      async () => true,
    );
    const handle = (message: object) =>
      attachment.handle(Buffer.from(JSON.stringify(message)), false);
    await handle({
      type: "stream.subscribe",
      surfaceId,
      ...(retarget ? { subscriptionRevision: 1 } : {}),
    });
    return { peer, attachment, handle };
  };
  return {
    broker,
    surfaceId,
    emit,
    written,
    personTabGeneration,
    attach,
    holdWrites: (match: (message: Record<string, unknown>) => boolean) => {
      hold = match;
    },
    releaseWrites: () => {
      hold = null;
      for (const release of held.splice(0)) release();
    },
  };
}

const key = (surfaceId: string, action: "down" | "up", code = "KeyA") => ({
  type: "input.key",
  surfaceId,
  action,
  code,
  key: code.slice(-1).toLowerCase(),
  modifiers: [],
});
const move = (surfaceId: string, x: number) => ({
  type: "input.pointer",
  surfaceId,
  action: "move",
  button: "none",
  buttons: 0,
  x,
  y: 0.5,
  viewportWidth: 800,
  viewportHeight: 600,
  geometryRevision: 1,
  modifiers: [],
});

describe("a viewer's input at the Host", () => {
  it("sends nothing the person does while this Home is sealed for a move, and counts what went before", async () => {
    let sealed = false;
    let running = 0;
    let peak = 0;
    const browser = await harness({
      admitViewerSend: () => {
        if (sealed) return undefined;
        running += 1;
        peak = Math.max(peak, running);
        return () => {
          running -= 1;
        };
      },
    });
    const viewer = await browser.attach();
    // Admitted before the seal: counted until it is handed to the browser's socket.
    await viewer.handle(key(browser.surfaceId, "down"));
    expect(peak).toBe(1);
    expect(running).toBe(0);
    sealed = true;
    await viewer.handle(key(browser.surfaceId, "up"));
    await viewer.handle(move(browser.surfaceId, 0.5));
    expect(browser.written.filter((message) => message.type === "input.key")).toHaveLength(1);
    expect(browser.written.some((message) => message.type === "input.pointer")).toBe(false);
    expect(viewer.peer.errors()).toContainEqual(
      expect.objectContaining({
        error: expect.objectContaining({ reason: "home-waiting", retryable: true }),
      }),
    );
    expect(viewer.peer.closed).toBeNull();
    expect(peak).toBe(1);
  });

  it("releases a send it refuses for too many pending clipboard operations", async () => {
    let running = 0;
    const browser = await harness({
      editing: 1,
      admitViewerSend: () => {
        running += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          running -= 1;
        };
      },
    });
    const viewer = await browser.attach();
    const paste = (operationId: string) =>
      viewer.handle({
        type: "clipboard.paste-data",
        surfaceId: browser.surfaceId,
        operationId,
        items: [{ type: "text/plain", size: 1 }],
        contextId: randomUUID(),
      });
    // 32 written and waiting for the browser's answer, then one more than the viewer may have.
    for (let index = 0; index < 32; index++) await paste(randomUUID());
    expect(
      browser.written.filter((message) => message.type === "clipboard.paste-data"),
    ).toHaveLength(32);
    const refused = randomUUID();
    await paste(refused);
    expect(viewer.peer.frames).toContainEqual(
      expect.objectContaining({
        type: "clipboard.result",
        operationId: refused,
        outcome: "too-large",
      }),
    );
    // Nothing stays counted: a later seal's drain is not held by the refusal.
    expect(running).toBe(0);
  });

  it("hands a website's passkey answered in the viewer to the browser only when admitted", async () => {
    let sealed = false;
    let running = 0;
    let peak = 0;
    const browser = await harness({
      passkeys: true,
      admitViewerSend: () => {
        if (sealed) return undefined;
        running += 1;
        peak = Math.max(peak, running);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          running -= 1;
        };
      },
    });
    const viewer = await browser.attach();
    const asserted = {
      kind: "asserted",
      credentialId: "AQID",
      clientDataJSON: "BAUG",
      authenticatorData: "BwgJ",
      signature: "CgsM",
      userHandle: null,
      authenticatorAttachment: "platform",
    } as const;
    const answer = async () => {
      const ceremonyId = randomUUID();
      browser.emit({
        type: "passkey.ceremony",
        ceremonyId,
        surfaceId: browser.surfaceId,
        documentId: "doc",
        op: "get",
        origin: "https://login.example.test",
        rpId: "example.test",
        options: {
          challenge: "AQID",
          allowCredentials: [],
          userVerification: "preferred",
          extensions: {},
        },
        clientDataJSON: "AQID",
        cause: "unknown",
        deadline: Date.now() + 60_000,
      });
      const offer = await vi.waitFor(() => {
        const found = viewer.peer.frames.findLast(
          (frame) => frame.type === "browser.passkey.offer",
        ) as { requestId: string } | undefined;
        if (!found) throw new Error("no offer yet");
        return found;
      });
      viewer.peer.frames.length = 0;
      await viewer.handle({ type: "passkey.claim", requestId: offer.requestId });
      await viewer.handle({
        type: "passkey.respond",
        requestId: offer.requestId,
        outcome: asserted,
      });
      return vi.waitFor(() => {
        const result = browser.written.find(
          (message) => message.type === "passkey.result" && message.ceremonyId === ceremonyId,
        ) as { outcome: { kind: string } } | undefined;
        if (!result) throw new Error("no result yet");
        return result;
      });
    };
    // Before the seal: the answer reaches the browser, counted until it is written.
    expect((await answer()).outcome.kind).toBe("asserted");
    expect(peak).toBe(1);
    expect(running).toBe(0);
    // While sealed: the page is told no, and nothing is counted.
    sealed = true;
    expect((await answer()).outcome).toEqual({ kind: "refused", error: "NotAllowedError" });
    expect(running).toBe(0);
  });

  it("fences the tab from its subscribe and commits, never a database read per message", async () => {
    let generation: number | null = 4;
    const browser = await harness({ generation: async () => generation });
    const viewer = await browser.attach();
    const readsAtSubscribe = browser.personTabGeneration.mock.calls.length;
    expect(readsAtSubscribe).toBe(1);
    for (let index = 0; index < 300; index++)
      await viewer.handle(move(browser.surfaceId, index / 300));
    await viewer.handle(key(browser.surfaceId, "down"));
    await viewer.handle(key(browser.surfaceId, "up"));
    expect(browser.personTabGeneration).toHaveBeenCalledTimes(readsAtSubscribe);
    expect(browser.written.filter((message) => message.type === "input.pointer")).toHaveLength(300);

    // A commit that changes some other tab reads nothing.
    browser.broker.tabsCommitted(new Set(["page-2"]));
    await viewer.handle(move(browser.surfaceId, 0.5));
    expect(browser.personTabGeneration).toHaveBeenCalledTimes(readsAtSubscribe);

    // A commit that changes this tab is read once more, and then kept again.
    browser.broker.tabsCommitted(new Set([browser.surfaceId]));
    for (let index = 0; index < 10; index++) await viewer.handle(move(browser.surfaceId, 0.1));
    expect(browser.personTabGeneration).toHaveBeenCalledTimes(readsAtSubscribe + 1);
    expect(viewer.peer.errors()).toEqual([]);
    void generation;
  });

  it.each([
    ["closed", null],
    ["closed and reopened", 6],
  ] as const)(
    "refuses input to a tab %s since its subscribe, says so, and keeps the socket",
    async (_case, after) => {
      let generation: number | null = 4;
      const browser = await harness({ generation: async () => generation });
      const viewer = await browser.attach();
      await viewer.handle(key(browser.surfaceId, "down"));
      const keysBefore = browser.written.filter((message) => message.type === "input.key").length;
      generation = after;
      // The close or reopen commits; the Home's post-commit notice names the tab.
      browser.broker.tabsCommitted(new Set([browser.surfaceId]));
      await viewer.handle(key(browser.surfaceId, "up"));
      await viewer.handle(key(browser.surfaceId, "down", "KeyB"));
      expect(browser.written.filter((message) => message.type === "input.key")).toHaveLength(
        keysBefore,
      );
      expect(viewer.peer.closed).toBeNull();
      expect(viewer.peer.errors()[0]).toMatchObject({
        type: "browser.error",
        error: { code: "not_found", reason: "browser-tab-closed" },
      });
      // Its subscription ended with the tab: the viewer is told, and its held key released.
      expect(viewer.peer.frames).toContainEqual(
        expect.objectContaining({
          type: "browser.surface",
          surface: null,
          subscriptionRevision: 1,
        }),
      );
      const producerId = browser.written.find(
        (message) => message.type === "input.key",
      )!.producerId;
      expect(browser.written).toContainEqual(
        expect.objectContaining({ type: "input.cancel", producerId }),
      );
      // The next message is refused too (the tab is gone, or this viewer no longer follows it),
      // still answered, the socket still open.
      expect(viewer.peer.errors()).toHaveLength(2);
      expect(viewer.peer.errors().at(-1)).toMatchObject({
        error: { reason: after === null ? "browser-tab-closed" : "browser-not-subscribed" },
      });
      expect(viewer.peer.closed).toBeNull();
    },
  );

  it("still closes the socket for a message the protocol does not allow", async () => {
    const browser = await harness();
    const viewer = await browser.attach();
    await expect(
      viewer.attachment.handle(Buffer.from(JSON.stringify({ type: "media.start" })), false),
    ).rejects.toThrow();
    await expect(viewer.attachment.handle(Buffer.from("{"), false)).rejects.toThrow();
  });

  it("writes each viewer's input in its own order, never behind another viewer's slow write", async () => {
    const browser = await harness();
    const slow = await browser.attach();
    const fast = await browser.attach();
    const producers = new Set(
      browser.written
        .filter((message) => message.type === "input.key")
        .map((message) => message.producerId),
    );
    expect(producers.size).toBe(0);
    // The slow viewer's first key is written and its write does not complete.
    browser.holdWrites((message) => message.type === "input.key" && message.code === "KeyS");
    const slowKey = slow.handle(key(browser.surfaceId, "down", "KeyS"));
    await vi.waitFor(() =>
      expect(browser.written.some((message) => message.code === "KeyS")).toBe(true),
    );
    // The other viewer's input is written at once, in order, while that write is still pending.
    for (const code of ["KeyF", "KeyG", "KeyH"])
      await fast.handle(key(browser.surfaceId, "down", code));
    const keys = browser.written.filter((message) => message.type === "input.key");
    expect(keys.map((message) => message.code)).toEqual(["KeyS", "KeyF", "KeyG", "KeyH"]);
    // Each viewer's sequence is the Host's own, one per viewer, strictly increasing.
    const fastSequences = keys
      .filter((message) => message.code !== "KeyS")
      .map((message) => message.inputSequence as number);
    expect(fastSequences).toEqual([...fastSequences].sort((a, b) => a - b));
    expect(new Set(keys.map((message) => message.producerId)).size).toBe(2);
    let slowDone = false;
    void slowKey.then(() => {
      slowDone = true;
    });
    await Promise.resolve();
    expect(slowDone).toBe(false);
    browser.releaseWrites();
    await slowKey;
  });

  it("replaces whatever sequence or generation a viewer says with the Host's own", async () => {
    const browser = await harness();
    const viewer = await browser.attach();
    await viewer.handle({
      ...key(browser.surfaceId, "down"),
      inputSequence: 900,
      inputGeneration: 1,
    });
    await viewer.handle({ ...key(browser.surfaceId, "up"), inputSequence: 3, inputGeneration: 7 });
    const keys = browser.written.filter((message) => message.type === "input.key");
    expect(keys.map((message) => [message.inputSequence, message.inputGeneration])).toEqual([
      [1, 0],
      [2, 0],
    ]);
  });

  it("releases a viewer's held keys when its socket ends", async () => {
    const browser = await harness();
    const viewer = await browser.attach();
    await viewer.handle(key(browser.surfaceId, "down", "ShiftLeft"));
    const producerId = browser.written.find((message) => message.type === "input.key")!.producerId;
    // What the server does on any end of the socket: a close, an error, or liveness ending a
    // half-open one (`installWebSocketLiveness` terminates it, which emits close).
    viewer.attachment.close();
    await vi.waitFor(() =>
      expect(browser.written).toContainEqual(
        expect.objectContaining({ type: "input.cancel", producerId }),
      ),
    );
  });
});
