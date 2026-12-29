import { BrowserListTabsResultSchema } from "@opensteer/protocol/browser-actions";
import { KeyedStreamReceiver } from "@opensteer/protocol/keyed-stream";
import type { BrowserTabRecord, BrowserTabStreamMeta } from "@opensteer/protocol/browser-tabs";
import { randomUUID } from "node:crypto";
import { SessionCdpRouter } from "@opensteer/browser-core";
import {
  browserHostMethods,
  BrowserSessionTabOpenCommandSchema,
  BrowserSurfaceIdSchema,
  LocalProfileBindingSchema,
  type BrowserAttachTicketClaims,
  type BrowserClientMessage,
} from "@opensteer/protocol";
import { gate } from "@opensteer/shared/test-support/observation";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HostRelayAuthenticator } from "../passkeys/host-relay.js";
import { BrowserRuntimeError } from "../errors.js";
import {
  PublicKeyCredentialRequestOptionsJSONSchema,
  serializeClientData,
} from "../passkeys/index.js";
import {
  FakeBrowserCdpBackend,
  FakeContext,
  FakeCdpSession,
  FakePage,
  FakeSink,
  flushMicrotasks,
  testSessionFilesRoot,
  validClaims,
  withoutTitleSamples,
} from "../test-support/fakes.js";
import { BrowserPaintTimeoutError, BrowserPlacementRetryError } from "./backend.js";
import { BrowserController } from "./controller.js";
import { HostSignIns } from "./host-sign-ins.js";
import { SessionFiles } from "./session-files.js";
import { SurfaceLedger, type SurfaceLedgerEvent } from "./surface-ledger.js";

describe("BrowserController", () => {
  let context: FakeContext;
  let page: FakePage;
  let ledger: SurfaceLedger;
  let cdpRouter: SessionCdpRouter;
  let sink: FakeSink;
  const replaceSiteCookies = () => Promise.resolve();
  const files = new SessionFiles(testSessionFilesRoot());

  beforeEach(async () => {
    page = new FakePage({ title: "Controlled", url: "https://example.test" });
    context = new FakeContext([page]);
    cdpRouter = new SessionCdpRouter(new FakeBrowserCdpBackend(context));
    ledger = new SurfaceLedger(context, {
      claimTarget: (targetId) => cdpRouter.claimTarget(validClaims().sessionId, targetId),
      releaseTarget: (targetId) => cdpRouter.releaseTarget(validClaims().sessionId, targetId),
      initialViewport: { devicePixelRatio: 1, height: 720, width: 1_280 },
      rootPages: [page],
    });
    sink = new FakeSink();
    cdpRouter.registerSession(
      validClaims().sessionId,
      await page.targetId(),
      (targetId) => ledger.resolveTarget(targetId),
      files.root,
    );
    await ledger.start();
  });

  it("opens a connected agent's lineage attachment without the clipboard, and the person's own as before", async () => {
    const controller = createController();
    await controller.start();
    const targetId = await page.targetId();
    const seedSurfaceId = ledger.surfaceIdForTarget(targetId)!;
    const paste = async (scope?: { attachmentId: string; seedSurfaceId: typeof seedSurfaceId }) => {
      const client = controller.openStandardCdp(false, () => undefined, scope);
      try {
        const { sessionId } = (await client.send({
          method: "Target.attachToTarget",
          parameters: { targetId, flatten: true },
        })) as { sessionId: string };
        return await client
          .send({
            method: "Input.dispatchKeyEvent",
            parameters: { type: "rawKeyDown", modifiers: 4, key: "v", code: "KeyV" },
            sessionId,
          })
          .then(
            () => "forwarded",
            (error: unknown) => error,
          );
      } finally {
        client.close();
      }
    };
    // The Home issues a lineage only for a connected agent's own direct work.
    await expect(paste({ attachmentId: randomUUID(), seedSurfaceId })).resolves.toMatchObject({
      code: "forbidden",
      message:
        "The clipboard is not available to a connected agent. Use Input.insertText to enter text.",
    });
    await expect(paste()).resolves.toBe("forwarded");
    await controller.close();
  });

  it("sends a click a client makes all at once to a native tab in its order", async () => {
    const controller = createController();
    await controller.start();
    const targetId = await page.targetId();
    const surfaceId = ledger.surfaceIdForTarget(targetId)!;
    const asked: string[] = [];
    const sent: string[] = [];
    const drawn = Promise.withResolvers<void>();
    // As the Mac app's tab: the first input waits until it is drawn, a release never does.
    const open = cdpRouter.openStandardClient.bind(cdpRouter);
    vi.spyOn(cdpRouter, "openStandardClient").mockImplementationOnce((...args) => {
      const real = open(...args);
      return {
        ...real,
        send: async (command, ...rest) => {
          if (!command.method.startsWith("Input.")) return real.send(command, ...rest);
          const type = String(command.parameters?.type);
          asked.push(type);
          if (type !== "mouseReleased") await drawn.promise;
          sent.push(type);
          return {};
        },
      };
    });
    const client = controller.openStandardCdp(false, () => undefined);
    const { sessionId } = (await client.send({
      method: "Target.attachToTarget",
      parameters: { targetId, flatten: true },
    })) as { sessionId: string };
    const click = () =>
      Promise.all(
        ["mouseMoved", "mousePressed", "mouseReleased"].map((type) =>
          client.send({
            method: "Input.dispatchMouseEvent",
            parameters: { type, x: 1, y: 1, button: "left" },
            sessionId,
          }),
        ),
      );
    const binding = ledger.binding(surfaceId)!;
    Object.defineProperty(binding.page, "nativeSurface", { configurable: true, value: {} });
    const clicked = click();
    await vi.waitFor(() => expect(asked).toEqual(["mouseMoved"]));
    drawn.resolve();
    await clicked;
    expect(sent).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    client.close();
    await controller.close();
  });

  it.each(["leaves", "is cut off"])("lets go of what a client that %s holds down", async (how) => {
    const controller = createController();
    await controller.start();
    const targetId = await page.targetId();
    const { cdp } = ledger.binding(ledger.surfaceIdForTarget(targetId)!)!;
    const client = controller.openStandardCdp(false, () => undefined);
    const { sessionId } = (await client.send({
      method: "Target.attachToTarget",
      parameters: { targetId, flatten: true },
    })) as { sessionId: string };
    const input = (method: string, parameters: Record<string, unknown>) =>
      client.send({ method: `Input.${method}`, parameters, sessionId });
    const at = { x: 3, y: 4, clickCount: 1 };
    await input("dispatchMouseEvent", { ...at, type: "mousePressed", button: "right" });
    await input("dispatchMouseEvent", { ...at, type: "mouseReleased", button: "right" });
    await input("dispatchMouseEvent", { ...at, type: "mousePressed", button: "left" });
    await input("dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", text: "a" });
    const released = vi.spyOn(cdp, "send");
    if (how === "leaves") client.close();
    else void cdpRouter.unregisterSession(validClaims().sessionId);
    expect(released.mock.calls).toEqual([
      ["Input.dispatchMouseEvent", { ...at, type: "mouseReleased", button: "left" }],
      ["Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA" }],
    ]);
    client.close();
    expect(released).toHaveBeenCalledTimes(2);
    await controller.close();
  });

  it("emits the released ordinary close frames byte for byte", async () => {
    const controller = createController();
    await controller.start();
    const before = sink.messages.length;
    await controller.close();
    expect(
      sink.messages
        .slice(before)
        .filter(({ type }) => type === "browser.status")
        .map((message) => JSON.stringify(message)),
    ).toEqual([
      '{"state":"closing","type":"browser.status"}',
      '{"state":"closed","type":"browser.status"}',
    ]);
  });

  it("ends at a Stop an attach that waited for its tab to settle, and an open's first load, which it stops", async () => {
    const controller = createController();
    const scriptAttachmentId = randomUUID();
    const replyBudget = { maxBytes: 4096, maxDepth: 8, maxEntries: 64 };
    const reply = (requestId: string) =>
      sink.messages.findLast(
        (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
      );
    const cancel = (requestId: string, attachment?: string) =>
      controller.handle({
        type: "cdp.command",
        requestId: randomUUID(),
        ...(attachment ? { scriptAttachmentId: attachment } : {}),
        command: { method: browserHostMethods.cancelScriptCommand, parameters: { requestId } },
      });
    try {
      await controller.start();
      const targetId = await page.targetId();
      cdpRouter.openScriptAttachment(
        validClaims().sessionId,
        scriptAttachmentId,
        targetId,
        replyBudget,
        () => undefined,
      );
      // The attach waits for its tab to settle; Stop comes meanwhile; nothing attaches after.
      const settled = Promise.withResolvers<void>();
      const settling = vi
        .spyOn(ledger, "settleTarget")
        .mockImplementationOnce(() => settled.promise);
      const attachId = randomUUID();
      const attaching = controller.handle({
        type: "cdp.command",
        requestId: attachId,
        scriptAttachmentId,
        replyBudget,
        command: { method: "Target.attachToTarget", parameters: { targetId } },
      });
      await vi.waitFor(() => expect(settling).toHaveBeenCalledOnce());
      await cancel(attachId, scriptAttachmentId);
      settled.resolve();
      await attaching;
      expect(reply(attachId)).toMatchObject({
        type: "cdp.error",
        error: { reason: "browser-command-cancelled" },
      });
      // An open at an address: its first load never ends; Stop ends the open and stops the load.
      vi.spyOn(ledger, "navigate").mockImplementationOnce(() => new Promise(() => {}));
      const openId = randomUUID();
      const opening = controller.handle({
        type: "cdp.command",
        requestId: openId,
        replyBudget,
        command: {
          method: browserHostMethods.openTab,
          parameters: { idempotencyKey: randomUUID(), url: "https://example.test/slow" },
        },
      });
      await vi.waitFor(() => expect(ledger.navigate).toHaveBeenCalled());
      const opened = context.pages().at(-1) as unknown as FakePage;
      await cancel(openId);
      await opening;
      expect(reply(openId)).toMatchObject({
        type: "cdp.error",
        error: { reason: "browser-command-cancelled" },
      });
      await vi.waitFor(() => expect(commandsNamed("Page.stopLoading", opened)).toHaveLength(1));
    } finally {
      await controller.close();
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  it("holds an agent's script answer to 432 KiB: at the limit it arrives, one byte over it fails naming 432 KiB", async () => {
    const controller = createController();
    const scriptAttachmentId = randomUUID();
    // The budget the Host sends with a connected agent's browser command (1020 KiB): larger than
    // the router's limit for a script's answer, which is the one that applies.
    const replyBudget = { maxBytes: 1_020 * 1_024, maxDepth: 31, maxEntries: 16_384 };
    const reply = (requestId: string) =>
      sink.messages.findLast(
        (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
      );
    const send = async (
      method: string,
      parameters: Record<string, unknown>,
      sessionId?: string,
    ) => {
      const requestId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId,
        scriptAttachmentId,
        replyBudget,
        command: { method, parameters, ...(sessionId ? { sessionId } : {}) },
      });
      return reply(requestId);
    };
    try {
      await controller.start();
      const targetId = await page.targetId();
      cdpRouter.openScriptAttachment(
        validClaims().sessionId,
        scriptAttachmentId,
        targetId,
        replyBudget,
        () => undefined,
      );
      const attached = await send("Target.attachToTarget", { targetId });
      if (attached?.type !== "cdp.result" || typeof attached.result.sessionId !== "string")
        throw new Error("Script attachment did not return a session ID.");
      const sessionId = attached.result.sessionId;
      const limit = 432 * 1_024;
      const answer = (bytes: number) => ({
        result: {
          type: "string",
          value: "x".repeat(
            bytes - JSON.stringify({ result: { type: "string", value: "" } }).length,
          ),
        },
      });
      page.cdpSession.responses.set("Runtime.evaluate", () => answer(limit));
      expect(await send("Runtime.evaluate", { expression: "html()" }, sessionId)).toMatchObject({
        type: "cdp.result",
      });
      page.cdpSession.responses.set("Runtime.evaluate", () => answer(limit + 1));
      const over = await send("Runtime.evaluate", { expression: "html()" }, sessionId);
      expect(over).toMatchObject({
        type: "cdp.error",
        error: {
          reason: "browser-reply-limit",
          message:
            "The command ran, but its answer is 433 KiB, over the 432 KiB limit for one answer, so it exceeds the bounded agent transport and was dropped. Ask the page for less: a slice of the text, an element by selector, or innerText instead of the HTML. If the command changed something, do not run it again.",
        },
      });
      expect(over?.type === "cdp.error" && over.error.unsent).toBeUndefined();
      // The same attachment answers the next command.
      page.cdpSession.responses.set("Runtime.evaluate", () => answer(64));
      expect(await send("Runtime.evaluate", { expression: "title()" }, sessionId)).toMatchObject({
        type: "cdp.result",
      });
    } finally {
      await controller.close();
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  /*
   * A7: a browser command's error says, as data, whether the command was refused before it was
   * sent to the page (`unsent`: nothing happened) or came after it may have run (no `unsent`: its
   * outcome is unknown). Here: a command that ran and whose reply is over its budget; a command
   * refused by its attachment's router before it was sent; and one the queue refused.
   */
  it("says whether a command's error came before it was sent or after it may have run (A7)", async () => {
    const controller = createController();
    const scriptAttachmentId = randomUUID();
    const replyBudget = { maxBytes: 4096, maxDepth: 8, maxEntries: 64 };
    const reply = (requestId: string) =>
      sink.messages.findLast(
        (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
      );
    const send = (
      requestId: string,
      method: string,
      parameters: Record<string, unknown>,
      sessionId?: string,
    ) =>
      controller.handle({
        type: "cdp.command",
        requestId,
        scriptAttachmentId,
        replyBudget,
        command: { method, parameters, ...(sessionId ? { sessionId } : {}) },
      });
    try {
      await controller.start();
      const targetId = await page.targetId();
      cdpRouter.openScriptAttachment(
        validClaims().sessionId,
        scriptAttachmentId,
        targetId,
        replyBudget,
        () => undefined,
      );
      const attachId = randomUUID();
      await send(attachId, "Target.attachToTarget", { targetId });
      const attached = reply(attachId);
      if (attached?.type !== "cdp.result" || typeof attached.result.sessionId !== "string")
        throw new Error("Script attachment did not return a session ID.");
      const sessionId = attached.result.sessionId;
      // It ran: the page changed, and its answer is larger than the reply may be.
      let ran = false;
      page.cdpSession.responses.set("Runtime.evaluate", () => {
        ran = true;
        return { result: { type: "string", value: "x".repeat(8_192) } };
      });
      const tooLarge = randomUUID();
      await send(tooLarge, "Runtime.evaluate", { expression: "clicked()" }, sessionId);
      expect(ran).toBe(true);
      const after = reply(tooLarge);
      expect(after).toMatchObject({ type: "cdp.error", error: { reason: "browser-reply-limit" } });
      expect(after?.type === "cdp.error" && after.error.unsent).toBeUndefined();
      // Refused before it was sent on: a CDP session that is not the attachment's.
      const refused = randomUUID();
      await send(refused, "Runtime.evaluate", { expression: "1" }, "not-this-session");
      expect(reply(refused)).toMatchObject({ type: "cdp.error", error: { unsent: true } });
      // Refused before dispatch: the same request ID already active.
      const held = Promise.withResolvers<object>();
      page.cdpSession.responses.set("Runtime.evaluate", () => held.promise);
      const busy = randomUUID();
      const running = send(busy, "Runtime.evaluate", { expression: "slow()" }, sessionId);
      await vi.waitFor(() =>
        expect(commandsNamed("Runtime.evaluate", page).length).toBeGreaterThan(1),
      );
      await send(busy, "Runtime.evaluate", { expression: "again()" }, sessionId);
      expect(reply(busy)).toMatchObject({ type: "cdp.error", error: { unsent: true } });
      held.resolve({ result: { type: "number", value: 1 } });
      await running;
    } finally {
      await controller.close();
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  /*
   * N4: a newer input overtakes one already in flight. The page has APPLIED the first Input
   * command and not yet answered; a second waits behind it; the agent's newer input (its cancel
   * of earlier work) arrives. The one still pending is refused before dispatch (`unsent`); the
   * one already dispatched is not cancelled, and when its page fails it, its outcome is unknown.
   */
  it("refuses an overtaken input still pending as unsent, and leaves the one already dispatched unknown (N4)", async () => {
    const controller = createController();
    const scriptAttachmentId = randomUUID();
    const replyBudget = { maxBytes: 4096, maxDepth: 8, maxEntries: 64 };
    const reply = (requestId: string) =>
      sink.messages.findLast(
        (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
      );
    const send = (
      requestId: string,
      method: string,
      parameters: Record<string, unknown>,
      sessionId?: string,
    ) =>
      controller.handle({
        type: "cdp.command",
        requestId,
        scriptAttachmentId,
        replyBudget,
        command: { method, parameters, ...(sessionId ? { sessionId } : {}) },
      });
    try {
      await controller.start();
      const targetId = await page.targetId();
      cdpRouter.openScriptAttachment(
        validClaims().sessionId,
        scriptAttachmentId,
        targetId,
        replyBudget,
        () => undefined,
      );
      const attachId = randomUUID();
      await send(attachId, "Target.attachToTarget", { targetId });
      const attached = reply(attachId);
      if (attached?.type !== "cdp.result" || typeof attached.result.sessionId !== "string")
        throw new Error("Script attachment did not return a session ID.");
      const sessionId = attached.result.sessionId;
      const applied = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<object>();
      let inputs = 0;
      page.cdpSession.responses.set("Input.insertText", () => {
        if (++inputs > 1) return {};
        applied.resolve();
        return answer.promise;
      });
      const dispatched = randomUUID();
      const pending = randomUUID();
      const first = send(dispatched, "Input.insertText", { text: "first" }, sessionId);
      await applied.promise;
      const second = send(pending, "Input.insertText", { text: "second" }, sessionId);
      await flushMicrotasks();
      // The newer input: the agent's producer cancels its earlier work. It runs once the input in
      // flight has ended; the one still pending is refused at once.
      const overtaking = controller.handle({
        type: "input.cancel",
        producerId: scriptAttachmentId,
      });
      await second;
      expect(reply(pending)).toMatchObject({
        type: "cdp.error",
        error: { reason: "browser-input-canceled", unsent: true },
      });
      expect(inputs).toBe(1);
      // The page applied the first and then failed it: an error after the effect.
      answer.reject(new Error("Target closed."));
      await first;
      await overtaking;
      const outcome = reply(dispatched);
      expect(outcome?.type).toBe("cdp.error");
      expect(outcome?.type === "cdp.error" && outcome.error.unsent).toBeUndefined();
    } finally {
      await controller.close();
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  it("acknowledges cancellation only for the matching queued script command", async () => {
    const controller = createController();
    const scriptAttachmentId = randomUUID();
    const replyBudget = { maxBytes: 4096, maxDepth: 8, maxEntries: 64 };
    const send = (
      requestId: string,
      method: string,
      parameters: Record<string, unknown>,
      sessionId?: string,
    ) =>
      controller.handle({
        type: "cdp.command",
        requestId,
        scriptAttachmentId,
        replyBudget,
        command: { method, parameters, ...(sessionId ? { sessionId } : {}) },
      });
    const started = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<object>();
    let running: Promise<void> | undefined;
    let queued: Promise<void> | undefined;
    try {
      await controller.start();
      const targetId = await page.targetId();
      cdpRouter.openScriptAttachment(
        validClaims().sessionId,
        scriptAttachmentId,
        targetId,
        replyBudget,
        () => undefined,
      );
      const attachId = randomUUID();
      await send(attachId, "Target.attachToTarget", { targetId });
      const response = sink.messages.find(
        (message) => message.type === "cdp.result" && message.requestId === attachId,
      );
      if (response?.type !== "cdp.result" || typeof response.result.sessionId !== "string")
        throw new Error("Script attachment did not return a session ID.");
      const sessionId = response.result.sessionId;
      const expressions: unknown[] = [];
      const evaluate = (parameters: Record<string, unknown> | undefined) => {
        expressions.push(parameters?.expression);
        if (parameters?.expression !== "active") return {};
        started.resolve();
        return hold.promise;
      };
      page.cdpSession.responses.set("Runtime.evaluate", evaluate);
      const activeId = randomUUID();
      const queuedId = randomUUID();
      running = send(activeId, "Runtime.evaluate", { expression: "active" }, sessionId);
      await started.promise;
      queued = send(queuedId, "Runtime.evaluate", { expression: "queued" }, sessionId);
      const cancel = (requestId: string, attachment = scriptAttachmentId) =>
        controller.handle({
          type: "cdp.command",
          requestId: randomUUID(),
          scriptAttachmentId: attachment,
          command: { method: browserHostMethods.cancelScriptCommand, parameters: { requestId } },
        });
      await cancel(queuedId, randomUUID());
      await cancel(activeId);
      const errors = () => sink.messages.filter((message) => message.type === "cdp.error");
      expect(errors()).toEqual([]);
      await cancel(queuedId);
      expect(errors()).toEqual([
        expect.objectContaining({
          requestId: queuedId,
          error: expect.objectContaining({ reason: "browser-command-cancelled" }),
        }),
      ]);
      hold.resolve({});
      await Promise.all([running, queued]);
      expect(expressions).toContain("active");
      expect(expressions).not.toContain("queued");
      expect(sink.messages).toContainEqual(
        expect.objectContaining({ type: "cdp.result", requestId: activeId }),
      );
    } finally {
      hold.resolve({});
      await Promise.allSettled([running, queued]);
      await controller.close();
      await ledger.close();
    }
  });

  it("stops an in-flight navigation when its script attachment closes", async () => {
    const controller = createController();
    const scriptAttachmentId = randomUUID();
    const replyBudget = { maxBytes: 4096, maxDepth: 8, maxEntries: 64 };
    const started = Promise.withResolvers<void>();
    const navigation = Promise.withResolvers<{ errorText: string }>();
    let navigating: Promise<void> | undefined;
    try {
      await controller.start();
      const targetId = await page.targetId();
      cdpRouter.openScriptAttachment(
        validClaims().sessionId,
        scriptAttachmentId,
        targetId,
        replyBudget,
        () => undefined,
      );
      const attachId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId: attachId,
        scriptAttachmentId,
        replyBudget,
        command: { method: "Target.attachToTarget", parameters: { targetId } },
      });
      const response = sink.messages.find(
        (message) => message.type === "cdp.result" && message.requestId === attachId,
      );
      if (response?.type !== "cdp.result" || typeof response.result.sessionId !== "string")
        throw new Error("Script attachment did not return a session ID.");
      page.cdpSession.responses.set("Page.navigate", () => {
        started.resolve();
        return navigation.promise;
      });
      const stopLoading = vi.fn(() => {
        navigation.resolve({ errorText: "net::ERR_ABORTED" });
        return {};
      });
      page.cdpSession.responses.set("Page.stopLoading", stopLoading);
      navigating = controller.handle({
        type: "cdp.command",
        requestId: randomUUID(),
        scriptAttachmentId,
        replyBudget,
        command: {
          method: "Page.navigate",
          sessionId: response.result.sessionId,
          parameters: { url: "https://example.test/slow" },
        },
      });
      await started.promise;
      await controller.handle({
        type: "cdp.command",
        requestId: randomUUID(),
        scriptAttachmentId,
        command: { method: browserHostMethods.closeScriptAttachment },
      });
      expect(stopLoading).toHaveBeenCalledOnce();
      await navigating;
    } finally {
      navigation.resolve({ errorText: "net::ERR_ABORTED" });
      await Promise.allSettled([navigating]);
      await controller.close();
      await ledger.close();
    }
  });

  it("admits input on surface 129 and releases idle lanes", async () => {
    const controller = createController();
    await controller.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (let index = 0; index < 129; index++) {
        const surface = index === 0 ? ledger.snapshot()[0]! : await ledger.openSurface();
        await controller.handle({ type: "navigation.reload", surfaceId: surface.id });
      }
      expect(
        context
          .pages()
          .flatMap((page) => (page instanceof FakePage ? commandsNamed("Page.reload", page) : [])),
      ).toHaveLength(129);
      await vi.advanceTimersByTimeAsync(200);
      expect(controller.diagnostics()).toEqual([]);
      await controller.handle({
        type: "input.key",
        surfaceId: ledger.snapshot()[0]!.id,
        action: "up",
        key: "x",
        code: "KeyX",
        modifiers: [],
      });
      expect(controller.diagnostics()).toEqual([]);
    } finally {
      vi.useRealTimers();
      await controller.close();
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  it("binds a viewer that subscribes while its tab wakes to the tab it wakes into, never not_found (V7)", async () => {
    const controller = createController(undefined, {}, validClaims({ tabRestoreVersion: 1 }));
    await controller.start();
    const id = ledger.snapshot()[0]!.id;
    try {
      await ledger.sleep(id, () => null);
      // The wake is held while its new page is made.
      const made = Promise.withResolvers<void>();
      const createPage = context.createPage.bind(context);
      vi.spyOn(context, "createPage").mockImplementation(async (...args) => {
        await made.promise;
        return createPage(...args);
      });
      const waking = ledger.wake(id);
      await vi.waitFor(() => expect(ledger.waking(id)).not.toBeNull());
      const before = sink.messages.length;
      const subscribed = controller.handle({ type: "stream.subscribe", surfaceId: id });
      made.resolve();
      await waking;
      await subscribed;
      expect(
        sink.messages
          .slice(before)
          .filter((message) => message.type === "browser.error")
          .map((message) => JSON.stringify(message)),
      ).toEqual([]);
    } finally {
      await controller.close();
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  it("waits for the page's load on every try of an agent's resume, and ends the wait with its operation (V3)", async () => {
    const controller = createController(undefined, {}, validClaims({ tabRestoreVersion: 1 }));
    await controller.start();
    const id = ledger.snapshot()[0]!.id;
    const reply = (requestId: string) =>
      sink.messages.findLast(
        (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
      );
    const resume = async (extra: Record<string, unknown> = {}) => {
      const requestId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId,
        ...extra,
        command: {
          method: browserHostMethods.resumeTab,
          parameters: { surfaceId: id, loaded: true },
        },
      } as never);
      return reply(requestId);
    };
    /** The woken page's main frame starts and stops loading, as Chromium reports it. */
    const finishLoad = async () => {
      const woken = ledger.binding(id)!.page as unknown as FakePage;
      const frameId = await woken.targetId();
      woken.cdpSession.emit("Page.frameNavigated", {
        frame: { id: frameId, url: "https://example.test/", loaderId: "woken" },
      });
      woken.cdpSession.emit("Page.frameStartedLoading", { frameId });
      woken.cdpSession.emit("Page.frameStoppedLoading", { frameId });
      await flushMicrotasks();
    };
    try {
      // First try wakes the sleeping tab: its page is still loading at the bound, and it is said.
      expect(await ledger.sleep(id, () => null)).toBe(true);
      const loaded = vi.spyOn(ledger, "documentLoaded").mockResolvedValueOnce("loading");
      expect(await resume()).toMatchObject({
        type: "cdp.error",
        error: { message: "This tab is awake, but its page is still loading. Try again shortly." },
      });
      // Z1: the retry waits for that same load, though the tab is awake now: the runtime
      // remembers the wake, whatever anyone last heard of the tab. It is told the page reloaded.
      expect(ledger.stateOf(id)).toBe("live");
      expect(ledger.wakeUnfinished(id)).toBe(true);
      // The woken page's load finishes while the retry waits, as its page says.
      loaded.mockImplementationOnce(async () => {
        await finishLoad();
        return "loaded";
      });
      expect(await resume()).toMatchObject({
        type: "cdp.result",
        result: { surfaceId: id, reloaded: true },
      });
      expect(ledger.wakeUnfinished(id)).toBe(false);
      expect(loaded).toHaveBeenCalledTimes(2);
      // Once its load was seen, the awake tab is handed over as it is, with no wait.
      expect(await resume()).toMatchObject({
        type: "cdp.result",
        result: { surfaceId: id, reloaded: false },
      });
      expect(loaded).toHaveBeenCalledTimes(2);
      // A tab that went back to sleep under the wait is said, never handed over stale.
      expect(await ledger.sleep(id, () => null)).toBe(true);
      loaded.mockResolvedValueOnce("asleep");
      expect(await resume()).toMatchObject({
        type: "cdp.error",
        error: { reason: "target-suspended" },
      });
      // Stop or Disconnect cancels the wait: it ends at once with the operation.
      loaded.mockImplementationOnce(
        (_id, _bound, signal) =>
          new Promise((_resolve, reject) =>
            signal?.addEventListener("abort", () =>
              reject(
                new BrowserRuntimeError("conflict", "The browser command was cancelled.", {
                  reason: "browser-command-cancelled",
                }),
              ),
            ),
          ),
      );
      expect(await ledger.sleep(id, () => null)).toBe(true);
      const requestId = randomUUID();
      const waiting = controller.handle({
        type: "cdp.command",
        requestId,
        replyBudget: { maxBytes: 4096, maxDepth: 8, maxEntries: 64 },
        command: {
          method: browserHostMethods.resumeTab,
          parameters: { surfaceId: id, loaded: true },
        },
      });
      await vi.waitFor(() => expect(loaded).toHaveBeenCalledTimes(4));
      await controller.handle({
        type: "cdp.command",
        requestId: randomUUID(),
        command: {
          method: browserHostMethods.cancelScriptCommand,
          parameters: { requestId },
        },
      });
      await waiting;
      expect(reply(requestId)).toMatchObject({
        type: "cdp.error",
        error: { reason: "browser-command-cancelled" },
      });
    } finally {
      await controller.close();
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  /*
   * Z4: whether a wake's load is unfinished belongs to the ledger, set when the wake begins and
   * ended by the events that end it. (A) a person's wake, its load seen to finish, then the tab
   * navigated elsewhere: an agent's bind later waits for nothing and is told nothing reloaded.
   * (B) an agent's wake cancelled during the wake: the next agent's bind still waits for that
   * wake's load, and is told the page reloaded.
   */
  it.each(["a person's wake that loaded long ago", "an agent's wake cancelled under it"] as const)(
    "decides an agent's load wait from the wake itself: %s (Z4)",
    async (sequence) => {
      const controller = createController(undefined, {}, validClaims({ tabRestoreVersion: 1 }));
      await controller.start();
      const id = ledger.snapshot()[0]!.id;
      const reply = (requestId: string) =>
        sink.messages.findLast(
          (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
        );
      const resume = (requestId: string, loaded: boolean) =>
        controller.handle({
          type: "cdp.command",
          requestId,
          replyBudget: { maxBytes: 4096, maxDepth: 8, maxEntries: 64 },
          command: {
            method: browserHostMethods.resumeTab,
            parameters: { surfaceId: id, ...(loaded ? { loaded: true } : {}) },
          },
        });
      const frame = async () => {
        const woken = ledger.binding(id)!.page as unknown as FakePage;
        return { woken, frameId: await woken.targetId() };
      };
      try {
        expect(await ledger.sleep(id, () => null)).toBe(true);
        const loaded = vi.spyOn(ledger, "documentLoaded");
        if (sequence === "a person's wake that loaded long ago") {
          await resume(randomUUID(), false);
          const { woken, frameId } = await frame();
          woken.cdpSession.emit("Page.frameNavigated", {
            frame: { id: frameId, url: "https://example.test/", loaderId: "woken" },
          });
          woken.cdpSession.emit("Page.frameStartedLoading", { frameId });
          woken.cdpSession.emit("Page.frameStoppedLoading", { frameId });
          // Minutes later the person navigates it elsewhere; that page is still loading.
          woken.cdpSession.emit("Page.frameNavigated", {
            frame: { id: frameId, url: "https://example.test/other", loaderId: "other" },
          });
          woken.cdpSession.emit("Page.frameStartedLoading", { frameId });
          await flushMicrotasks();
          const requestId = randomUUID();
          await resume(requestId, true);
          expect(reply(requestId)).toMatchObject({
            type: "cdp.result",
            result: { surfaceId: id, reloaded: false },
          });
          expect(loaded).not.toHaveBeenCalled();
          return;
        }
        const wake = ledger.wake.bind(ledger);
        const held = Promise.withResolvers<void>();
        const waking = vi.spyOn(ledger, "wake").mockImplementationOnce(async (surfaceId) => {
          await held.promise;
          return wake(surfaceId);
        });
        const first = randomUUID();
        const answered = resume(first, true);
        await vi.waitFor(() => expect(waking).toHaveBeenCalledOnce());
        await controller.handle({
          type: "cdp.command",
          requestId: randomUUID(),
          command: {
            method: browserHostMethods.cancelScriptCommand,
            parameters: { requestId: first },
          },
        });
        await answered;
        expect(reply(first)).toMatchObject({ error: { reason: "browser-command-cancelled" } });
        held.resolve();
        await vi.waitFor(() => expect(ledger.stateOf(id)).toBe("live"));
        // The next agent's bind waits for that wake's load, and is told the page reloaded.
        loaded.mockResolvedValueOnce("loaded");
        const second = randomUUID();
        await resume(second, true);
        expect(loaded).toHaveBeenCalledOnce();
        expect(reply(second)).toMatchObject({
          type: "cdp.result",
          result: { surfaceId: id, reloaded: true },
        });
      } finally {
        await controller.close();
        await ledger.closeOwnedPages();
        await ledger.close();
      }
    },
  );

  it("ends an agent's resume at once when its operation is cancelled during the wake, and starts no load wait after it (Z2)", async () => {
    const controller = createController(undefined, {}, validClaims({ tabRestoreVersion: 1 }));
    await controller.start();
    const id = ledger.snapshot()[0]!.id;
    const reply = (requestId: string) =>
      sink.messages.findLast(
        (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
      );
    try {
      expect(await ledger.sleep(id, () => null)).toBe(true);
      const wake = ledger.wake.bind(ledger);
      const held = Promise.withResolvers<void>();
      const waking = vi.spyOn(ledger, "wake").mockImplementationOnce(async (surfaceId) => {
        await held.promise;
        return wake(surfaceId);
      });
      const loaded = vi.spyOn(ledger, "documentLoaded");
      const requestId = randomUUID();
      const answered = controller.handle({
        type: "cdp.command",
        requestId,
        replyBudget: { maxBytes: 4096, maxDepth: 8, maxEntries: 64 },
        command: {
          method: browserHostMethods.resumeTab,
          parameters: { surfaceId: id, loaded: true },
        },
      });
      await vi.waitFor(() => expect(waking).toHaveBeenCalledOnce());
      // Stop or Disconnect while the tab wakes.
      await controller.handle({
        type: "cdp.command",
        requestId: randomUUID(),
        command: { method: browserHostMethods.cancelScriptCommand, parameters: { requestId } },
      });
      await vi.waitFor(
        () =>
          expect(reply(requestId)).toMatchObject({
            type: "cdp.error",
            error: { reason: "browser-command-cancelled" },
          }),
        { timeout: 1_000, interval: 10 },
      );
      await answered;
      // The wake goes on for anyone else; nothing of this command starts after it.
      held.resolve();
      await vi.waitFor(() => expect(ledger.stateOf(id)).toBe("live"));
      await flushMicrotasks();
      expect(loaded).not.toHaveBeenCalled();
    } finally {
      await controller.close();
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  it("opens a connected agent's script attachment as a connection's when the Home says so (S-3)", async () => {
    const controller = createController(undefined, {}, validClaims({ tabRestoreVersion: 1 }));
    await controller.start();
    const surfaceId = ledger.snapshot()[0]!.id;
    const budget = { maxBytes: 65_536, maxDepth: 16, maxEntries: 256 };
    const reply = (requestId: string) =>
      sink.messages.findLast(
        (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
      );
    const scriptCommand = async (
      scriptAttachmentId: string,
      method: string,
      parameters: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ) => {
      const requestId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId,
        scriptAttachmentId,
        replyBudget: budget,
        command: { method, parameters },
        ...extra,
      } as BrowserClientMessage);
      return reply(requestId);
    };
    try {
      for (const connection of [true, false]) {
        const scriptAttachmentId = randomUUID();
        expect(
          await scriptCommand(
            scriptAttachmentId,
            browserHostMethods.resumeTab,
            { surfaceId },
            { scriptEventBudget: budget, ...(connection ? { connection: true } : {}) },
          ),
        ).toMatchObject({ type: "cdp.result" });
        // A later command that does not itself say it is a connection's is still held to a
        // connection's rules on a connection's attachment, and only there.
        const listed = await scriptCommand(scriptAttachmentId, "Extensions.getExtensions", {});
        if (connection)
          expect(listed).toMatchObject({
            type: "cdp.error",
            error: {
              code: "forbidden",
              message: expect.stringContaining("not available in this browser"),
            },
          });
        else expect(JSON.stringify(listed)).not.toContain("not available in this browser");
      }
    } finally {
      await controller.close();
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  it("never lists or resumes a tab on an extension's page to a connection (N1)", async () => {
    const controller = createController(undefined, {}, validClaims({ tabRestoreVersion: 1 }));
    await controller.start();
    const surfaceId = ledger.snapshot()[0]!.id;
    const extensionPage = `chrome-extension://${"a".repeat(32)}/options.html`;
    const budget = { maxBytes: 65_536, maxDepth: 16, maxEntries: 256 };
    const reply = async (message: Record<string, unknown>) => {
      const requestId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId,
        ...message,
      } as BrowserClientMessage);
      return sink.messages.findLast(
        (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
      );
    };
    const list = (connection: boolean) =>
      reply({
        command: { method: browserHostMethods.listTabs, parameters: {} },
        ...(connection ? { connection: true } : {}),
      });
    const resume = (target: string, connection: boolean, scriptAttachmentId = randomUUID()) =>
      reply({
        scriptAttachmentId,
        replyBudget: budget,
        scriptEventBudget: budget,
        command: { method: browserHostMethods.resumeTab, parameters: { surfaceId: target } },
        ...(connection ? { connection: true } : {}),
      });
    // What a tab that does not exist answers.
    const absent = await resume(BrowserSurfaceIdSchema.parse(`tab_${"0".repeat(8)}`), true);
    expect(absent).toMatchObject({ type: "cdp.error", error: { code: "not_found" } });
    const absentError = (absent as { error: unknown }).error;
    const opened = (scriptAttachmentId: string) => {
      try {
        cdpRouter.assertScriptTarget(validClaims().sessionId, scriptAttachmentId);
        return true;
      } catch {
        return false;
      }
    };
    try {
      for (const world of ["web", "extension", "becomes-extension-while-waking"] as const) {
        page.setMetadata("A page", "https://example.test/");
        if (world === "extension") page.setMetadata("My Extension Options", extensionPage);
        if (world === "becomes-extension-while-waking") {
          const wake = ledger.wake.bind(ledger);
          vi.spyOn(ledger, "wake").mockImplementation(async (id) => {
            const binding = await wake(id);
            page.setMetadata("My Extension Options", extensionPage);
            return binding;
          });
        }
        const hidden = world !== "web";
        // A connection: not listed, and resuming it answers as a tab that does not exist, with
        // no script attachment opened and no target named.
        const listed = await list(true);
        expect(JSON.stringify(listed).includes(surfaceId), world).toBe(world !== "extension");
        expect(JSON.stringify(listed)).not.toContain("chrome-extension:");
        const scriptAttachmentId = randomUUID();
        const resumed = await resume(surfaceId, true, scriptAttachmentId);
        if (hidden) {
          expect(resumed, world).toMatchObject({ type: "cdp.error" });
          expect((resumed as { error: unknown }).error, world).toEqual(absentError);
          expect(opened(scriptAttachmentId), world).toBe(false);
        } else {
          expect(resumed, world).toMatchObject({ type: "cdp.result" });
          expect(opened(scriptAttachmentId), world).toBe(true);
        }
        // Your own agent, not bound to a connection, as before.
        page.setMetadata("A page", world === "extension" ? extensionPage : "https://example.test/");
        expect(JSON.stringify(await list(false)).includes(surfaceId), world).toBe(true);
        expect(await resume(surfaceId, false), world).toMatchObject({ type: "cdp.result" });
        vi.restoreAllMocks();
      }
    } finally {
      await controller.close();
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  it("says nothing of a hidden tab's answer, its size included: it reads as a closed tab (rule 5)", async () => {
    const controller = createController(undefined, {}, validClaims({ tabRestoreVersion: 1 }));
    await controller.start();
    const surfaceId = ledger.snapshot()[0]!.id;
    // A budget smaller than any resume answer: over it, a page the connection may see fails
    // with the answer's size.
    const budget = { maxBytes: 64, maxDepth: 16, maxEntries: 256 };
    const resume = async (target: string) => {
      const requestId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId,
        connection: true,
        scriptAttachmentId: randomUUID(),
        replyBudget: budget,
        scriptEventBudget: budget,
        command: { method: browserHostMethods.resumeTab, parameters: { surfaceId: target } },
      } as BrowserClientMessage);
      return sink.messages.findLast(
        (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
      );
    };
    try {
      const absent = await resume(BrowserSurfaceIdSchema.parse(`tab_${"0".repeat(8)}`));
      expect(absent).toMatchObject({ type: "cdp.error", error: { code: "not_found" } });
      page.setMetadata("A page", "https://example.test/");
      expect(await resume(surfaceId)).toMatchObject({
        type: "cdp.error",
        error: {
          reason: "browser-reply-limit",
          message: expect.stringMatching(/^The command ran/u),
        },
      });
      // The tab becomes an extension's page while it wakes: the same answer as no tab at all.
      const wake = ledger.wake.bind(ledger);
      vi.spyOn(ledger, "wake").mockImplementation(async (id) => {
        const binding = await wake(id);
        page.setMetadata(
          "My Extension Options",
          `chrome-extension://${"a".repeat(32)}/options.html`,
        );
        return binding;
      });
      const hidden = await resume(surfaceId);
      expect((hidden as { error: unknown }).error).toEqual((absent as { error: unknown }).error);
    } finally {
      vi.restoreAllMocks();
      await controller.close();
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  it("fills nothing into a page on an extension's page for a connection (N1)", async () => {
    const controller = createController();
    await controller.start();
    const fill = vi.spyOn(HostSignIns.prototype, "fill").mockResolvedValue("filled");
    try {
      const attached = await cdpRouter.send(validClaims().sessionId, {
        method: "Target.attachToTarget",
        parameters: { targetId: await page.targetId(), flatten: true },
      });
      const sessionId = (attached as { sessionId: string }).sessionId;
      const loginRef = `lgn_${"a".repeat(32)}`;
      const fillLogin = async (session: string, connection: boolean) => {
        const requestId = randomUUID();
        await controller.handle({
          type: "cdp.command",
          requestId,
          command: {
            method: "Opensteer.fillLogin",
            sessionId: session,
            parameters: { loginRef, field: "password" },
          },
          ...(connection ? { connection: true } : {}),
        } as BrowserClientMessage);
        return sink.messages.findLast(
          (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
        );
      };
      page.setMetadata("Options", `chrome-extension://${"a".repeat(32)}/options.html`);
      const absent = await fillLogin("unknown", true);
      const hidden = await fillLogin(sessionId, true);
      expect(hidden).toMatchObject({ type: "cdp.error" });
      expect((hidden as { error: unknown }).error).toEqual((absent as { error: unknown }).error);
      expect(fill).not.toHaveBeenCalled();
      // Your own agent, not bound to a connection, as before.
      expect(await fillLogin(sessionId, false)).toMatchObject({
        type: "cdp.result",
        result: { status: "filled" },
      });
      expect(fill).toHaveBeenCalledOnce();
    } finally {
      fill.mockRestore();
      await controller.close();
      await ledger.close();
    }
  });

  it("reads a page's live address for a connection's fill and picture, not only the ledger's (P7)", async () => {
    const controller = createController();
    await controller.start();
    const fill = vi.spyOn(HostSignIns.prototype, "fill").mockResolvedValue("filled");
    try {
      const attached = await cdpRouter.send(validClaims().sessionId, {
        method: "Target.attachToTarget",
        parameters: { targetId: await page.targetId(), flatten: true },
        connection: true,
      });
      const sessionId = (attached as { sessionId: string }).sessionId;
      const send = async (command: Record<string, unknown>) => {
        const requestId = randomUUID();
        await controller.handle({
          type: "cdp.command",
          requestId,
          command,
          connection: true,
        } as BrowserClientMessage);
        return sink.messages.findLast(
          (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
        );
      };
      // The page is on an extension's address; the ledger has not heard yet.
      (page as unknown as { pageUrl: string }).pageUrl =
        `chrome-extension://${"a".repeat(32)}/options.html`;
      expect(ledger.toRecord(ledger.snapshot()[0]!.id)?.url).not.toContain("chrome-extension:");
      const loginRef = `lgn_${"a".repeat(32)}`;
      const filled = await send({
        method: "Opensteer.fillLogin",
        sessionId,
        parameters: { loginRef, field: "password" },
      });
      const absentFill = await send({
        method: "Opensteer.fillLogin",
        sessionId: "unknown",
        parameters: { loginRef, field: "password" },
      });
      expect((filled as { error: unknown }).error).toEqual(
        (absentFill as { error: unknown }).error,
      );
      expect(fill).not.toHaveBeenCalled();
      const picture = await send({ method: "Page.captureScreenshot", sessionId, parameters: {} });
      expect(picture).toMatchObject({
        type: "cdp.error",
        error: { code: "not_found", message: "The browser page closed." },
      });
    } finally {
      fill.mockRestore();
      await controller.close();
      await ledger.close();
    }
  });

  it("lists suspended tabs within a byte budget, resumes explicitly, and closes by their old target", async () => {
    const controller = createController(undefined, {}, validClaims({ tabRestoreVersion: 1 }));
    await controller.start();
    const id = ledger.snapshot()[0]!.id;
    const targetId = await page.targetId();
    const create = vi.spyOn(context, "createPage");
    const command = async (method: string, parameters: Record<string, unknown> = {}) => {
      const requestId = randomUUID();
      await controller.handle({ type: "cdp.command", requestId, command: { method, parameters } });
      return sink.messages.findLast(
        (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
      );
    };
    try {
      const live = ledger.snapshot();
      const updates = sink.messages.filter((message) => message.type === "browser.tabs").length;
      expect(await command(browserHostMethods.resumeTab, { surfaceId: id })).toMatchObject({
        type: "cdp.result",
        result: {
          surfaceId: id,
          targetId,
          reloaded: false,
          dialog: null,
          userActivity: null,
          pageResize: null,
        },
      });
      expect(ledger.snapshot()).toEqual(live);
      expect(sink.messages.filter((message) => message.type === "browser.tabs")).toHaveLength(
        updates,
      );
      expect(create).not.toHaveBeenCalled();
      await ledger.sleep(id, () => null);
      expect(await command("Target.attachToTarget", { targetId, flatten: true })).toMatchObject({
        type: "cdp.error",
        error: { reason: "target-suspended" },
      });
      expect(await command(browserHostMethods.listTabs)).toMatchObject({
        type: "cdp.result",
        result: { tabs: [{ surfaceId: id, targetId: null, state: "suspended" }], nextCursor: null },
      });
      // V4: this tab slept by closing, so its wake opened it again at its address, and says so.
      expect(await command(browserHostMethods.resumeTab, { surfaceId: id })).toMatchObject({
        type: "cdp.result",
        result: { surfaceId: id, targetId: expect.any(String), reloaded: true, reopened: true },
      });
      expect(create).toHaveBeenCalledTimes(1);
      expect(await command("Target.attachToTarget", { targetId, flatten: true })).toMatchObject({
        type: "cdp.error",
      });
      const liveTarget = ledger.binding(id)!.targetId;
      await ledger.sleep(id, () => null);
      expect(await command("Target.closeTarget", { targetId: liveTarget })).toMatchObject({
        type: "cdp.result",
        result: { success: true },
      });
      expect(ledger.snapshot()).toEqual([]);
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      await controller.close();
      await ledger.close();
    }
  });
  it("refuses an existing attachment as suspended, invalidates it after wake, and forgets closed tabs", async () => {
    const controller = createController(undefined, {}, validClaims({ tabRestoreVersion: 1 }));
    await controller.start();
    const id = ledger.snapshot()[0]!.id;
    const command = async (
      method: string,
      parameters: Record<string, unknown> = {},
      sessionId?: string,
    ) => {
      const requestId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId,
        command: { method, parameters, ...(sessionId ? { sessionId } : {}) },
      });
      return sink.messages.findLast(
        (m) => (m.type === "cdp.result" || m.type === "cdp.error") && m.requestId === requestId,
      );
    };
    try {
      const attached = await command("Target.attachToTarget", {
        targetId: await page.targetId(),
        flatten: true,
      });
      if (attached?.type !== "cdp.result") throw new Error("Missing attachment");
      const sessionId = (attached.result as { sessionId: string }).sessionId;
      expect(await ledger.sleep(id, () => null)).toBe(true);
      expect(await command("Runtime.evaluate", { expression: "true" }, sessionId)).toMatchObject({
        type: "cdp.error",
        error: { reason: "target-suspended" },
      });
      await ledger.wake(id);
      expect(await command("Target.getTargets")).toMatchObject({
        type: "cdp.result",
        result: { rootSurfaceId: id, rootTargetId: ledger.binding(id)!.targetId },
      });
      expect(await command("Runtime.evaluate", { expression: "true" }, sessionId)).toMatchObject({
        type: "cdp.error",
        error: { code: "not_found" },
      });
      await ledger.closeSurface(id);
      expect(await command("Runtime.evaluate", { expression: "true" }, sessionId)).toMatchObject({
        type: "cdp.error",
        error: { code: "not_found" },
      });
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it("holds an agent command's lease and protects a subscribed viewer without marking person use", async () => {
    const controller = createController();
    await controller.start();
    const id = ledger.snapshot()[0]!.id;
    const record = [...ledger.policyRecords()][0]!;
    record.origin = "agent";
    record.personUsed = false;
    const requestId = randomUUID();
    await controller.handle({
      type: "cdp.command",
      requestId,
      command: {
        method: "Target.attachToTarget",
        parameters: { targetId: await page.targetId(), flatten: true },
      },
    });
    const attached = sink.messages.findLast(
      (m) => m.type === "cdp.result" && m.requestId === requestId,
    );
    if (attached?.type !== "cdp.result") throw new Error("Missing agent attach");
    const sessionId = (attached.result as { sessionId: string }).sessionId;
    const held = gate({ label: "agent script", deadlineMs: 2000 });
    page.cdpSession.responses.set("Runtime.evaluate", async () => {
      await held.enter();
      return { result: { value: true } };
    });
    let command: Promise<void> | undefined;
    try {
      command = controller.handle({
        type: "cdp.command",
        requestId: randomUUID(),
        command: {
          method: "Runtime.evaluate",
          sessionId,
          parameters: { expression: "await userClick()", awaitPromise: true },
        },
      });
      await held.entered;
      expect(await ledger.sleep(id, () => null)).toBe(false);
      held.release();
      await command;
      await controller.handle({ type: "stream.subscribe", surfaceId: id });
      expect(controller.sleepProtection(id)).toBe("viewer");
      expect(record.personUsed).toBe(false);
      await controller.handle({ type: "stream.unsubscribe", surfaceId: id });
      expect(controller.sleepProtection(id)).toBeNull();
      // A subscription that names no page follows none, so it keeps none awake.
      await controller.handle({ type: "stream.subscribe" });
      expect(controller.sleepProtection(id)).toBeNull();
    } finally {
      held.release();
      await command;
      await controller.close();
      await ledger.close();
    }
  });
  it("pages long tab addresses at 64 KiB including the result envelope", async () => {
    const controller = createController();
    await controller.start();
    try {
      for (let i = 0; i < 8; i++) {
        const opened = await ledger.openSurface();
        const held = ledger.binding(opened.id)!;
        (held.page as FakePage).navigate(
          `https://long.test/${"a".repeat(15_000)}?${i}`,
          `Long ${i}`,
        );
      }
      const listed: unknown[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const requestId = randomUUID();
        await controller.handle({
          type: "cdp.command",
          requestId,
          command: {
            method: browserHostMethods.listTabs,
            parameters: cursor === undefined ? {} : { cursor },
          },
        });
        const response = sink.messages.findLast(
          (m) => m.type === "cdp.result" && m.requestId === requestId,
        );
        expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(64 * 1024);
        if (response?.type !== "cdp.result") throw new Error("Missing tab-list result");
        const result = BrowserListTabsResultSchema.parse(response.result);
        listed.push(...result.tabs);
        cursor = result.nextCursor ?? undefined;
        pages++;
      } while (cursor !== undefined && pages < 10);
      expect(listed).toHaveLength(9);
      expect(pages).toBeGreaterThan(1);
    } finally {
      await controller.close();
      await ledger.close();
    }
  });
  it("lists one oversized record alone without losing its full address", async () => {
    const controller = createController();
    const url = `https://large.test/${"a".repeat(15_000)}`;
    page.navigate(url, "Large record");
    await controller.start();
    page.cdpSession.emit("Page.javascriptDialogOpening", {
      type: "alert",
      message: "\u0000".repeat(10_000),
    });
    try {
      const requestId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId,
        command: { method: browserHostMethods.listTabs },
      });
      const response = sink.messages.findLast(
        (m) => m.type === "cdp.result" && m.requestId === requestId,
      );
      expect(response).toMatchObject({ result: { tabs: [{ url }], nextCursor: null } });
      expect(Buffer.byteLength(JSON.stringify(response))).toBeGreaterThan(64 * 1024);
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(432 * 1024);
    } finally {
      await controller.close();
      await ledger.close();
    }
  });
  it("keeps sleeping siblings when the last live tab closes", async () => {
    const controller = createController(undefined, {}, validClaims({ tabRestoreVersion: 1 }));
    await controller.start();
    const sleeping = ledger.snapshot()[0]!.id;
    try {
      await ledger.sleep(sleeping, () => null);
      const live = await ledger.openSurface();
      const requestId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId,
        command: {
          method: browserHostMethods.closeTab,
          parameters: { surfaceId: live.id, inventoryRevision: ledger.inventoryRevision },
        },
      });
      expect(
        sink.messages.findLast((m) => m.type === "cdp.result" && m.requestId === requestId),
      ).toMatchObject({ result: { outcome: "tab-closed" } });
      expect(ledger.snapshot()).toMatchObject([{ id: sleeping, state: "suspended" }]);
      expect(ledger.sealed).toBe(false);
    } finally {
      await controller.close();
      await ledger.close();
    }
  });
  it("holds a dialog until its snapshot commits", async () => {
    const held = gate({ label: "initial tab rows", deadlineMs: 2000 });
    const controller = createController();
    sink.sendServerImplementation = async (message) => {
      if (message.type === "browser.tabs" && message.stream.op === "rows") await held.enter();
    };
    try {
      const starting = controller.start();
      await held.entered;
      page.cdpSession.emit("Page.javascriptDialogOpening", {
        type: "alert",
        message: "First script",
        url: "https://example.test/",
      });
      await flushMicrotasks();
      expect(sink.messages.filter((message) => message.type === "browser.dialog.changed")).toEqual(
        [],
      );
      held.release();
      await starting;
      const endAt = sink.messages.findIndex(
        (message) => message.type === "browser.tabs" && message.stream.op === "end",
      );
      const dialogAt = sink.messages.findIndex(
        (message) => message.type === "browser.dialog.changed",
      );
      expect(endAt).toBeGreaterThan(-1);
      expect(dialogAt).toBeGreaterThan(endAt);
    } finally {
      held.release();
      await controller.close();
      await ledger.close();
    }
  });
  it.each(["agent", "person"] as const)(
    "credits the person only for a page they opened: %s",
    async (creationOrigin) => {
      const claims = validClaims();
      const url = "https://example.test/opened";
      const controller = new BrowserController({
        cdpRouter,
        claims,
        files,
        ledger,
        replaceSiteCookies,
        platform: "darwin",
        signIns: noSignIns(),
        sink,
        verifyOpenAuthority: async () => ({
          ...claims,
          creationOrigin,
          initialNavigation: { operationKey: `open-${creationOrigin}`, url },
        }),
      });
      try {
        await controller.start();
        const requestId = randomUUID();
        await controller.handle({
          type: "cdp.command",
          requestId,
          command: {
            method: browserHostMethods.openTab,
            parameters: {
              idempotencyKey: `open-${creationOrigin}`,
              operationAuthority: "signed",
              url,
            },
          },
        });
        const result = sink.messages.find(
          (message) => message.type === "cdp.result" && message.requestId === requestId,
        );
        const tabId = (result as { result: { tabId: string } } | undefined)?.result.tabId;
        const record = [...ledger.policyRecords()].find((entry) => entry.id === tabId);
        expect(record).toMatchObject({
          origin: creationOrigin,
          personUsed: creationOrigin === "person",
        });
        expect(record?.userActivity?.kind).toBe(
          creationOrigin === "person" ? "navigation" : undefined,
        );
      } finally {
        await controller.close();
        await ledger.close();
      }
    },
  );
  it("commits a tab before its open result and its removal before its close result", async () => {
    [...ledger.policyRecords()][0]!.favicon = "data:image/png;base64,AAAA";
    const controller = createController();
    const receiver = new KeyedStreamReceiver<BrowserTabRecord, BrowserTabStreamMeta>();
    try {
      await controller.start();
      const requestId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId,
        command: {
          method: browserHostMethods.openTab,
          parameters: { idempotencyKey: "ordered-open" },
        },
      });
      let opened: string | undefined;
      for (const message of sink.messages) {
        if (message.type === "browser.tabs") receiver.apply(message.stream);
        if (message.type === "cdp.result" && message.requestId === requestId) {
          opened = (message.result as { tabId: string }).tabId;
          expect(receiver.rows.has(opened), "Open answered before its tab committed.").toBe(true);
        }
      }
      expect(opened).toBeDefined();
      const start = sink.messages.length;
      const closeId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId: closeId,
        command: {
          method: browserHostMethods.closeTab,
          parameters: { surfaceId: opened, inventoryRevision: ledger.inventoryRevision },
        },
      });
      for (const message of sink.messages.slice(start)) {
        if (message.type === "browser.tabs") receiver.apply(message.stream);
        if (message.type === "cdp.result" && message.requestId === closeId)
          expect(receiver.rows.has(opened!)).toBe(false);
      }
      await controller.handle({
        type: "cdp.command",
        requestId: randomUUID(),
        command: {
          method: browserHostMethods.closeTab,
          parameters: {
            surfaceId: ledger.snapshot()[0]!.id,
            inventoryRevision: ledger.inventoryRevision,
          },
        },
      });
      expect((controller as unknown as { tabIcons: Map<string, string> }).tabIcons.size).toBe(0);
    } finally {
      await controller.close();
      await ledger.close();
    }
  });
  it.each([false, true])(
    "visits tabs linearly for snapshots and only the changed tab for updates (icon: %s)",
    async (withIcon) => {
      const controller = createController();
      for (let index = 1; index < 12; index++) await ledger.openSurface({ activate: false });
      await flushMicrotasks();
      if (withIcon)
        for (const record of ledger.policyRecords()) record.favicon = "data:image/png;base64,AAAA";
      const id = ledger.snapshot()[0]!.id;
      const records = (ledger as unknown as { records: Map<string, unknown> }).records;
      const values = records.values.bind(records);
      let visits = 0;
      vi.spyOn(records, "values").mockImplementation(function* (): Generator<unknown, undefined> {
        for (const record of values()) {
          visits++;
          yield record;
        }
      });
      try {
        await controller.start();
        expect
          .soft(visits, "Initial publication revisited the tab collection per row.")
          .toBeLessThanOrEqual(12 * 4);
        visits = 0;
        const nextSink = new FakeSink();
        await controller.reattach(nextSink);
        expect
          .soft(visits, "Reattachment revisited the tab collection per row.")
          .toBeLessThanOrEqual(12 * 4);
        visits = 0;
        page.setMetadata("Changed title", page.url());
        await flushMicrotasks();
        expect(ledger.toRecord(id)?.title).toBe("Changed title");
        expect(visits, "Updating one tab iterated other tabs.").toBe(0);
        visits = 0;
        const requestId = randomUUID();
        await controller.handle({
          type: "cdp.command",
          requestId,
          command: { method: "Target.getTargets" },
        });
        const result = nextSink.messages.findLast(
          (message) => message.type === "cdp.result" && message.requestId === requestId,
        );
        expect(result).toMatchObject({ result: { targetInfos: expect.any(Array) } });
        expect(visits, "Target metadata revisited the tab collection per row.").toBeLessThanOrEqual(
          12 * 4,
        );
      } finally {
        await controller.close();
        await ledger.closeOwnedPages();
        await ledger.close();
      }
    },
  );

  it("sends a content keyed icon before its row once on each connection", async () => {
    const favicon = "data:image/png;base64,AAAA";
    const record = [...ledger.policyRecords()][0]!;
    record.favicon = favicon;
    const controller = createController();
    try {
      await controller.start();
      const iconAt = sink.messages.findIndex((message) => message.type === "browser.tab.icon");
      const rowAt = sink.messages.findIndex(
        (message) => message.type === "browser.tabs" && message.stream.op === "rows",
      );
      expect(iconAt).toBeGreaterThan(-1);
      expect(iconAt).toBeLessThan(rowAt);
      page.setMetadata("New title", "https://example.test/");
      await controller.handle({ type: "tabs.resync" });
      expect(sink.messages.filter((message) => message.type === "browser.tab.icon")).toHaveLength(
        1,
      );
      const next = new FakeSink();
      await controller.reattach(next);
      expect(next.messages.filter((message) => message.type === "browser.tab.icon")).toHaveLength(
        1,
      );
      expect(
        next.messages.findIndex((message) => message.type === "browser.tab.icon"),
      ).toBeLessThan(
        next.messages.findIndex(
          (message) => message.type === "browser.tabs" && message.stream.op === "rows",
        ),
      );
    } finally {
      await controller.close();
      await ledger.close();
    }
  });
  it.each([false, true])(
    "releases replaced and closed icon payloads while retaining in-flight row icons (retry=%s)",
    async (failSend) => {
      const record = [...ledger.policyRecords()][0]!;
      record.favicon = "data:image/png;base64,AAAA";
      const controller = createController();
      const { tabIcons } = controller as unknown as { tabIcons: Map<string, string> };
      const blocked = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      try {
        await controller.start();
        sink.sendServerImplementation = async (message) => {
          if (message.type === "browser.tab.icon" && message.favicon.endsWith("AAAB")) {
            blocked.resolve();
            await release.promise;
            if (failSend) throw new Error("Icon transport interrupted");
          }
        };
        record.favicon = "data:image/png;base64,AAAB";
        page.setMetadata("Second", "https://example.test/");
        const sending = controller.handle({ type: "tabs.resync" });
        await withTimeout(blocked.promise, 1000, {
          timeoutError: () => new Error("Icon never sent"),
        });
        record.favicon = "data:image/png;base64,AAAC";
        page.setMetadata("Third", "https://example.test/");
        await flushMicrotasks();
        expect([...tabIcons.values()].sort()).toEqual([
          "data:image/png;base64,AAAB",
          "data:image/png;base64,AAAC",
        ]);
        release.resolve();
        if (failSend) {
          await expect(sending).rejects.toThrow("Icon transport interrupted");
          expect([...tabIcons.values()].sort()).toEqual([
            "data:image/png;base64,AAAB",
            "data:image/png;base64,AAAC",
          ]);
          sink.sendServerImplementation = null;
          await controller.handle({ type: "tabs.resync" });
        } else await sending;
        expect([...tabIcons.values()]).toEqual(["data:image/png;base64,AAAC"]);
        await page.close();
        await controller.handle({ type: "tabs.resync" });
        expect(tabIcons.size).toBe(0);
      } finally {
        release.resolve();
        await controller.close();
        await ledger.close();
      }
    },
  );
  it("does not remove durable tabs when the browser tears down", async () => {
    const controller = createController();
    try {
      await controller.start();
      context.connected = false;
      await page.close();
      await controller.handle({ type: "tabs.resync" });
      const receiver = new KeyedStreamReceiver<BrowserTabRecord, BrowserTabStreamMeta>();
      for (const message of sink.messages)
        if (message.type === "browser.tabs") receiver.apply(message.stream);
      expect(receiver.rows.size).toBe(1);
      expect(
        sink.messages.some(
          (message) =>
            message.type === "browser.tabs" &&
            message.stream.op === "change" &&
            message.stream.remove?.length,
        ),
      ).toBe(false);
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it("queries cursor hints outside the mutation lane and fences canceled observations", async () => {
    const controller = createController();
    await controller.start();
    await controller.handle({ type: "stream.subscribe" });
    const surface = ledger.active()!.surface;
    const producerId = "00000000-0000-4000-8000-000000000001";
    page.cdpSession.responses.set("Page.getFrameTree", { frameTree: { frame: { id: "root" } } });
    page.cdpSession.responses.set("Page.createIsolatedWorld", { executionContextId: 77 });
    const query = Promise.withResolvers<unknown>();
    page.cdpSession.responses.set(
      "Runtime.evaluate",
      (parameters: Record<string, unknown> | undefined) =>
        parameters?.contextId === 77 ? query.promise : {},
    );
    vi.useFakeTimers();
    try {
      await controller.handle({
        type: "input.pointer",
        action: "move",
        button: "none",
        surfaceId: surface.id,
        x: 0.5,
        y: 0.5,
        viewportWidth: 1280,
        viewportHeight: 720,
        modifiers: [],
        geometryRevision: surface.geometryRevision,
        producerId,
        cursorSequence: 1,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        page.cdpSession.sent.some(
          (command) =>
            command.method === "Runtime.evaluate" && command.parameters?.contextId === 77,
        ),
      ).toBe(true);
      await controller.handle({
        type: "input.key",
        action: "down",
        code: "KeyA",
        key: "a",
        modifiers: [],
        surfaceId: surface.id,
        producerId,
      });
      expect(
        page.cdpSession.sent.some((command) => command.method === "Input.dispatchKeyEvent"),
      ).toBe(true);
      const afterKeyboard = sink.messages.length;
      await controller.handle({ type: "cursor.reset", surfaceId: surface.id, producerId });
      query.resolve({ result: { value: "text" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        sink.messages.slice(afterKeyboard).filter((message) => message.type === "browser.cursor"),
      ).toEqual([
        expect.objectContaining({
          cursor: "default",
          consumerToken: producerId,
          cursorSequence: 1,
          documentId: surface.documentId,
          captureRevision: 0,
        }),
      ]);
    } finally {
      query.resolve({});
      vi.useRealTimers();
      await controller.close();
      await ledger.close();
    }
  });

  it.each([false, true])(
    "records the initial page without waiting for commit (history=%s)",
    async (history) => {
      const navigate = vi.spyOn(ledger, "navigate");
      const held = gate({ label: "initial navigation commit", deadlineMs: 2000 });
      page.cdpSession.responses.set("Page.navigate", () => held.enter());
      const controller = new BrowserController({
        cdpRouter,
        claims: {
          ...validClaims(),
          ...(history ? { navigationAttributionVersion: 1 as const } : {}),
        },
        files,
        ledger,
        replaceSiteCookies,
        signIns: noSignIns(),
        sink,
      });
      try {
        await controller.start();
        const navigation = {
          operationKey: "initial-open",
          url: "https://next.test/",
          ...(history ? { navigationId: "88888888-8888-4888-8888-888888888888" } : {}),
        };
        const result = controller.startInitialNavigation(page, navigation);
        await held.entered;
        if (history)
          expect(navigate).toHaveBeenCalledExactlyOnceWith(
            result.surfaceId,
            navigation.url,
            navigation.navigationId,
          );
        expect(result).toMatchObject({ operationKey: "initial-open", navigation: "submitted" });
        expect(controller.startInitialNavigation(page, navigation)).toEqual(result);
        expect(
          page.cdpSession.sent.filter((command) => command.method === "Page.navigate"),
        ).toHaveLength(1);
        expect(() =>
          controller.startInitialNavigation(page, { ...navigation, url: "https://other.test/" }),
        ).toThrow(/Idempotency/);
      } finally {
        held.release();
        await controller.close();
        await ledger.close();
      }
    },
  );

  it("closes a page that arrives after its additional-open budget expires", async () => {
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<import("./backend.js").BrowserPage>();
    vi.spyOn(context, "createPage").mockImplementationOnce(() => {
      entered.resolve();
      return release.promise;
    });
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims(),
      files,
      ledger,
      replaceSiteCookies,
      signIns: noSignIns(),
      sink,
    });
    await controller.start();
    vi.useFakeTimers();
    try {
      const requestId = globalThis.crypto.randomUUID();
      const opening = controller.handle({
        type: "cdp.command",
        requestId,
        command: {
          method: browserHostMethods.openTab,
          parameters: { idempotencyKey: "hung-additional" },
        },
      });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(18_000);
      await opening;
      expect(sink.messages).toContainEqual(
        expect.objectContaining({ type: "cdp.error", requestId }),
      );
      const late = new FakePage();
      release.resolve(late);
      await vi.advanceTimersByTimeAsync(0);
      expect(late.closeCount).toBe(1);
      expect(ledger.snapshot()).toHaveLength(1);
    } finally {
      release.resolve(new FakePage());
      vi.useRealTimers();
      await controller.close();
      await ledger.close();
    }
  });
  it.each([
    ["initial", "reply"],
    ["initial", "rejection"],
    ["additional", "reply"],
    ["additional", "rejection"],
  ] as const)("publishes %s navigation failures in page state (%s)", async (kind, failure) => {
    const fail = (page: FakePage) =>
      page.cdpSession.responses.set(
        "Page.navigate",
        failure === "reply"
          ? { errorText: "net::ERR_NAME_NOT_RESOLVED" }
          : () => Promise.reject(new Error("Navigation transport failed")),
      );
    fail(page);
    const createPage = context.createPage.bind(context);
    vi.spyOn(context, "createPage").mockImplementation(async () => {
      const page = await createPage();
      fail(page as FakePage);
      return page;
    });
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims(),
      files,
      ledger,
      replaceSiteCookies,
      signIns: noSignIns(),
      sink,
    });
    try {
      await controller.start();
      let id: string;
      if (kind === "initial")
        id = controller.startInitialNavigation(page, {
          operationKey: "failed-nav",
          url: "https://missing.test/",
        }).surfaceId;
      else {
        await controller.handle({
          type: "cdp.command",
          requestId: globalThis.crypto.randomUUID(),
          command: {
            method: browserHostMethods.openTab,
            parameters: { idempotencyKey: "failed-nav", url: "https://missing.test/" },
          },
        });
        id = ledger.snapshot().find((surface) => surface.id !== ledger.snapshot()[0]?.id)!.id;
      }
      await vi.waitFor(
        () =>
          expect(ledger.snapshot().find((surface) => surface.id === id)).toMatchObject({
            navigationFailed: true,
          }),
        { timeout: 1000 },
      );
      await vi.waitFor(
        () =>
          expect(
            sink.messages.some(
              (message) =>
                message.type === "browser.tabs" &&
                message.stream.op === "change" &&
                [...(message.stream.add ?? []), ...(message.stream.update ?? [])].some(
                  (surface) => surface.id === id && surface.navigationFailed,
                ),
            ),
          ).toBe(true),
        { timeout: 1000 },
      );
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it("attributes only viewer input that reaches the page", async () => {
    const passkeys = new HostRelayAuthenticator(() => undefined);
    const record = vi.spyOn(passkeys, "record");
    const controller = new BrowserController({
      passkeys,
      cdpRouter,
      claims: validClaims(),
      files,
      ledger,
      replaceSiteCookies,
      signIns: noSignIns(),
      sink,
    });
    await controller.start();
    const surfaceId = activeSurfaceId();
    const token = "00000000-0000-4000-8000-000000000006";
    try {
      await controller.handle({
        type: "input.pointer",
        surfaceId,
        action: "down",
        button: "none",
        x: 0.5,
        y: 0.5,
        viewportWidth: 1280,
        viewportHeight: 720,
        producerId: token,
      });
      expect(record).not.toHaveBeenCalled();
      await controller.handle({
        type: "input.key",
        surfaceId,
        action: "down",
        code: "Enter",
        key: "Enter",
        modifiers: [],
        producerId: token,
      });
      expect(record).toHaveBeenCalledExactlyOnceWith(await page.targetId(), { person: token });
    } finally {
      await controller.close();
      await ledger.close();
      passkeys.close();
    }
  });

  it("attributes agent script and page changes to the agent, but not observation", async () => {
    const passkeys = new HostRelayAuthenticator(() => undefined);
    const record = vi.spyOn(passkeys, "record");
    const controller = new BrowserController({
      passkeys,
      cdpRouter,
      claims: validClaims(),
      files,
      ledger,
      replaceSiteCookies,
      signIns: noSignIns(),
      sink,
    });
    await controller.start();
    const targetId = await page.targetId();
    try {
      const attached = await cdpRouter.send(validClaims().sessionId, {
        method: "Target.attachToTarget",
        parameters: { targetId, flatten: true },
      });
      const sessionId = (attached as { sessionId: string }).sessionId;
      const agent = (method: string, parameters: Record<string, unknown> = {}) =>
        controller.handle({
          type: "cdp.command",
          requestId: globalThis.crypto.randomUUID(),
          command: { method, sessionId, parameters },
        });
      await agent("DOM.getDocument");
      expect(record).not.toHaveBeenCalled();
      // Either can let page script call navigator.credentials within a person's input window.
      await agent("Runtime.evaluate", { expression: "1" });
      await agent("Emulation.setDeviceMetricsOverride", {
        width: 800,
        height: 600,
        deviceScaleFactor: 1,
        mobile: false,
      });
      expect(record.mock.calls).toEqual([
        [targetId, "agent"],
        [targetId, "agent"],
      ]);
    } finally {
      await controller.close();
      await ledger.close();
      passkeys.close();
    }
  });

  it.each(["text", "composition", "paste"] as const)(
    "attributes %s before a ceremony inside its dispatch, including another viewer",
    async (kind) => {
      const cdp = page.cdpSession;
      cdp.responses.set("Page.getFrameTree", { frameTree: { frame: { id: "main" } } });
      cdp.responses.set("Page.addScriptToEvaluateOnNewDocument", { identifier: "observer" });
      const causes: unknown[] = [];
      const passkeys = new HostRelayAuthenticator(() => ({
        sessionId: "session",
        surfaceId: activeSurfaceId(),
        send: (message) => {
          if (message.type === "passkey.ceremony") {
            causes.push(message.cause);
            passkeys.result("session", {
              type: "passkey.result",
              ceremonyId: message.ceremonyId,
              outcome: { kind: "refused", error: "NotAllowedError" },
            });
          }
        },
      }));
      const controller = new BrowserController({
        passkeys,
        cdpRouter,
        claims: validClaims({ editingVersion: 2, clipboard: false }),
        files,
        ledger,
        replaceSiteCookies,
        signIns: noSignIns(),
        sink,
      });
      await controller.start();
      try {
        await flushMicrotasks();
        const world = cdp.sent.find(
          (entry) =>
            entry.method === "Runtime.addBinding" &&
            String(entry.parameters?.executionContextName).startsWith("opensteer-editing-"),
        )!.parameters!;
        cdp.emit("Runtime.executionContextCreated", {
          context: {
            id: 7,
            uniqueId: crypto.randomUUID(),
            name: world.executionContextName,
            origin: "https://example.test",
            auxData: { frameId: "main", isDefault: false },
          },
        });
        cdp.emit("Runtime.bindingCalled", {
          name: world.name,
          executionContextId: 7,
          payload: JSON.stringify({
            fieldId: "field",
            field: { kind: "text", multiline: false, sensitive: false },
            caret: null,
          }),
        });
        await flushMicrotasks();
        const token = "00000000-0000-4000-8000-000000000006";
        const other = "00000000-0000-4000-8000-000000000007";
        const targetId = await page.targetId();
        cdp.responses.set("Runtime.evaluate", { result: { value: { ok: true } } });
        const ceremony = () => {
          void passkeys.ceremony({
            op: "get",
            options: PublicKeyCredentialRequestOptionsJSONSchema.parse({ challenge: "AQID" }),
            targetId,
            documentId: "document",
            deadline: Date.now() + 1000,
            origin: "https://example.test",
            rpId: "example.test",
            clientDataJSON: serializeClientData({
              type: "webauthn.get",
              challenge: "AQID",
              origin: "https://example.test",
            }),
            signal: new AbortController().signal,
          });
          return {};
        };
        cdp.responses.set("Input.insertText", ceremony);
        cdp.responses.set("Input.imeSetComposition", ceremony);
        const send = async () => {
          const context = sink.messages
            .filter((message) => message.type === "browser.editing")
            .at(-1);
          if (context?.type !== "browser.editing") throw new Error("Missing editing context");
          const edit = { contextId: context.context.contextId, text: "x", before: "", after: "" };
          await controller.handle(
            kind === "paste"
              ? {
                  type: "clipboard.paste",
                  surfaceId: activeSurfaceId(),
                  text: "x",
                  producerId: token,
                  contextId: edit.contextId,
                }
              : kind === "text"
                ? { type: "input.text", surfaceId: activeSurfaceId(), edit, producerId: token }
                : {
                    type: "input.compose",
                    surfaceId: activeSurfaceId(),
                    composition: { ...edit, selectionStart: 1, selectionEnd: 1 },
                    producerId: token,
                  },
          );
        };
        await send();
        expect(causes).toEqual([{ person: token }]);
        passkeys.forget(targetId);
        passkeys.record(targetId, { person: other });
        causes.length = 0;
        await send();
        expect(causes).toEqual(["unknown"]);
        if (kind !== "paste") {
          passkeys.forget(targetId);
          passkeys.record(targetId, { person: other });
          causes.length = 0;
          cdp.responses.set("Runtime.evaluate", {
            result: { value: { ok: false, reason: "selection-changed" } },
          });
          await send();
          expect(causes).toEqual([]);
          expect(passkeys.cause(targetId)).toEqual({ person: other });
        }
      } finally {
        await controller.close();
        await ledger.close();
        passkeys.close();
      }
    },
  );

  it.each(["c", "x"] as const)(
    "resolves v2 primary %s to Cocoa and publishes the selected text",
    async (key) => {
      const controller = new BrowserController({
        cdpRouter,
        claims: validClaims({ editingVersion: 2, clipboard: false }),
        files,
        ledger,
        replaceSiteCookies,
        platform: "darwin",
        signIns: noSignIns(),
        sink,
      });
      await controller.start();
      try {
        expect(sink.messages.find((message) => message.type === "browser.snapshot")).toMatchObject({
          editingVersion: 2,
          clipboard: false,
        });
        const surfaceId = activeSurfaceId();
        const context = sink.messages
          .filter((message) => message.type === "browser.editing")
          .at(-1);
        if (context?.type !== "browser.editing") throw new Error("Missing editing context");
        await controller.handle({
          type: "input.command",
          surfaceId,
          command: "selectAll",
          contextId: context.context.contextId,
        });
        expect(page.cdpSession.sent).toContainEqual(
          expect.objectContaining({
            method: "Input.dispatchKeyEvent",
            parameters: expect.objectContaining({ commands: ["selectAll"], modifiers: 4 }),
          }),
        );
        const consumerToken = crypto.randomUUID();
        page.cdpSession.responses.set("Runtime.evaluate", { result: { value: "selected" } });
        await controller.handle({
          type: "input.key",
          surfaceId,
          action: "down",
          key,
          code: key === "c" ? "KeyC" : "KeyX",
          modifiers: ["primary"],
          consumerToken,
        });
        expect(page.cdpSession.sent).toContainEqual(
          expect.objectContaining({
            method: "Input.dispatchKeyEvent",
            parameters: expect.objectContaining({
              commands: [key === "c" ? "copy" : "cut"],
              modifiers: 4,
            }),
          }),
        );
        expect(sink.messages).toContainEqual({
          type: "clipboard.data",
          surfaceId,
          text: "selected",
          consumerToken,
        });
        const before = page.cdpSession.sent.length;
        await controller.handle({
          type: "clipboard.copy",
          surfaceId,
          operationId: crypto.randomUUID(),
          contextId: crypto.randomUUID(),
        });
        expect(
          page.cdpSession.sent
            .slice(before)
            .some((entry) => entry.method === "Input.dispatchKeyEvent"),
        ).toBe(false);
        expect(sink.messages.at(-1)).toMatchObject({
          type: "browser.error",
          error: { code: "forbidden" },
        });
      } finally {
        await controller.close();
        await ledger.close();
      }
    },
  );
  it("observes read-only page clipboard writes on v2 clipboard-false sessions for left clicks and Enter/Space", async () => {
    let publishWrite:
      ((items: readonly { type: string; bytes: Uint8Array }[]) => Promise<void>) | null = null;
    let began = 0;
    let invalidated = 0;
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims({ editingVersion: 2, clipboard: false }),
      clipboardWrites: {
        begin: async (_page, _owner, publish) => {
          began++;
          publishWrite = publish;
          return {
            invalidate: () => {
              invalidated++;
            },
            finish: async () => undefined,
          };
        },
      },
      files,
      ledger,
      replaceSiteCookies,
      platform: "darwin",
      signIns: noSignIns(),
      sink,
    });
    await controller.start();
    try {
      const surfaceId = activeSurfaceId();
      const consumerToken = crypto.randomUUID();
      // Right-click and non-activation keys do not open a write-observation scope.
      await controller.handle({
        type: "input.pointer",
        surfaceId,
        action: "down",
        button: "right",
        x: 0.5,
        y: 0.5,
        viewportWidth: 800,
        viewportHeight: 600,
        consumerToken,
        producerId: consumerToken,
      });
      await controller.handle({
        type: "input.pointer",
        surfaceId,
        action: "up",
        button: "right",
        x: 0.5,
        y: 0.5,
        viewportWidth: 800,
        viewportHeight: 600,
        consumerToken,
        producerId: consumerToken,
      });
      await controller.handle({
        type: "input.key",
        surfaceId,
        action: "down",
        key: "a",
        code: "KeyA",
        modifiers: [],
        consumerToken,
        producerId: consumerToken,
      });
      expect(began).toBe(0);

      // Left click (down + up) opens a scope and publishes clipboard.written + clipboard.part to consumerToken.
      await controller.handle({
        type: "input.pointer",
        surfaceId,
        action: "down",
        button: "left",
        x: 0.5,
        y: 0.5,
        viewportWidth: 800,
        viewportHeight: 600,
        consumerToken,
        producerId: consumerToken,
      });
      await controller.handle({
        type: "input.pointer",
        surfaceId,
        action: "up",
        button: "left",
        x: 0.5,
        y: 0.5,
        viewportWidth: 800,
        viewportHeight: 600,
        consumerToken,
        producerId: consumerToken,
      });
      expect(began).toBe(1);
      await publishWrite!([{ type: "text/plain", bytes: new TextEncoder().encode("copied-link") }]);
      const written = sink.messages.find((message) => message.type === "clipboard.written");
      expect(written).toMatchObject({
        type: "clipboard.written",
        surfaceId,
        consumerToken,
        items: [{ type: "text/plain", size: 11 }],
      });
      if (written?.type !== "clipboard.written") throw new Error("Missing clipboard.written");
      expect(sink.messages).toContainEqual({
        type: "clipboard.part",
        consumerToken,
        part: {
          operationId: written.operationId,
          index: 0,
          data: Buffer.from("copied-link").toString("base64"),
        },
      });

      // Another producer's input invalidates the active scope so late writes are discarded.
      const beforeWrittenCount = sink.messages.filter(
        (message) => message.type === "clipboard.written",
      ).length;
      await controller.handle({
        type: "input.key",
        surfaceId,
        action: "down",
        key: "Enter",
        code: "Enter",
        modifiers: [],
        consumerToken,
        producerId: consumerToken,
      });
      expect(began).toBe(2);
      await controller.handle({
        type: "input.pointer",
        surfaceId,
        action: "move",
        button: "none",
        x: 0.6,
        y: 0.6,
        viewportWidth: 800,
        viewportHeight: 600,
        producerId: crypto.randomUUID(),
      });
      expect(invalidated).toBeGreaterThanOrEqual(1);
      await publishWrite!([{ type: "text/plain", bytes: new TextEncoder().encode("late-copy") }]);
      expect(sink.messages.filter((message) => message.type === "clipboard.written")).toHaveLength(
        beforeWrittenCount,
      );
    } finally {
      await controller.close();
      await ledger.close();
    }
  });
  it("settles each ownership-refused clipboard operation once with its consumer", async () => {
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims({ editingVersion: 1 }),
      files,
      ledger,
      replaceSiteCookies,
      signIns: noSignIns(),
      sink,
      clipboard: { open: async () => ({ close: async () => null }) },
    });
    await controller.start();
    try {
      const surfaceId = activeSurfaceId();
      await controller.handle({
        type: "input.key",
        surfaceId,
        action: "down",
        key: "a",
        code: "KeyA",
        modifiers: [],
        producerId: "00000000-0000-4000-8000-000000000001",
      });
      for (const type of ["clipboard.copy", "clipboard.cut", "clipboard.paste-data"] as const) {
        const operationId = crypto.randomUUID(),
          consumerToken = crypto.randomUUID();
        const identity = {
          surfaceId,
          operationId,
          consumerToken,
          producerId: "00000000-0000-4000-8000-000000000002",
        };
        const published = sink.messages.filter((m) => m.type === "browser.editing").at(-1);
        const contextId =
          published?.type === "browser.editing" ? published.context.contextId : crypto.randomUUID();
        await controller.handle(
          type === "clipboard.paste-data"
            ? { ...identity, type, items: [{ type: "text/plain", size: 1 }], contextId }
            : { ...identity, type, contextId },
        );
        expect(
          sink.messages.filter(
            (m) => m.type === "clipboard.result" && m.operationId === operationId,
          ),
        ).toEqual([
          { type: "clipboard.result", surfaceId, operationId, consumerToken, outcome: "refused" },
        ]);
      }
    } finally {
      await controller.close();
      await ledger.close();
    }
  });
  it("compiles baseline Cocoa editing chords on keydown only", async () => {
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims(),
      files,
      ledger,
      replaceSiteCookies,
      platform: "darwin",
      signIns: noSignIns(),
      sink,
    });
    await controller.start();
    try {
      const surfaceId = activeSurfaceId();
      const chords = [
        ["a", "KeyQ", ["meta"], "selectAll"],
        ["z", "KeyZ", ["meta"], "undo"],
        ["Z", "KeyZ", ["shift", "meta"], "redo"],
        ["ArrowLeft", "ArrowLeft", ["meta"], "moveToLeftEndOfLine"],
        ["Backspace", "Backspace", ["meta"], "deleteToBeginningOfLine"],
        ["a", "KeyA", ["control"], "moveToBeginningOfLine"],
        ["b", "KeyB", ["control"], "moveBackward"],
        ["f", "KeyF", ["control"], "moveForward"],
        ["p", "KeyP", ["control"], "moveUp"],
        ["n", "KeyN", ["control"], "moveDown"],
        ["h", "KeyH", ["control"], "deleteBackward"],
        ["d", "KeyD", ["control"], "deleteForward"],
        ["ArrowLeft", "ArrowLeft", ["shift"], "moveBackwardAndModifySelection"],
        ["ArrowRight", "ArrowRight", ["shift"], "moveForwardAndModifySelection"],
        ["Home", "Home", [], "moveToBeginningOfDocument"],
        ["End", "End", ["shift"], "moveToEndOfDocumentAndModifySelection"],
      ] as const;
      for (const [key, code, modifiers, command] of chords) {
        await controller.handle({
          type: "input.key",
          surfaceId,
          action: "down",
          key,
          code,
          modifiers: [...modifiers],
        });
        expect(commandsNamed("Input.dispatchKeyEvent", page).at(-1)?.parameters).toMatchObject({
          commands: [command],
        });
        await controller.handle({
          type: "input.key",
          surfaceId,
          action: "up",
          key,
          code,
          modifiers: [...modifiers],
        });
        expect(commandsNamed("Input.dispatchKeyEvent", page).at(-1)?.parameters).not.toHaveProperty(
          "commands",
        );
      }
    } finally {
      await controller.close();
      await ledger.close();
    }
  });
  it.each(["right", "control-click", "ContextMenu", "Shift+F10"] as const)(
    "attributes %s menus through release without reviving an earlier menu",
    async (trigger) => {
      const cdp = page.cdpSession;
      cdp.responses.set("Page.getFrameTree", { frameTree: { frame: { id: "main" } } });
      cdp.responses.set("Page.addScriptToEvaluateOnNewDocument", { identifier: "observer" });
      cdp.responses.set("DOM.getFrameOwner", () => {
        throw new Error("The root has no owner.");
      });
      const controller = new BrowserController({
        cdpRouter,
        claims: validClaims({ editingVersion: 1 }),
        files,
        ledger,
        replaceSiteCookies,
        platform: "darwin",
        signIns: noSignIns(),
        sink,
        clipboard: {
          machineClipboardShared: false,
          open: async () => ({ close: async () => null }),
        },
      });
      await controller.start();
      try {
        await flushMicrotasks();
        const world = cdp.sent.find(
          (entry) =>
            entry.method === "Runtime.addBinding" &&
            String(entry.parameters?.executionContextName).startsWith("opensteer-editing-"),
        )!.parameters!;
        cdp.emit("Runtime.executionContextCreated", {
          context: {
            id: 7,
            uniqueId: globalThis.crypto.randomUUID(),
            name: world.executionContextName,
            origin: "https://example.test",
            auxData: { frameId: "main", isDefault: false },
          },
        });
        const consumerToken = globalThis.crypto.randomUUID();
        const pointer =
          trigger === "right" || trigger === "control-click"
            ? {
                type: "input.pointer" as const,
                button: trigger === "right" ? ("right" as const) : ("left" as const),
                modifiers: trigger === "control-click" ? ["control" as const] : [],
                surfaceId: activeSurfaceId(),
                x: 0.2,
                y: 0.2,
                viewportWidth: 1280,
                viewportHeight: 720,
                consumerToken,
              }
            : {
                type: "input.key" as const,
                surfaceId: activeSurfaceId(),
                key: trigger === "ContextMenu" ? "ContextMenu" : "F10",
                code: trigger === "ContextMenu" ? "ContextMenu" : "F10",
                modifiers: trigger === "Shift+F10" ? ["shift" as const] : [],
                consumerToken,
              };
        await controller.handle({ ...pointer, action: "down" });
        const geometry = Promise.withResolvers<unknown>();
        cdp.responses.set("Page.getLayoutMetrics", () => geometry.promise);
        const menu = () =>
          cdp.emit("Runtime.bindingCalled", {
            name: world.name,
            executionContextId: 7,
            payload: JSON.stringify({
              kind: "menu",
              x: 20,
              y: 20,
              editable: true,
              selection: false,
            }),
          });
        menu();
        await controller.handle({ ...pointer, action: "up" });
        const key = {
          type: "input.key" as const,
          surfaceId: activeSurfaceId(),
          key: "Escape",
          code: "Escape",
          modifiers: [],
        };
        await controller.handle({ ...key, action: "down" });
        await controller.handle({ ...key, action: "up" });
        await controller.handle({ ...pointer, action: "down" });
        geometry.resolve({ visualViewport: { clientWidth: 1280, clientHeight: 720 } });
        await flushMicrotasks();
        expect(
          sink.messages.filter((message) => message.type === "browser.contextmenu"),
        ).toHaveLength(0);
        await controller.handle({ ...pointer, action: "up" });
        menu();
        await flushMicrotasks();
        expect(
          sink.messages.filter((message) => message.type === "browser.contextmenu"),
        ).toMatchObject([{ consumerToken }]);
      } finally {
        await controller.close();
        await ledger.close();
      }
    },
  );

  it("preserves context-menu consumer across same-viewer pointer moves and cursor queries, and clears on other input", async () => {
    const cdp = page.cdpSession;
    cdp.responses.set("Page.getFrameTree", { frameTree: { frame: { id: "main" } } });
    cdp.responses.set("Page.addScriptToEvaluateOnNewDocument", { identifier: "observer" });
    cdp.responses.set("Page.getLayoutMetrics", {
      visualViewport: { clientWidth: 1280, clientHeight: 720 },
    });
    cdp.responses.set("DOM.getFrameOwner", () => {
      throw new Error("The root has no owner.");
    });
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims({ editingVersion: 1 }),
      files,
      ledger,
      replaceSiteCookies,
      platform: "darwin",
      signIns: noSignIns(),
      sink,
      clipboard: {
        machineClipboardShared: false,
        open: async () => ({ close: async () => null }),
      },
    });
    await controller.start();
    try {
      await flushMicrotasks();
      const world = cdp.sent.find(
        (entry) =>
          entry.method === "Runtime.addBinding" &&
          String(entry.parameters?.executionContextName).startsWith("opensteer-editing-"),
      )!.parameters!;
      cdp.emit("Runtime.executionContextCreated", {
        context: {
          id: 9,
          uniqueId: globalThis.crypto.randomUUID(),
          name: world.executionContextName,
          origin: "https://example.test",
          auxData: { frameId: "main", isDefault: false },
        },
      });
      const viewerA = globalThis.crypto.randomUUID();
      const viewerB = globalThis.crypto.randomUUID();
      const surfaceId = activeSurfaceId();
      const emitMenu = () =>
        cdp.emit("Runtime.bindingCalled", {
          name: world.name,
          executionContextId: 9,
          payload: JSON.stringify({
            kind: "menu",
            x: 40,
            y: 40,
            editable: false,
            selection: false,
            linkUrl: "https://example.test/item",
          }),
        });

      // Right-click followed by a 1px pointer move and cursor query from the same viewer must still deliver the menu.
      await controller.handle({
        type: "input.pointer",
        action: "down",
        button: "right",
        surfaceId,
        x: 0.2,
        y: 0.2,
        viewportWidth: 1280,
        viewportHeight: 720,
        consumerToken: viewerA,
      });
      await controller.handle({
        type: "input.pointer",
        action: "move",
        button: "none",
        surfaceId,
        x: 0.201,
        y: 0.201,
        viewportWidth: 1280,
        viewportHeight: 720,
        consumerToken: viewerA,
      });
      await controller.handle({ type: "cursor.reset", surfaceId, producerId: viewerA });
      await controller.handle({
        type: "input.pointer",
        action: "up",
        button: "right",
        surfaceId,
        x: 0.201,
        y: 0.201,
        viewportWidth: 1280,
        viewportHeight: 720,
        consumerToken: viewerA,
      });
      emitMenu();
      await flushMicrotasks();
      expect(
        sink.messages.filter((message) => message.type === "browser.contextmenu"),
      ).toMatchObject([{ consumerToken: viewerA, linkUrl: "https://example.test/item" }]);

      // Once delivered, a stray second menu event without a new trigger is ignored.
      emitMenu();
      await flushMicrotasks();
      expect(
        sink.messages.filter((message) => message.type === "browser.contextmenu"),
      ).toHaveLength(1);

      // A move from a DIFFERENT viewer clears the pending consumer.
      await controller.handle({
        type: "input.pointer",
        action: "down",
        button: "right",
        surfaceId,
        x: 0.2,
        y: 0.2,
        viewportWidth: 1280,
        viewportHeight: 720,
        consumerToken: viewerA,
      });
      await controller.handle({
        type: "input.pointer",
        action: "move",
        button: "none",
        surfaceId,
        x: 0.3,
        y: 0.3,
        viewportWidth: 1280,
        viewportHeight: 720,
        consumerToken: viewerB,
      });
      emitMenu();
      await flushMicrotasks();
      expect(
        sink.messages.filter((message) => message.type === "browser.contextmenu"),
      ).toHaveLength(1);
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it.each([
    ["linux", false, ["meta"], 2],
    ["darwin", false, ["meta"], 4],
    ["linux", true, ["meta"], 2],
    ["linux", true, ["primary"], 2],
    ["darwin", true, ["primary"], 4],
    ["linux", true, ["primary", "meta"], 2 | 4],
    ["darwin", true, ["control"], 2],
  ] as const)(
    "maps %s pointer and wheel modifiers (editing=%s, modifiers=%j -> %d)",
    async (platform, editing, modifiers, expectedMask) => {
      const cdp = page.cdpSession;
      cdp.responses.set("Page.getFrameTree", { frameTree: { frame: { id: "main" } } });
      cdp.responses.set("Page.addScriptToEvaluateOnNewDocument", { identifier: "observer" });
      const controller = new BrowserController({
        cdpRouter,
        claims: editing ? validClaims({ editingVersion: 1 }) : validClaims(),
        files,
        ledger,
        replaceSiteCookies,
        platform,
        signIns: noSignIns(),
        sink,
        ...(editing
          ? {
              clipboard: {
                machineClipboardShared: false,
                open: async () => ({ close: async () => null }),
              },
            }
          : {}),
      });
      await controller.start();
      try {
        const surfaceId = activeSurfaceId();
        await controller.handle({
          type: "input.pointer",
          action: "down",
          button: "left",
          modifiers: [...modifiers],
          surfaceId,
          x: 0.2,
          y: 0.2,
          viewportWidth: 1280,
          viewportHeight: 720,
        });
        await controller.handle({
          type: "input.wheel",
          deltaX: 0,
          deltaY: 120,
          modifiers: [...modifiers],
          surfaceId,
          x: 0.2,
          y: 0.2,
          viewportWidth: 1280,
          viewportHeight: 720,
        });
        const pointerSent = commandsNamed("Input.dispatchMouseEvent", page);
        expect(pointerSent.at(-2)?.parameters).toMatchObject({
          type: "mousePressed",
          modifiers: expectedMask,
        });
        expect(pointerSent.at(-1)?.parameters).toMatchObject({
          type: "mouseWheel",
          modifiers: expectedMask,
        });
      } finally {
        await controller.close();
        await ledger.close();
      }
    },
  );

  it("normalizes the caret to the native crop and refreshes stationary fields on crop changes", async () => {
    const cdp = page.cdpSession;
    cdp.responses.set("Page.getFrameTree", { frameTree: { frame: { id: "main" } } });
    cdp.responses.set("Page.addScriptToEvaluateOnNewDocument", { identifier: "observer" });
    cdp.responses.set("DOM.getFrameOwner", () => {
      throw new Error("The root has no owner.");
    });
    let capture = { width: 640, height: 360, revision: 1, rasterScale: 1 };
    const listeners = new Set<() => void>();
    Object.defineProperty(page, "capture", {
      value: {
        read: () => capture,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims({ editingVersion: 1 }),
      files,
      ledger,
      replaceSiteCookies,
      signIns: noSignIns(),
      sink,
      clipboard: { open: async () => ({ close: async () => null }) },
    });
    await controller.start();
    try {
      await flushMicrotasks();
      const world = cdp.sent.find(
        (entry) =>
          entry.method === "Runtime.addBinding" &&
          String(entry.parameters?.executionContextName).startsWith("opensteer-editing-"),
      )!.parameters!;
      cdp.emit("Runtime.executionContextCreated", {
        context: {
          id: 7,
          uniqueId: globalThis.crypto.randomUUID(),
          name: world.executionContextName,
          origin: "https://example.test",
          auxData: { frameId: "main", isDefault: false },
        },
      });
      const publish = () =>
        cdp.emit("Runtime.bindingCalled", {
          name: world.name,
          executionContextId: 7,
          payload: JSON.stringify({
            fieldId: "field",
            field: { kind: "text", multiline: false, sensitive: false },
            caret: { x: 160, y: 90, height: 18 },
          }),
        });
      publish();
      await flushMicrotasks();
      const latest = () =>
        sink.messages.filter((message) => message.type === "browser.editing").at(-1);
      expect(latest()).toMatchObject({ context: { caret: { x: 0.25, y: 0.25, height: 0.05 } } });
      const before = cdp.sent.filter(
        (entry) => entry.parameters?.expression === "globalThis.editingOwner?.publish()",
      ).length;
      capture = { width: 320, height: 180, revision: 2, rasterScale: 1 };
      for (const listener of listeners) listener();
      expect(
        cdp.sent.filter(
          (entry) => entry.parameters?.expression === "globalThis.editingOwner?.publish()",
        ),
      ).toHaveLength(before + 1);
      publish();
      await flushMicrotasks();
      expect(latest()).toMatchObject({ context: { caret: { x: 0.5, y: 0.5, height: 0.1 } } });
    } finally {
      await controller.close();
      await ledger.close();
    }
    expect(listeners.size).toBe(0);
  });

  it("restores a durable URL beyond the public open limit only with a negotiated stable ID", async () => {
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims({ tabRestoreVersion: 1 }),
      files,
      ledger,
      replaceSiteCookies,
      platform: "darwin",
      signIns: noSignIns(),
      sink,
    });
    await controller.start();
    try {
      const url = `https://example.test/${"x".repeat(9000)}#/document/42`;
      expect(
        BrowserSessionTabOpenCommandSchema.safeParse({
          type: "browser.tab.open",
          sessionId: validClaims().sessionId,
          idempotencyKey: "public",
          url,
        }).success,
      ).toBe(false);
      const surfaceId = BrowserSurfaceIdSchema.parse("surface_durable-long");
      const requestId = globalThis.crypto.randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId,
        command: {
          method: browserHostMethods.openTab,
          parameters: { idempotencyKey: "restore:long", surfaceId, url },
        },
      });
      expect(
        sink.messages.find(
          (message) => message.type === "cdp.result" && message.requestId === requestId,
        ),
      ).toMatchObject({ result: { tabId: surfaceId } });
      expect(ledger.binding(surfaceId)?.page).toBeDefined();
      expect((ledger.binding(surfaceId)!.page as FakePage).cdpSession.sent).toContainEqual({
        method: "Page.navigate",
        parameters: { url },
      });
    } finally {
      await controller.close();
      await ledger.close();
    }
  });
  it("disposes a durable exact ID despite inventory churn and makes repeated disposal harmless", async () => {
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims({ tabRestoreVersion: 1 }),
      files,
      ledger,
      replaceSiteCookies,
      platform: "darwin",
      signIns: noSignIns(),
      sink,
    });
    await controller.start();
    try {
      const original = ledger.snapshot()[0]!;
      const staleRevision = ledger.inventoryRevision;
      await ledger.openSurface({ activate: false });
      for (let index = 0; index < 2; index++) {
        const requestId = globalThis.crypto.randomUUID();
        await controller.handle({
          type: "cdp.command",
          requestId,
          command: {
            method: browserHostMethods.closeTab,
            parameters: { surfaceId: original.id, inventoryRevision: staleRevision, durable: true },
          },
        });
        expect(
          sink.messages.find(
            (message) => message.type === "cdp.result" && message.requestId === requestId,
          ),
        ).toMatchObject({ result: { outcome: "tab-closed" } });
      }
      expect(page.closeCount).toBe(1);
      expect(ledger.snapshot().some((surface) => surface.id === original.id)).toBe(false);
      expect(ledger.snapshot()).toHaveLength(1);
    } finally {
      await controller.close();
      await ledger.close();
    }
  });
  it("authorizes for the session and intercepts page-bound login fills without Chromium dispatch", async () => {
    const controller = createController();
    await controller.start();
    const authorize = vi.spyOn(HostSignIns.prototype, "authorize");
    const fill = vi.spyOn(HostSignIns.prototype, "fill").mockResolvedValue("filled");
    try {
      await controller.handle({
        type: "login.authorize",
        operationId: "00000000-0000-4000-8000-000000000001",
        site: "https://example.com",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        requester: {
          deploymentId: "dep_00000000-0000-4000-8000-000000000001",
          deploymentName: "Test",
          threadTitle: "Test",
          reason: "Test",
        },
      });
      expect(authorize.mock.calls.at(-1)?.[0]).toMatchObject({
        sessionId: validClaims().sessionId,
        site: "https://example.com",
      });
      expect(authorize.mock.calls.at(-1)?.[0]).not.toHaveProperty("pageUrl");
      const attached = await cdpRouter.send(validClaims().sessionId, {
        method: "Target.attachToTarget",
        parameters: { targetId: await page.targetId(), flatten: true },
      });
      const sessionId = (attached as { sessionId: string }).sessionId;
      const loginRef = `lgn_${"a".repeat(32)}`;
      await controller.handle({
        type: "cdp.command",
        requestId: "00000000-0000-4000-8000-0000000000f1",
        command: {
          method: "Opensteer.fillLogin",
          sessionId,
          parameters: { loginRef, field: "password" },
        },
      });
      expect(fill).toHaveBeenCalledWith({
        loginRef,
        field: "password",
        sessionId: validClaims().sessionId,
        targetId: await page.targetId(),
      });
      expect(sink.messages).toContainEqual({
        type: "cdp.result",
        requestId: "00000000-0000-4000-8000-0000000000f1",
        result: { status: "filled" },
      });
      for (const command of [
        { method: "Opensteer.fillLogin", parameters: { loginRef, field: "password" } },
        {
          method: "Opensteer.fillLogin",
          sessionId: "unknown",
          parameters: { loginRef, field: "password" },
        },
        { method: "Opensteer.fillLogin", sessionId, parameters: { loginRef, field: "bad-secret" } },
      ])
        await controller.handle({
          type: "cdp.command",
          requestId: "00000000-0000-4000-8000-0000000000f2",
          command,
        });
      expect(fill).toHaveBeenCalledTimes(1);
      expect(
        sink.messages.filter(
          (m) => m.type === "cdp.error" && m.requestId === "00000000-0000-4000-8000-0000000000f2",
        ),
      ).toHaveLength(3);
      expect(JSON.stringify(sink.messages)).not.toContain("bad-secret");
      expect(commandsNamed("Opensteer.fillLogin", page)).toEqual([]);
    } finally {
      authorize.mockRestore();
      fill.mockRestore();
      await controller.close();
      await ledger.close();
    }
  });

  it("follows any number of pages without pictures and tells each viewer its page's dialog", async () => {
    const controller = createController();
    await controller.start();
    const pages = [page];
    for (let index = 1; index < 10; index += 1) {
      const surface = await ledger.openSurface({ activate: false });
      pages.push(ledger.binding(surface.id)!.page as FakePage);
    }
    await flushMicrotasks();
    const surfaces = ledger.snapshot();
    expect(surfaces).toHaveLength(10);
    for (const surface of surfaces)
      await controller.handle({ type: "stream.subscribe", surfaceId: surface.id });
    expect(sink.messages.filter((message) => message.type === "browser.error")).toEqual([]);
    for (const subscribed of pages)
      expect(commandsNamed("Page.startScreencast", subscribed)).toHaveLength(0);
    for (const surface of surfaces) expect(controller.sleepProtection(surface.id)).toBe("viewer");
    const followed = surfaces[8]!;
    pages[8]!.cdpSession.emit("Page.javascriptDialogOpening", {
      message: "Background dialog",
      type: "alert",
    });
    await flushMicrotasks();
    const dialogChanges = () =>
      sink.messages.filter(
        (message) => message.type === "browser.dialog.changed" && message.surfaceId === followed.id,
      );
    expect(dialogChanges()).toEqual([
      expect.objectContaining({ dialog: null }),
      expect.objectContaining({
        dialog: expect.objectContaining({ message: "Background dialog" }),
      }),
    ]);
    // Subscribing again starts the viewer from the page's dialog as it is now.
    await controller.handle({ type: "stream.subscribe", surfaceId: followed.id });
    expect(dialogChanges()).toHaveLength(3);
    expect(dialogChanges()[2]).toMatchObject({
      dialog: expect.objectContaining({ message: "Background dialog" }),
    });
    await controller.handle({ type: "stream.unsubscribe", surfaceId: followed.id });
    expect(controller.sleepProtection(followed.id)).toBeNull();
    pages[8]!.cdpSession.emit("Page.javascriptDialogClosed", { result: true });
    await flushMicrotasks();
    expect(dialogChanges()).toHaveLength(3);
    // The dialog went while nobody followed its page: a viewer who comes back hears so.
    await controller.handle({ type: "stream.subscribe", surfaceId: followed.id });
    expect(dialogChanges()).toHaveLength(4);
    expect(dialogChanges()[3]).toMatchObject({ dialog: null });
    await controller.close();
    await ledger.close();
  });

  describe("agent screenshots", () => {
    async function agentScreenshots() {
      const controller = createController();
      await controller.start();
      const targetId = await page.targetId();
      await controller.handle({
        type: "cdp.command",
        requestId: "00000000-0000-4000-8000-000000000911",
        command: { method: "Target.attachToTarget", parameters: { targetId } },
      });
      const attached = sink.messages.find(
        (message) => message.type === "cdp.result" && message.requestId.endsWith("911"),
      );
      if (attached?.type !== "cdp.result") throw new Error("Missing attach result");
      const sessionId = (attached.result as { sessionId: string }).sessionId;
      let request = 912;
      const capture = async (parameters: Record<string, unknown>) => {
        const requestId = `00000000-0000-4000-8000-000000000${request++}`;
        await controller.handle({
          type: "cdp.command",
          requestId,
          command: { method: "Page.captureScreenshot", parameters, sessionId },
        });
        const answer = sink.messages.find(
          (message) =>
            (message.type === "cdp.result" || message.type === "cdp.error") &&
            message.requestId === requestId,
        );
        if (answer?.type === "cdp.result") return answer.result;
        if (answer?.type === "cdp.error") return answer.error.message;
        throw new Error("The capture was never answered");
      };
      const detach = () =>
        controller.handle({
          type: "cdp.command",
          requestId: "00000000-0000-4000-8000-000000000999",
          command: { method: "Target.detachFromTarget", parameters: { sessionId } },
        });
      return {
        capture,
        detach,
        close: () => Promise.all([controller.close(), ledger.close()]),
      };
    }

    it("asks the page for its viewport, turning a document clip into a viewport region", async () => {
      const { capture, close } = await agentScreenshots();
      page.cdpSession.responses.set("Page.getLayoutMetrics", {
        cssVisualViewport: { pageX: 23.5, pageY: 47, scale: 2, zoom: 1.5 },
      });
      const requests: unknown[] = [];
      page.captureResult = (request) => {
        requests.push(request);
        return { data: "aW1hZ2U=" };
      };
      await expect(capture({})).resolves.toEqual({ data: "aW1hZ2U=" });
      await capture({
        clip: { x: 33.5, y: 57, width: 111.5, height: 81.25, scale: 1.5 },
        format: "webp",
        quality: 60,
      });
      expect(requests).toEqual([
        { format: "png", layout: { height: 720, width: 1_280 }, pageScale: 3 },
        {
          clip: { x: 10, y: 10, width: 111.5, height: 81.25, scale: 1.5 },
          format: "webp",
          layout: { height: 720, width: 1_280 },
          pageScale: 3,
          quality: 60,
        },
      ]);
      expect(commandsNamed("Page.captureScreenshot", page)).toHaveLength(0);
      await close();
    });

    it.each([
      [{ captureBeyondViewport: true }, /Full-page capture .* Scroll and capture/],
      [{ fromSurface: false }, /always comes from the surface/],
      [{ optimizeForSpeed: "yes" }, /optimizeForSpeed/],
    ])("refuses %j without touching the page", async (parameters, refusal) => {
      const { capture, close } = await agentScreenshots();
      page.captureResult = () => {
        throw new Error("The page was asked");
      };
      await expect(capture(parameters)).resolves.toMatch(refusal);
      await close();
    });

    it("never forwards a capture of a page the ledger does not hold", async () => {
      const { capture, close } = await agentScreenshots();
      vi.spyOn(ledger, "surfaceIdForTarget").mockReturnValue(undefined);
      await expect(capture({})).resolves.toMatch(/page closed/);
      expect(commandsNamed("Page.captureScreenshot", page)).toHaveLength(0);
      vi.restoreAllMocks();
      await close();
    });

    it("accepts CDP's defaults for the parameters it refuses", async () => {
      const { capture, close } = await agentScreenshots();
      await expect(
        capture({ captureBeyondViewport: false, fromSurface: true }),
      ).resolves.toMatchObject({ data: expect.any(String) });
      await close();
    });

    it("holds a result the agent transport cannot carry", async () => {
      const { capture, close } = await agentScreenshots();
      page.captureResult = () => ({ data: "a".repeat(433 * 1_024) });
      await expect(capture({})).resolves.toMatch(/exceeds the bounded agent transport/);
      await close();
    });

    it("refuses pixels from a document with another page scale than it measured", async () => {
      const { capture, close } = await agentScreenshots();
      const metrics = (scale: number) => ({
        cssVisualViewport: { pageX: 0, pageY: 0, scale },
      });
      page.cdpSession.responses.set("Page.getLayoutMetrics", metrics(0.5));
      page.captureResult = () => {
        page.cdpSession.responses.set("Page.getLayoutMetrics", metrics(1));
        return { data: "aW1hZ2U=" };
      };
      await expect(capture({})).resolves.toMatch(/page changed during the screenshot/);
      await close();
    });

    it("gives up on a capture still queued behind a resize, and never runs it", async () => {
      vi.useFakeTimers();
      try {
        const { capture, close } = await agentScreenshots();
        const held = Promise.withResolvers<void>();
        const surfaceId = ledger.snapshot()[0]!.id;
        const lock = ledger.withGeometry(surfaceId, () => held.promise);
        const answer = capture({});
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(answer).resolves.toMatch(/did not answer a screenshot in time/);
        const measured = commandsNamed("Page.getLayoutMetrics", page).length;
        held.resolve();
        await lock;
        await vi.advanceTimersByTimeAsync(0);
        expect(commandsNamed("Page.getLayoutMetrics", page)).toHaveLength(measured);
        await close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("drops a capture whose agent detached while it waited, without looking", async () => {
      const { capture, detach, close } = await agentScreenshots();
      const held = Promise.withResolvers<void>();
      const lock = ledger.withGeometry(ledger.snapshot()[0]!.id, () => held.promise);
      const measured = commandsNamed("Page.getLayoutMetrics", page).length;
      const answer = capture({});
      await flushMicrotasks();
      await detach();
      await expect(answer).resolves.toMatch(/session ended/);
      held.resolve();
      await lock;
      await flushMicrotasks();
      expect(commandsNamed("Page.getLayoutMetrics", page)).toHaveLength(measured);
      await close();
    });

    it("answers at once when the page closes under a capture that would never finish", async () => {
      const { capture, close } = await agentScreenshots();
      page.captureResult = () => new Promise(() => undefined);
      const answer = capture({});
      await flushMicrotasks();
      await page.close();
      await expect(answer).resolves.toMatch(/page closed/);
      await close();
    });

    it("refuses while a dialog holds the page, instead of waiting on its renderer", async () => {
      const { capture, close } = await agentScreenshots();
      page.cdpSession.emit("Page.javascriptDialogOpening", { message: "Sure?", type: "confirm" });
      await flushMicrotasks();
      await expect(capture({})).resolves.toMatch(/dialog is open/);
      await close();
    });
  });

  // The reader's finding 1 on 5ebc2cbbd: the person turned to B and straight back to A while A's
  // start was being prepared, and A stayed blank until an unrelated event. This test used to need
  // a capture change to see A pictured again. The tab in view is pictured with nothing else
  // happening, and a flip the follow view never saw costs no restart.

  it("publishes state immediately and casts nothing for a viewer", async () => {
    const controller = createController();
    await controller.start();

    expect(sink.messages.slice(0, 1).map((message) => message.type)).toEqual(["browser.snapshot"]);
    expect(sink.messages[0]).toMatchObject({ dialog: null, state: "ready" });
    // Page events first, so a dialog the page opens while it is sized is seen;
    // the announced page then installs its script-target observer and
    // prepares its private icon world.
    expect(withoutTitleSamples(page.cdpSession.sent).map((command) => command.method)).toEqual([
      "Page.enable",
      "Emulation.setDeviceMetricsOverride",
      "Runtime.enable",
      "Runtime.addBinding",
      "Page.addScriptToEvaluateOnNewDocument",
      "Runtime.enable",
      "Runtime.addBinding",
      "Page.createIsolatedWorld",
    ]);
    const sent = page.cdpSession.sent.length;
    // Pictures travel over the media link: following the page asks it for nothing.
    await controller.handle({ type: "stream.subscribe" });
    await controller.handle({ type: "stream.subscribe", surfaceId: activeSurfaceId() });
    expect(page.cdpSession.sent.slice(sent)).toEqual([]);
    await controller.handle({ type: "stream.unsubscribe" });
    await controller.close();
    await ledger.close();
  });

  it.each(["input.pointer", "input.wheel"] as const)(
    "maps %s through the page's capture region now, with no picture running",
    async (type) => {
      let capture: { width: number; height: number; rasterScale: number; revision: number } | null =
        null;
      Object.assign(page, {
        capture: { read: () => capture, subscribe: () => () => undefined },
        applyGeometry: async () => undefined,
      });
      const controller = createController();
      await controller.start();
      const surfaceId = activeSurfaceId();
      // A control subscription alone: nothing captures the page.
      await controller.handle({ type: "stream.subscribe", surfaceId });
      const revision = () => ledger.active()!.surface.geometryRevision ?? 0;
      const point = { surfaceId, viewportWidth: 1280, viewportHeight: 720, x: 0.5, y: 0.5 };
      const input =
        type === "input.pointer"
          ? { ...point, type, action: "move" as const, button: "none" as const }
          : { ...point, type, deltaX: 0, deltaY: 12 };
      const dispatched = () =>
        commandsNamed("Input.dispatchMouseEvent", page).map((entry) => entry.parameters);
      const refusals = () => sink.messages.filter((message) => message.type === "browser.error");
      const stale = expect.objectContaining({
        error: expect.objectContaining({ reason: "browser-input-stale-geometry" }),
      });
      // While the engine's capture region is moving (a resize, mount or park), no picture shows
      // where the point lands: it is refused, never mapped through the layout viewport.
      await controller.handle({ ...input, geometryRevision: revision() });
      expect(refusals()).toEqual([stale]);
      expect(dispatched()).toHaveLength(0);
      // A picture of another capture region names another spot, though the geometry is the same.
      capture = { width: 800, height: 600, rasterScale: 1, revision: 2 };
      await controller.handle({ ...input, captureRevision: 1, geometryRevision: revision() });
      await controller.handle({ ...input, geometryRevision: revision() });
      expect(refusals()).toEqual([stale, stale, stale]);
      expect(dispatched()).toHaveLength(0);
      // A picture of the region now spans it.
      await controller.handle({ ...input, captureRevision: 2, geometryRevision: revision() });
      expect(dispatched().at(-1)).toMatchObject({ x: 400, y: 300 });
      // A zoomed page takes the point through its zoom.
      ledger.recordPageScale(surfaceId, 2);
      await controller.handle({ ...input, captureRevision: 2, geometryRevision: revision() });
      expect(dispatched().at(-1)).toMatchObject({ x: 200, y: 150 });
      // A picture of an earlier geometry is refused, and the next input is taken.
      const before = dispatched().length;
      await controller.handle({ ...input, captureRevision: 2, geometryRevision: revision() - 1 });
      expect(refusals()).toHaveLength(4);
      expect(refusals().at(-1)).toEqual(stale);
      expect(dispatched()).toHaveLength(before);
      await controller.handle({ ...input, captureRevision: 2, geometryRevision: revision() });
      expect(dispatched()).toHaveLength(before + 1);
      expect(commandsNamed("Page.startScreencast", page)).toHaveLength(0);
      await controller.close();
      await ledger.close();
    },
  );

  it("maps input with the size the page was given, a scrollbar included", async () => {
    // Chromium's visual viewport leaves out a classic or styled scrollbar, while a picture shows
    // the whole viewport the page was given.
    page.cdpSession.responses.set("Page.getLayoutMetrics", {
      layoutViewport: { clientWidth: 1_265 },
      cssLayoutViewport: { clientWidth: 1_265 },
      cssVisualViewport: { clientHeight: 705, clientWidth: 1_265 },
    });
    const controller = createController();
    await controller.start();
    await controller.handle({ type: "stream.subscribe" });
    const surfaceId = activeSurfaceId();
    await controller.handle({
      action: "move",
      button: "none",
      surfaceId,
      type: "input.pointer",
      viewportHeight: 720,
      viewportWidth: 1_280,
      x: 0.5,
      y: 0.5,
    });
    // A layout change inside the page never retargets input on its own.
    page.cdpSession.emit("Page.frameResized", {});
    await flushMicrotasks();
    await controller.handle({
      action: "move",
      button: "none",
      surfaceId,
      type: "input.pointer",
      viewportHeight: 720,
      viewportWidth: 1_280,
      x: 0.5,
      y: 0.5,
    });

    expect(
      commandsNamed("Input.dispatchMouseEvent", page).map((entry) => entry.parameters),
    ).toEqual([
      expect.objectContaining({ x: 640, y: 360 }),
      expect.objectContaining({ x: 640, y: 360 }),
    ]);
    // Emulated streams use the ledger's viewport without native-density reads.
    expect(commandsNamed("Page.getLayoutMetrics", page)).toHaveLength(0);
    expect(commandsNamed("Emulation.setDeviceMetricsOverride", page)).toHaveLength(1);
    await controller.close();
    await ledger.close();
  });

  describe("a missing grid thumbnail", () => {
    const profile = validClaims({
      identity: {
        kind: "profile-local",
        initialized: true,
        readyUrl: "http://127.0.0.1:9/ready",
        binding: LocalProfileBindingSchema.parse({
          version: 1,
          engine: "chromium",
          bindingId: randomUUID(),
          storageInstanceId: randomUUID(),
          deploymentId: "dep_00000000-0000-4000-8000-000000000001",
          runnerId: "rnr_00000000-0000-4000-8000-000000000001",
          profileId: "bpr_00000000-0000-4000-8000-000000000001",
        }),
      },
    });

    const cleanCoverage = { verdict: true, checked: 0, ownChecked: 0 } as const;
    const crossCoverage = (checked = 1, ownChecked = checked) =>
      ({ verdict: "cross-origin", checked, ownChecked }) as const;

    beforeEach(() => {
      page.cdpSession.responses.set("Page.createIsolatedWorld", { executionContextId: 7 });
      page.cdpSession.responses.set("Runtime.evaluate", { result: { value: cleanCoverage } });
      page.cdpSession.responses.set("DOM.performSearch", { searchId: "preview", resultCount: 0 });
    });

    async function preview(controller: BrowserController, surfaceId: string, documentId: string) {
      const requestId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId,
        command: { method: browserHostMethods.tabPreview, parameters: { surfaceId, documentId } },
      });
      const response = sink.messages.find(
        (m) => m.type === "cdp.result" && m.requestId === requestId,
      );
      if (response?.type !== "cdp.result") throw new Error("Missing preview reply");
      return response.result;
    }

    it("reads one bounded image without changing layout, selection or activity", async () => {
      const controller = createController(undefined, {}, profile);
      await controller.start();
      const surfaceId = activeSurfaceId();
      const before = ledger.toRecord(surfaceId)!;
      const capture = vi.spyOn(page, "captureResult").mockReturnValue({ data: "picture" });
      try {
        await controller.handle({ type: "surface.open" });
        const active = activeSurfaceId();
        expect(active).not.toBe(surfaceId);
        expect(await preview(controller, surfaceId, before.documentId)).toEqual({
          data: "picture",
        });
        expect(capture).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            format: "jpeg",
            maxImageBytes: 128 * 1024,
            clip: { x: 0, y: 0, width: 1280, height: 720, scale: 0.4 },
          }),
        );
        expect(activeSurfaceId()).toBe(active);
        expect(ledger.toRecord(surfaceId)).toEqual(before);
        expect(controller.sleepProtection(surfaceId)).toBeNull();
        expect(controller.diagnostics()).toEqual([]);
      } finally {
        await controller.close();
        await ledger.close();
      }
    });

    it("uses the same checked capture for a Guest's in-memory still", async () => {
      const controller = createController();
      await controller.start();
      const id = activeSurfaceId();
      const capture = vi.spyOn(page, "captureResult").mockReturnValue({ data: "picture" });
      try {
        expect(await preview(controller, id, ledger.toRecord(id)!.documentId)).toEqual({
          data: "picture",
        });
        expect(capture).toHaveBeenCalledOnce();
      } finally {
        await controller.close();
        await ledger.close();
      }
    });

    it("fails closed when sensitivity is unknown or changes during capture", async () => {
      const controller = createController(undefined, {}, profile);
      await controller.start();
      const id = activeSurfaceId();
      const read = () => preview(controller, id, ledger.toRecord(id)!.documentId);
      const capture = vi.spyOn(page, "captureResult").mockReturnValue({ data: "sensitive" });
      try {
        const cdp = page.cdpSession;
        cdp.responses.set("Runtime.evaluate", { result: { value: false } });
        expect(await read()).toEqual({ data: null });
        cdp.responses.set("Runtime.evaluate", {});
        expect(await read()).toEqual({ data: null });
        cdp.responses.set("Runtime.evaluate", () => {
          throw new Error("Frame changed");
        });
        expect(await read()).toEqual({ data: null });
        expect(capture).not.toHaveBeenCalled();
        let eligible = true;
        cdp.responses.set("Runtime.evaluate", () => ({
          result: { value: eligible ? cleanCoverage : null },
        }));
        capture.mockImplementationOnce(() => {
          eligible = false;
          return { data: "sensitive" };
        });
        expect(await read()).toEqual({ data: null });
        expect(capture).toHaveBeenCalledOnce();
        expect(
          cdp.sent.filter((call) => call.method === "Runtime.evaluate").slice(-2),
        ).toMatchObject([{ parameters: { contextId: 7 } }, { parameters: { contextId: 7 } }]);
        cdp.responses.set("Page.createIsolatedWorld", {});
        eligible = true;
        expect(await read()).toEqual({ data: null });
        expect(capture).toHaveBeenCalledOnce();
      } finally {
        await controller.close();
        await ledger.close();
      }
    });

    it("requires browser coverage before and after capture and releases each search", async () => {
      const controller = createController(undefined, {}, profile);
      await controller.start();
      const id = activeSurfaceId();
      const read = () => preview(controller, id, ledger.toRecord(id)!.documentId);
      const capture = vi.spyOn(page, "captureResult");
      const cdp = page.cdpSession;
      try {
        cdp.responses.set("DOM.performSearch", () => {
          throw new Error("Inspector unavailable");
        });
        expect(await read()).toEqual({ data: null });
        cdp.responses.set("DOM.performSearch", { searchId: "hidden", resultCount: 1 });
        expect(await read()).toEqual({ data: null });
        expect(capture).not.toHaveBeenCalled();
        cdp.responses.set("DOM.performSearch", { searchId: "before", resultCount: 0 });
        capture.mockImplementationOnce(() => {
          cdp.responses.set("DOM.performSearch", { searchId: "after", resultCount: 1 });
          return { data: "sensitive" };
        });
        expect(await read()).toEqual({ data: null });
        expect(capture).toHaveBeenCalledOnce();
        expect(commandsNamed("DOM.disable", page)).toHaveLength(4);
        expect(
          commandsNamed("DOM.discardSearchResults", page).map((c) => c.parameters?.searchId),
        ).toEqual(["hidden", "before", "after"]);
      } finally {
        await controller.close();
        await ledger.close();
      }
    });

    it("never wakes a tab or captures a stale, loading, dialog or already watched page", async () => {
      const controller = createController(undefined, {}, profile);
      await controller.start();
      const id = activeSurfaceId();
      const doc = ledger.toRecord(id)!.documentId;
      const capture = vi.spyOn(page, "captureResult");
      const frameId = await page.targetId();
      try {
        expect(await preview(controller, id, "stale")).toEqual({ data: null });
        page.cdpSession.emit("Page.frameStartedLoading", { frameId });
        expect(await preview(controller, id, doc)).toEqual({ data: null });
        page.cdpSession.emit("Page.frameStoppedLoading", { frameId });
        page.cdpSession.emit("Page.javascriptDialogOpening", { message: "Wait", type: "alert" });
        expect(await preview(controller, id, doc)).toEqual({ data: null });
        page.cdpSession.emit("Page.javascriptDialogClosed", {});
        await controller.handle({ type: "stream.subscribe", surfaceId: id });
        expect(await preview(controller, id, doc)).toEqual({ data: null });
        await controller.handle({ type: "stream.unsubscribe", surfaceId: id });
        expect(await ledger.sleep(id, () => null)).toBe(true);
        expect(await preview(controller, id, doc)).toEqual({ data: null });
        expect(ledger.binding(id)).toBeNull();
        expect(capture).not.toHaveBeenCalled();
      } finally {
        await controller.close();
        await ledger.close();
      }
    });

    it("honors an unsubscribe immediately followed by a checked preview", async () => {
      const controller = createController(undefined, {}, profile);
      await controller.start();
      const id = activeSurfaceId();
      const capture = vi.spyOn(page, "captureResult").mockReturnValue({ data: "picture" });
      try {
        await controller.handle({ type: "stream.subscribe", surfaceId: id });
        const release = controller.handle({ type: "stream.unsubscribe", surfaceId: id });
        const result = preview(controller, id, ledger.toRecord(id)!.documentId);
        await release;
        expect(await result).toEqual({ data: "picture" });
        expect(capture).toHaveBeenCalledOnce();
      } finally {
        await controller.close();
        await ledger.close();
      }
    });

    it("lets a slow background tab finish once and bounds a stalled renderer", async () => {
      const controller = createController(undefined, {}, profile);
      await controller.start();
      const id = activeSurfaceId();
      const doc = ledger.toRecord(id)!.documentId;
      const slow = Promise.withResolvers<{ data: string }>();
      const stalled = Promise.withResolvers<{ data: string }>();
      const capture = vi
        .spyOn(page, "captureResult")
        .mockReturnValueOnce(slow.promise)
        .mockReturnValueOnce(stalled.promise);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const first = preview(controller, id, doc);
        await vi.advanceTimersByTimeAsync(2_000);
        slow.resolve({ data: "picture" });
        expect(await first).toEqual({ data: "picture" });
        const next = preview(controller, id, doc);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await next).toEqual({ data: null });
        expect(capture).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
        slow.resolve({ data: "picture" });
        stalled.resolve({ data: "late" });
        await controller.close();
        await ledger.close();
      }
    });

    it("drops late pixels after a navigation and treats a busy renderer as no picture", async () => {
      const controller = createController(undefined, {}, profile);
      await controller.start();
      const id = activeSurfaceId();
      const doc = ledger.toRecord(id)!.documentId;
      const gate = Promise.withResolvers<{ data: string }>();
      const capture = vi
        .spyOn(page, "captureResult")
        .mockRejectedValueOnce(new Error("busy"))
        .mockReturnValueOnce(gate.promise);
      try {
        expect(await preview(controller, id, doc)).toEqual({ data: null });
        const pending = preview(controller, id, doc);
        await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(2));
        page.setMetadata("Next", "https://example.test/next");
        gate.resolve({ data: "previous" });
        expect(await pending).toEqual({ data: null });
      } finally {
        gate.resolve({ data: "previous" });
        await controller.close();
        await ledger.close();
      }
    });

    it("inspects visible cross-origin iframes via child worlds and fails closed when any child is sensitive or unverified", async () => {
      const controller = createController(undefined, {}, profile);
      await controller.start();
      const id = activeSurfaceId();
      const doc = ledger.toRecord(id)!.documentId;
      const rootFrameId = await page.targetId();
      const capture = vi.spyOn(page, "captureResult").mockReturnValue({ data: "embed-ok" });
      try {
        const cdp = page.cdpSession;
        cdp.responses.set("Page.getFrameTree", {
          frameTree: {
            frame: { id: rootFrameId },
            childFrames: [{ frame: { id: "child-embed" } }],
          },
        });
        cdp.responses.set("Page.createIsolatedWorld", (params?: Record<string, unknown>) => ({
          executionContextId: params?.frameId === "child-embed" ? 19 : 7,
        }));
        let childVerdict: boolean | "cross-origin" = true;
        cdp.responses.set("DOM.performSearch", { searchId: "preview", resultCount: 1 });
        cdp.responses.set("Runtime.evaluate", (params?: Record<string, unknown>) => ({
          result: {
            value:
              params?.contextId === 19
                ? childVerdict === false
                  ? null
                  : { verdict: childVerdict, checked: 0, ownChecked: 0 }
                : crossCoverage(1, 1),
          },
        }));

        // Clean cross-origin iframe (e.g. YouTube embed) succeeds after checking both frames.
        expect(await preview(controller, id, doc)).toEqual({ data: "embed-ok" });
        expect(capture).toHaveBeenCalledTimes(1);

        // Sensitive cross-origin iframe (e.g. payment/login frame) blocks capture before pixels are read.
        childVerdict = false;
        expect(await preview(controller, id, doc)).toEqual({ data: null });
        expect(capture).toHaveBeenCalledTimes(1);

        // Unverifiable cross-origin iframe (no child frame in frame tree) fails closed.
        childVerdict = true;
        cdp.responses.set("Page.getFrameTree", {
          frameTree: { frame: { id: rootFrameId }, childFrames: [] },
        });
        expect(await preview(controller, id, doc)).toEqual({ data: null });
        expect(capture).toHaveBeenCalledTimes(1);

        // New cross-origin iframe appearing mid-capture fails closed on the post-check.
        cdp.responses.set("Page.getFrameTree", {
          frameTree: {
            frame: { id: rootFrameId },
            childFrames: [{ frame: { id: "child-embed" } }],
          },
        });
        cdp.responses.set("DOM.performSearch", { searchId: "preview", resultCount: 0 });
        let mainChecks = 0;
        cdp.responses.set("Runtime.evaluate", () => ({
          result: { value: ++mainChecks === 1 ? cleanCoverage : crossCoverage(1, 1) },
        }));
        expect(await preview(controller, id, doc)).toEqual({ data: null });
        expect(capture).toHaveBeenCalledTimes(2);
      } finally {
        await controller.close();
        await ledger.close();
      }
    });

    it("uses the native debugger-free capturePreview hook when the page engine provides one", async () => {
      const controller = createController(undefined, {}, profile);
      await controller.start();
      const id = activeSurfaceId();
      const doc = ledger.toRecord(id)!.documentId;
      const cdpCapture = vi.spyOn(page, "captureResult");
      const nativeBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
      const nativeCapture = vi.fn(async () => ({
        bytes: nativeBytes,
        width: 512,
        height: 288,
        url: page.url(),
      }));
      page.capturePreview = nativeCapture;
      try {
        const beforeCdpCount = page.cdpSession.sent.length;
        expect(await preview(controller, id, doc)).toEqual({
          data: Buffer.from(nativeBytes).toString("base64"),
        });
        expect(nativeCapture).toHaveBeenCalledOnce();
        expect(cdpCapture).not.toHaveBeenCalled();
        expect(page.cdpSession.sent.length).toBe(beforeCdpCount);

        // Mismatched URL from native capture is discarded.
        nativeCapture.mockResolvedValueOnce({
          bytes: nativeBytes,
          width: 512,
          height: 288,
          url: "https://other.invalid/",
        });
        expect(await preview(controller, id, doc)).toEqual({ data: null });
      } finally {
        delete page.capturePreview;
        await controller.close();
        await ledger.close();
      }
    });

    it("blocks closed shadow-root sensitive fields, catches nested OOPIF frame drift, and never leaks listeners on attach failure", async () => {
      const controller = createController(undefined, {}, profile);
      await controller.start();
      const id = activeSurfaceId();
      const doc = ledger.toRecord(id)!.documentId;
      const rootFrameId = await page.targetId();
      const capture = vi.spyOn(page, "captureResult").mockReturnValue({ data: "should-not-leak" });
      try {
        const cdp = page.cdpSession;
        cdp.responses.set("Page.createIsolatedWorld", { executionContextId: 7 });
        cdp.responses.set("Runtime.evaluate", { result: { value: cleanCoverage } });

        // 1. Sensitive field inside a closed shadow root fails closed before capture via coverage mismatch.
        cdp.responses.set("DOM.performSearch", { searchId: "closed", resultCount: 1 });
        expect(await preview(controller, id, doc)).toEqual({ data: null });
        expect(capture).not.toHaveBeenCalled();

        // 2. Repeated Target.setAutoAttach failures leak zero listeners on the root CDP session.
        cdp.responses.set("DOM.performSearch", { searchId: "preview", resultCount: 1 });
        cdp.responses.set("Runtime.evaluate", { result: { value: crossCoverage(1, 1) } });
        cdp.responses.set("Target.setAutoAttach", () => {
          throw new Error("attach refused");
        });
        const listenerCount = (event: string) =>
          (cdp as unknown as { listeners: Map<string, Set<unknown>> }).listeners.get(event)?.size ??
          0;
        const baseAttach = listenerCount("Target.attachedToTarget");
        const baseDetach = listenerCount("Target.detachedFromTarget");
        const baseRecv = listenerCount("Target.receivedMessageFromTarget");
        for (let i = 0; i < 3; i++) {
          expect(await preview(controller, id, doc)).toEqual({ data: null });
        }
        expect(listenerCount("Target.attachedToTarget")).toBe(baseAttach);
        expect(listenerCount("Target.detachedFromTarget")).toBe(baseDetach);
        expect(listenerCount("Target.receivedMessageFromTarget")).toBe(baseRecv);

        // 3. Child OOPIF with a closed shadow-root candidate fails closed before capture.
        let childHasDescendant = false;
        let childSearchCount = 1;
        const childSessionId = "oopif-session-1";
        cdp.responses.set("Page.getFrameTree", {
          frameTree: { frame: { id: rootFrameId, loaderId: "root-l1", url: page.url() } },
        });
        cdp.responses.set("Target.setAutoAttach", (params?: Record<string, unknown>) => {
          if (params?.autoAttach === true) {
            cdp.emit("Target.attachedToTarget", {
              sessionId: childSessionId,
              targetInfo: { type: "iframe", targetId: "oopif-frame-1" },
            });
          }
          return {};
        });
        cdp.responses.set("Target.sendMessageToTarget", (params?: Record<string, unknown>) => {
          if (params?.sessionId !== childSessionId || typeof params.message !== "string") return {};
          const msg = JSON.parse(params.message) as {
            id: number;
            method: string;
            params?: Record<string, unknown>;
          };
          const reply = (result: unknown) =>
            cdp.emit("Target.receivedMessageFromTarget", {
              sessionId: childSessionId,
              message: JSON.stringify({ id: msg.id, result }),
            });
          if (msg.method === "Target.setAutoAttach") {
            reply({});
          } else if (msg.method === "DOM.performSearch") {
            reply({ searchId: "child-search", resultCount: childSearchCount });
          } else if (msg.method === "Page.getFrameTree") {
            reply({
              frameTree: {
                frame: {
                  id: "oopif-frame-1",
                  parentId: rootFrameId,
                  loaderId: "child-l1",
                  url: "https://embed.test/",
                },
                ...(childHasDescendant
                  ? {
                      childFrames: [
                        {
                          frame: {
                            id: "oopif-grandchild",
                            parentId: "oopif-frame-1",
                            loaderId: "gc-l1",
                            url: "https://pay.test/",
                          },
                        },
                      ],
                    }
                  : {}),
              },
            });
          } else if (msg.method === "Page.createIsolatedWorld") {
            reply({ executionContextId: 42 });
          } else if (msg.method === "Runtime.evaluate") {
            reply({
              result: {
                value: childHasDescendant ? crossCoverage(1, 1) : cleanCoverage,
              },
            });
          } else {
            reply({});
          }
          return {};
        });
        expect(await preview(controller, id, doc)).toEqual({ data: null });
        expect(capture).not.toHaveBeenCalled();

        // 4. Child OOPIF gaining a new cross-origin descendant during capture fails closed.
        childSearchCount = 0;
        capture.mockImplementationOnce(() => {
          // Mutate the child OOPIF to acquire a brand-new cross-origin descendant mid-capture!
          childHasDescendant = true;
          return { data: "stale-pixels" };
        });
        expect(await preview(controller, id, doc)).toEqual({ data: null });
        expect(listenerCount("Target.attachedToTarget")).toBe(baseAttach);
        expect(listenerCount("Target.detachedFromTarget")).toBe(baseDetach);
        expect(listenerCount("Target.receivedMessageFromTarget")).toBe(baseRecv);

        // 5. Exceeding the 64-OOPIF cap (65th Target.attachedToTarget) fails closed deterministically
        // even when all 64 opened child targets respond immediately to startup commands.
        const captureCallsBeforeOverflow = capture.mock.calls.length;
        cdp.responses.set("Target.sendMessageToTarget", (params?: Record<string, unknown>) => {
          const sid = typeof params?.sessionId === "string" ? params.sessionId : "";
          if (!sid.startsWith("oopif-overflow-") || typeof params?.message !== "string") return {};
          const msg = JSON.parse(params.message) as { id: number; method: string };
          const reply = (result: unknown) =>
            cdp.emit("Target.receivedMessageFromTarget", {
              sessionId: sid,
              message: JSON.stringify({ id: msg.id, result }),
            });
          if (msg.method === "Target.setAutoAttach") reply({});
          else if (msg.method === "DOM.performSearch")
            reply({ searchId: `search-${sid}`, resultCount: 0 });
          else if (msg.method === "Page.getFrameTree")
            reply({
              frameTree: {
                frame: {
                  id: `frame-${sid}`,
                  parentId: rootFrameId,
                  loaderId: "l1",
                  url: "https://embed.test/",
                },
              },
            });
          else if (msg.method === "Page.createIsolatedWorld") reply({ executionContextId: 99 });
          else if (msg.method === "Runtime.evaluate") reply({ result: { value: cleanCoverage } });
          else reply({});
          return {};
        });
        cdp.responses.set("Target.setAutoAttach", (params?: Record<string, unknown>) => {
          if (params?.autoAttach === true) {
            for (let i = 0; i < 65; i++) {
              cdp.emit("Target.attachedToTarget", {
                sessionId: `oopif-overflow-${i}`,
                targetInfo: { type: "iframe", targetId: `oopif-frame-overflow-${i}` },
              });
            }
          }
          return {};
        });
        expect(await preview(controller, id, doc)).toEqual({ data: null });
        expect(capture.mock.calls.length).toBe(captureCallsBeforeOverflow);
        expect(listenerCount("Target.attachedToTarget")).toBe(baseAttach);
      } finally {
        await controller.close();
        await ledger.close();
      }
    });

    it("shuts down a stalled multi-frame capture immediately when editing activates and defines __name in isolated eval", async () => {
      const controller = createController(undefined, {}, profile);
      await controller.start();
      const id = activeSurfaceId();
      const doc = ledger.toRecord(id)!.documentId;
      const rootFrameId = await page.targetId();
      const stalledCapture = Promise.withResolvers<{ data: string }>();
      const captureStarted = Promise.withResolvers<void>();
      vi.spyOn(page, "captureResult").mockImplementationOnce(() => {
        captureStarted.resolve();
        return stalledCapture.promise;
      });
      try {
        const cdp = page.cdpSession;
        cdp.responses.set("Page.createIsolatedWorld", (params?: Record<string, unknown>) => ({
          executionContextId: params?.frameId === "child-stall" ? 21 : 7,
        }));
        cdp.responses.set("Page.getFrameTree", {
          frameTree: {
            frame: { id: rootFrameId, loaderId: "root-l1", url: page.url() },
            childFrames: [{ frame: { id: "child-stall", loaderId: "child-l1" } }],
          },
        });
        cdp.responses.set("DOM.performSearch", { searchId: "stall", resultCount: 1 });
        cdp.responses.set("Runtime.evaluate", (params?: Record<string, unknown>) => ({
          result: {
            value: params?.contextId === 21 ? cleanCoverage : crossCoverage(1, 1),
          },
        }));

        const pendingPreview = preview(controller, id, doc);
        await captureStarted.promise;
        // Verify isolated-world serialization includes __name shim for tsx/esbuild transforms.
        const evalCall = cdp.sent.find(
          (call) => call.method === "Runtime.evaluate" && call.parameters?.contextId === 7,
        );
        expect(String(evalCall?.parameters?.expression ?? "")).toContain("const __name =");

        // Triggering editing/pointer interaction yields previewAutoAttach immediately even though
        // stalledCapture never resolves.
        await controller.handle({
          type: "input.key",
          surfaceId: id,
          producerId: randomUUID(),
          action: "down",
          key: "a",
          code: "KeyA",
          modifiers: [],
        });
        expect(await pendingPreview).toEqual({ data: null });
      } finally {
        stalledCapture.resolve({ data: "late" });
        await controller.close();
        await ledger.close();
      }
    });
  });

  it("omits layout metadata from tab records for older Hosts", async () => {
    const controller = createController();
    try {
      await controller.start();
      const surfaceId = activeSurfaceId();
      expect(ledger.toRecord(surfaceId)?.mobileViewport).toBe(false);
      expect(sink.tabs.rows.get(surfaceId)).toBeDefined();
      expect(sink.tabs.rows.get(surfaceId)).not.toHaveProperty("mobileViewport");
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it("changes layout at a fixed size, fences old input and restores the desktop screen", async () => {
    const controller = createController(undefined, {}, validClaims({ mobileViewport: 1 }));
    await controller.start();
    const surfaceId = activeSurfaceId();
    const size = { width: 390, height: 844 };
    const viewport = { surfaceId, ...size, producerId: randomUUID() };
    const method = "Emulation.setDeviceMetricsOverride";
    try {
      await controller.handle({ ...viewport, type: "viewport.follow" });
      const previous = ledger.binding(surfaceId)!.surface.geometryRevision!;
      expect(ledger.toRecord(surfaceId)?.mobileViewport).toBe(false);
      const writes = commandsNamed(method, page).length;
      await controller.handle({ ...viewport, type: "viewport.set", mobile: true });
      await controller.handle({ ...viewport, type: "viewport.follow", mobile: true });
      expect(commandsNamed(method, page)).toHaveLength(writes + 1);
      expect(command(method, page)?.parameters).toEqual({
        ...size,
        deviceScaleFactor: 1,
        mobile: true,
        screenHeight: size.height,
        screenWidth: size.width,
      });
      await vi.waitFor(() =>
        expect(sink.tabs.rows.get(surfaceId)).toMatchObject({
          geometryRevision: previous + 1,
          mobileViewport: true,
          sizedByAgent: false,
        }),
      );
      const input = {
        type: "input.pointer",
        action: "move",
        button: "none",
        surfaceId,
        viewportWidth: size.width,
        viewportHeight: size.height,
        x: 0.5,
        y: 0.5,
      } as const;
      await controller.handle({ ...input, geometryRevision: previous });
      expect(commandsNamed("Input.dispatchMouseEvent", page)).toHaveLength(0);
      await controller.handle({ ...input, geometryRevision: previous + 1 });
      expect(command("Input.dispatchMouseEvent", page)?.parameters).toMatchObject({
        x: 195,
        y: 422,
      });
      await controller.handle({ ...viewport, type: "viewport.follow" });
      expect(command(method, page)?.parameters).toMatchObject({
        ...size,
        mobile: false,
        screenWidth: 1_920,
        screenHeight: 1_080,
      });
      expect(ledger.binding(surfaceId)?.surface).toMatchObject({
        mobileViewport: false,
        geometryRevision: previous + 2,
      });
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it("sizes only the page a Fit names and starts a person's tab at the size they ask for", async () => {
    const controller = createController();
    await controller.start();
    const rootSurfaceId = activeSurfaceId();

    await controller.handle({
      height: 600,
      surfaceId: rootSurfaceId,
      type: "viewport.set",
      width: 900,
    });
    expect(command("Emulation.setDeviceMetricsOverride", page)?.parameters).toEqual({
      deviceScaleFactor: 1,
      height: 600,
      mobile: false,
      screenHeight: 1_080,
      screenWidth: 1_920,
      width: 900,
    });

    await controller.handle({ type: "surface.open", viewport: { height: 700, width: 1_000 } });
    const opened = context.pages().at(-1);
    if (!(opened instanceof FakePage) || opened === page) throw new Error("Missing opened page");
    expect(commandsNamed("Emulation.setDeviceMetricsOverride", opened)).toEqual([
      expect.objectContaining({
        parameters: expect.objectContaining({ height: 700, width: 1_000 }),
      }),
    ]);
    await controller.handle({ type: "surface.open" });
    const unsized = context.pages().at(-1);
    if (!(unsized instanceof FakePage) || unsized === opened) throw new Error("Missing page");
    // A tab opened without a size starts at the size the person's view last
    // followed; a Fit or a sized tab names one page and never moves it.
    expect(command("Emulation.setDeviceMetricsOverride", unsized)?.parameters).toMatchObject({
      height: 720,
      width: 1_280,
    });

    // A Fit to the size a page already shows, with no agent size over it,
    // writes nothing, and a Fit never touches another page.
    await controller.handle({
      height: 600,
      surfaceId: rootSurfaceId,
      type: "viewport.set",
      width: 900,
    });
    expect(commandsNamed("Emulation.setDeviceMetricsOverride", page)).toHaveLength(2);
    expect(commandsNamed("Emulation.setDeviceMetricsOverride", opened)).toHaveLength(1);
    expect(commandsNamed("Emulation.setDeviceMetricsOverride", unsized)).toHaveLength(1);
    await controller.close();
    await ledger.close();
  });

  it("lets agent metrics size their target and maps clear to that page's own size", async () => {
    const controller = createController();
    await controller.start();
    const surfaceId = activeSurfaceId();
    await controller.handle({ height: 600, surfaceId, type: "viewport.set", width: 900 });

    const targetId = await page.targetId();
    await controller.handle({
      command: { method: "Target.attachToTarget", parameters: { targetId } },
      requestId: "00000000-0000-4000-8000-000000000301",
      type: "cdp.command",
    });
    const attached = sink.messages.find(
      (message) =>
        message.type === "cdp.result" &&
        message.requestId === "00000000-0000-4000-8000-000000000301",
    );
    if (!attached || attached.type !== "cdp.result") throw new Error("Missing attach result");
    const sessionId = (attached.result as { sessionId?: unknown }).sessionId;
    if (typeof sessionId !== "string") throw new Error("Missing attached session ID");
    expect(attached.result).toMatchObject({ surfaceId: ledger.active()?.surface.id });

    await controller.handle({
      command: {
        method: "Emulation.setDeviceMetricsOverride",
        parameters: { deviceScaleFactor: 1, height: 400, mobile: false, width: 500 },
        sessionId,
      },
      requestId: "00000000-0000-4000-8000-000000000302",
      type: "cdp.command",
    });
    expect(command("Emulation.setDeviceMetricsOverride", page)?.parameters).toMatchObject({
      height: 400,
      width: 500,
    });

    await controller.handle({
      command: { method: "Emulation.clearDeviceMetricsOverride", sessionId },
      requestId: "00000000-0000-4000-8000-000000000303",
      type: "cdp.command",
    });
    expect(command("Emulation.setDeviceMetricsOverride", page)?.parameters).toEqual({
      deviceScaleFactor: 1,
      height: 600,
      mobile: false,
      screenHeight: 1_080,
      screenWidth: 1_920,
      width: 900,
    });
    expect(commandsNamed("Emulation.clearDeviceMetricsOverride", page)).toHaveLength(0);

    await controller.close();
    await ledger.close();
  });

  it.each(["viewport.follow", "viewport.set"] as const)(
    "takes %s during a blocked input and after canceling the same generation",
    async (type) => {
      const controller = createController();
      const held = gate({ label: "held pointer move", deadlineMs: 2_000 });
      let moving: Promise<void> | undefined;
      try {
        await controller.start();
        const surfaceId = activeSurfaceId();
        const producerId = randomUUID();
        page.cdpSession.responses.set("Input.dispatchMouseEvent", () => held.enter());
        moving = controller.handle({
          type: "input.pointer",
          action: "move",
          button: "none",
          surfaceId,
          x: 0.3,
          y: 0.4,
          viewportWidth: 1280,
          viewportHeight: 720,
          producerId,
          inputGeneration: 1,
        });
        await held.entered;
        const cancel = controller.handle({ type: "input.cancel", producerId, inputGeneration: 1 });
        await withTimeout(
          controller.handle({
            type,
            surfaceId,
            width: 900,
            height: 700,
            producerId,
            inputGeneration: 1,
          }),
          500,
          { timeoutError: () => new Error("Viewport waited for its input lane") },
        );
        expect(ledger.viewportOf(surfaceId)).toEqual({ width: 900, height: 700 });
        expect(ledger.binding(surfaceId)?.surface.sizeHolder).toBe(producerId);
        held.release();
        await cancel;
        expect(sink.messages.filter((message) => message.type === "browser.error")).toEqual([]);
      } finally {
        held.release();
        await moving;
        await controller.close();
        await ledger.close();
      }
    },
  );

  it("silently accepts transient viewport placement failures and releases a departed holder", async () => {
    const controller = createController();
    try {
      await controller.start();
      const surfaceId = activeSurfaceId();
      const producerId = randomUUID();
      for (const [type, error] of [
        ["viewport.follow", new BrowserPaintTimeoutError()],
        ["viewport.set", new BrowserPlacementRetryError("Frame changed.")],
      ] as const) {
        page.cdpSession.responses.set("Emulation.setDeviceMetricsOverride", () => {
          throw error;
        });
        await controller.handle({ type, surfaceId, producerId, width: 980, height: 720 });
      }
      await controller.handle({
        type: "viewport.set",
        surfaceId: BrowserSurfaceIdSchema.parse("missing"),
        producerId,
        width: 980,
        height: 720,
      });
      expect(sink.messages.filter((message) => message.type === "browser.error")).toEqual([]);
      expect(ledger.binding(surfaceId)?.surface.sizeHolder).toBe(producerId);

      await controller.handle({ type: "input.cancel", producerId });
      expect(ledger.binding(surfaceId)?.surface.sizeHolder).toBe(producerId);
      await controller.handle({ type: "input.cancel", producerId, ended: true });
      expect(ledger.binding(surfaceId)?.surface.sizeHolder).toBeNull();

      page.cdpSession.responses.delete("Emulation.setDeviceMetricsOverride");
      const nextViewer = randomUUID();
      await controller.handle({
        type: "viewport.follow",
        surfaceId,
        producerId: nextViewer,
        width: 950,
        height: 700,
      });
      expect(ledger.binding(surfaceId)?.surface.sizeHolder).toBe(nextViewer);
      expect(ledger.viewportOf(surfaceId)).toEqual({ width: 950, height: 700 });
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it("releases only the departing surface's hold and releases all remaining holds on disconnect", async () => {
    const controller = createController();
    try {
      await controller.start();
      const surfaceId = activeSurfaceId();
      await controller.handle({ type: "surface.open", url: "https://example.test/second" });
      const other = ledger.snapshot().find(({ id }) => id !== surfaceId)?.id;
      if (!other) throw new Error("Missing second browser surface");
      const producerId = randomUUID();
      const hold = (id: typeof surfaceId) =>
        controller.handle({
          type: "viewport.set",
          surfaceId: id,
          width: 950,
          height: 650,
          producerId,
        });
      const holder = (id: typeof surfaceId) => ledger.binding(id)?.surface.sizeHolder;
      await hold(surfaceId);
      await hold(other);

      await controller.handle({ type: "input.cancel", surfaceId, producerId });
      expect(holder(surfaceId)).toBe(producerId);
      await controller.handle({
        type: "input.cancel",
        surfaceId,
        producerId,
        releaseViewport: true,
      });
      expect(holder(surfaceId)).toBeNull();
      expect(holder(other)).toBe(producerId);

      await hold(surfaceId);
      await controller.handle({ type: "input.cancel", surfaceId, producerId, ended: true });
      expect(holder(surfaceId)).toBeNull();
      expect(holder(other)).toBeNull();
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it("keeps agent target creation and activation independent from the viewed surface", async () => {
    const controller = createController();
    await controller.start();

    await controller.handle({
      command: { method: "Target.createTarget", parameters: { url: "about:blank" } },
      requestId: "00000000-0000-4000-8000-000000000311",
      type: "cdp.command",
    });
    const created = sink.messages.find(
      (message) =>
        message.type === "cdp.result" &&
        message.requestId === "00000000-0000-4000-8000-000000000311",
    );
    if (!created || created.type !== "cdp.result") throw new Error("Missing create result");
    const secondTargetId = (created.result as { targetId?: unknown }).targetId;
    if (typeof secondTargetId !== "string") throw new Error("Missing created target ID");
    expect(ledger.active()?.targetId).toBe(await page.targetId());

    const rootTargetId = await page.targetId();
    await controller.handle({
      command: { method: "Target.activateTarget", parameters: { targetId: rootTargetId } },
      requestId: "00000000-0000-4000-8000-000000000312",
      type: "cdp.command",
    });
    expect(ledger.active()?.targetId).toBe(rootTargetId);

    await controller.handle({
      command: { method: "Target.attachToTarget", parameters: { targetId: secondTargetId } },
      requestId: "00000000-0000-4000-8000-000000000313",
      type: "cdp.command",
    });
    const attached = sink.messages.find(
      (message) =>
        message.type === "cdp.result" &&
        message.requestId === "00000000-0000-4000-8000-000000000313",
    );
    if (!attached || attached.type !== "cdp.result") throw new Error("Missing attach result");
    const sessionId = (attached.result as { sessionId?: unknown }).sessionId;
    if (typeof sessionId !== "string") throw new Error("Missing attached session ID");

    await controller.handle({
      command: { method: "Page.bringToFront", sessionId },
      requestId: "00000000-0000-4000-8000-000000000314",
      type: "cdp.command",
    });
    expect(ledger.active()?.targetId).toBe(rootTargetId);

    const events: SurfaceLedgerEvent[] = [];
    const unsubscribe = ledger.subscribe((event) => events.push(event));
    await controller.handle({
      command: { method: "Page.bringToFront", sessionId },
      requestId: "00000000-0000-4000-8000-000000000315",
      type: "cdp.command",
    });
    expect(events).toEqual([]);
    unsubscribe();
    await controller.close();
    await ledger.close();
  });

  it("refuses input aimed at a picture from before a resize, and takes the next", async () => {
    const controller = createController();
    await controller.start();
    const surfaceId = activeSurfaceId();
    const before = ledger.active()!.surface.geometryRevision;
    // The person's view resized the page; a point on a picture of the old size names another spot.
    await controller.handle({ height: 600, surfaceId, type: "viewport.follow", width: 800 });
    const after = ledger.active()!.surface.geometryRevision;
    expect(after).not.toBe(before);
    const point = { surfaceId, viewportHeight: 720, viewportWidth: 1_280, x: 0.5, y: 0.5 };
    await controller.handle({
      ...point,
      action: "move",
      button: "none",
      type: "input.pointer",
      geometryRevision: before,
      modifiers: [],
    });
    await controller.handle({
      ...point,
      deltaX: 0,
      deltaY: 20,
      type: "input.wheel",
      geometryRevision: before,
      modifiers: [],
    });
    expect(commandsNamed("Input.dispatchMouseEvent", page)).toHaveLength(0);
    expect(
      sink.messages
        .filter((message) => message.type === "browser.error")
        .map((message) => message.error.reason),
    ).toEqual(["browser-input-stale-geometry", "browser-input-stale-geometry"]);
    await controller.handle({
      ...point,
      viewportHeight: 600,
      viewportWidth: 800,
      action: "move",
      button: "none",
      type: "input.pointer",
      geometryRevision: after,
      modifiers: [],
    });
    expect(command("Input.dispatchMouseEvent", page)?.parameters).toMatchObject({ x: 400, y: 300 });
    await controller.close();
    await ledger.close();
  });

  it.each(["cancel", "resize", "takeover", "close"] as const)(
    "cancels HTML dragging before cleanup releases a held pointer (%s)",
    async (cleanup) => {
      const controller = createController();
      await controller.start();
      const surfaceId = activeSurfaceId();
      const press = {
        type: "input.pointer",
        action: "down",
        button: "left",
        surfaceId,
        viewportWidth: 1280,
        viewportHeight: 720,
        x: 0.25,
        y: 0.25,
        producerId: "00000000-0000-4000-8000-000000000001",
      } as const;
      try {
        await controller.handle(press);
        const start = page.cdpSession.sent.length;
        if (cleanup === "cancel")
          await controller.handle({
            type: "input.cancel",
            surfaceId,
            producerId: press.producerId,
          });
        else if (cleanup === "resize")
          await controller.handle({ type: "viewport.set", surfaceId, width: 900, height: 600 });
        else if (cleanup === "takeover")
          await controller.handle({ ...press, producerId: "00000000-0000-4000-8000-000000000002" });
        else await controller.close();
        expect(
          page.cdpSession.sent.slice(start).filter((entry) => entry.method.startsWith("Input.")),
        ).toMatchObject([
          { method: "Input.cancelDragging" },
          { method: "Input.dispatchMouseEvent", parameters: { type: "mouseReleased" } },
          ...(cleanup === "takeover"
            ? [{ method: "Input.dispatchMouseEvent", parameters: { type: "mousePressed" } }]
            : []),
        ]);
        if (cleanup === "takeover") {
          const count = page.cdpSession.sent.length;
          await controller.handle({ type: "input.cancel", producerId: press.producerId });
          expect(page.cdpSession.sent).toHaveLength(count);
        }
      } finally {
        await controller.close();
        await ledger.close();
      }
    },
  );

  it("reports blocked detach promptly and finishes it after dialog-held pointer cleanup", async () => {
    const controller = createController();
    await controller.start();
    const attachId = crypto.randomUUID();
    const press = gate({ label: "dialog-held press", deadlineMs: 2000 });
    let pending: Promise<void> | undefined;
    try {
      await controller.handle({
        type: "cdp.command",
        requestId: attachId,
        command: {
          method: "Target.attachToTarget",
          parameters: { targetId: await page.targetId(), flatten: true },
        },
      });
      const attached = sink.messages.find(
        (message) => message.type === "cdp.result" && message.requestId === attachId,
      );
      if (attached?.type !== "cdp.result") throw new Error("Agent attachment never completed.");
      const { sessionId } = attached.result as { sessionId: string };
      page.cdpSession.responses.set(
        "Input.dispatchMouseEvent",
        async (parameters: Record<string, unknown> | undefined) => {
          if (parameters?.type === "mousePressed") await press.enter();
          return {};
        },
      );
      pending = controller.handle({
        type: "cdp.command",
        requestId: crypto.randomUUID(),
        command: {
          method: "Input.dispatchMouseEvent",
          sessionId,
          parameters: { type: "mousePressed", button: "left", buttons: 1, x: 30, y: 40 },
        },
      });
      await press.entered;
      page.cdpSession.emit("Page.javascriptDialogOpening", { message: "Held", type: "alert" });
      const detachId = crypto.randomUUID();
      await withTimeout(
        controller.handle({
          type: "cdp.command",
          requestId: detachId,
          command: { method: "Target.detachFromTarget", parameters: { sessionId } },
        }),
        1000,
        { timeoutError: () => new Error("Detach waited behind the dialog-held press.") },
      );
      expect(sink.messages).toContainEqual(
        expect.objectContaining({ type: "cdp.error", requestId: detachId }),
      );
      expect(cdpRouter.attachedTargetId(validClaims().sessionId, sessionId)).toBe(
        await page.targetId(),
      );
      page.cdpSession.emit("Page.javascriptDialogClosed", { result: false });
      press.release();
      await pending;
      await vi.waitFor(() =>
        expect(
          cdpRouter.attachedTargetId(validClaims().sessionId, sessionId),
          "Dialog-held input cleanup never completed the requested detach.",
        ).toBeNull(),
      );
      expect(
        sink.messages.filter((message) => "requestId" in message && message.requestId === detachId),
      ).toEqual([expect.objectContaining({ type: "cdp.error" })]);
    } finally {
      press.release();
      await pending;
      await controller.close();
      await ledger.close();
    }
  });

  it("allows Target.detachFromTarget when mouseReleased has already been dispatched and is held by a dialog", async () => {
    const controller = createController();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let pending: Promise<void> | undefined;
    try {
      await controller.start();
      const attachId = crypto.randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId: attachId,
        command: {
          method: "Target.attachToTarget",
          parameters: { targetId: await page.targetId(), flatten: true },
        },
      });
      const attached = sink.messages.find(
        (message) => message.type === "cdp.result" && message.requestId === attachId,
      );
      if (attached?.type !== "cdp.result") throw new Error("Agent attachment never completed.");
      const { sessionId } = attached.result as { sessionId: string };
      page.cdpSession.responses.set(
        "Input.dispatchMouseEvent",
        async (parameters: Record<string, unknown> | undefined) => {
          if (parameters?.type === "mouseReleased") {
            entered.resolve();
            await release.promise;
          }
          return {};
        },
      );
      await controller.handle({
        type: "cdp.command",
        requestId: crypto.randomUUID(),
        command: {
          method: "Input.dispatchMouseEvent",
          sessionId,
          parameters: { type: "mousePressed", button: "left", buttons: 1, x: 30, y: 40 },
        },
      });
      pending = controller.handle({
        type: "cdp.command",
        requestId: crypto.randomUUID(),
        command: {
          method: "Input.dispatchMouseEvent",
          sessionId,
          parameters: { type: "mouseReleased", button: "left", buttons: 0, x: 30, y: 40 },
        },
      });
      await entered.promise;
      page.cdpSession.emit("Page.javascriptDialogOpening", { message: "Delete?", type: "confirm" });
      const detachId = crypto.randomUUID();
      await withTimeout(
        controller.handle({
          type: "cdp.command",
          requestId: detachId,
          command: { method: "Target.detachFromTarget", parameters: { sessionId } },
        }),
        1000,
        { timeoutError: () => new Error("Detach waited behind dialog-held mouseReleased.") },
      );
      expect(sink.messages).toContainEqual(
        expect.objectContaining({ type: "cdp.result", requestId: detachId }),
      );
      expect(cdpRouter.attachedTargetId(validClaims().sessionId, sessionId)).toBeNull();
    } finally {
      release.resolve();
      await pending;
      await controller.close();
      await ledger.close();
    }
  });

  it("does not emit browser.error when a closing tab a viewer follows notifies its capture listener", async () => {
    const second = new FakePage();
    const listeners = new Set<() => void>();
    let capture: { width: number; height: number; rasterScale: number; revision: number } | null = {
      width: 1280,
      height: 720,
      rasterScale: 1,
      revision: 1,
    };
    Object.assign(second, {
      capture: {
        read: () => capture,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      applyGeometry: async () => undefined,
    });
    const originalClose = second.close.bind(second);
    second.close = async () => {
      // Simulate Electron's terminal close clearing capture and notifying listeners
      // before the renderer's close confirmation arrives.
      capture = null;
      for (const listener of listeners) listener();
      for (let turn = 0; turn < 10; turn += 1) await flushMicrotasks();
      await originalClose();
    };
    const controller = createController();
    try {
      await controller.start();
      vi.spyOn(context, "createPage").mockImplementationOnce(async () => {
        context.addPage(second);
        return second;
      });
      await controller.handle({ type: "surface.open", url: "https://example.test/closing" });
      await vi.waitFor(() => expect(ledger.snapshot()).toHaveLength(2));
      const secondId = ledger.surfaceIdForTarget(await second.targetId())!;
      expect(secondId).toBeDefined();
      await controller.handle({ type: "surface.activate", surfaceId: secondId });
      await controller.handle({ type: "stream.subscribe", surfaceId: secondId });
      await controller.handle({ type: "surface.close", surfaceId: secondId });
      for (let turn = 0; turn < 10; turn += 1) await flushMicrotasks();
      expect(sink.messages.filter((message) => message.type === "browser.error")).toEqual([]);
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it("closes an agent's tab or a person's tab without waiting on a held size write or drag cancel (X3)", async () => {
    const controller = createController();
    const heldSize = gate({ label: "agent-tab held size", deadlineMs: 2_000 });
    const heldPersonSize = gate({ label: "person-tab held size", deadlineMs: 2_000 });
    const heldDragCancel = gate({ label: "person-tab held drag cancel", deadlineMs: 2_000 });
    let pendingAgentViewport1: Promise<void> | undefined;
    let pendingAgentViewport2: Promise<void> | undefined;
    let pendingPersonViewport: Promise<void> | undefined;
    try {
      await controller.start();

      // 1. Agent opens a tab; view starts a size write that Chromium holds; agent closes the tab.
      const agentPage = new FakePage({ title: "Agent tab", url: "https://example.test/agent" });
      vi.spyOn(context, "createPage").mockImplementationOnce(async () => {
        context.addPage(agentPage);
        return agentPage;
      });
      const createId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId: createId,
        command: {
          method: "Target.createTarget",
          parameters: { url: "https://example.test/agent" },
        },
      });
      const created = sink.messages.find(
        (message) => message.type === "cdp.result" && message.requestId === createId,
      );
      if (created?.type !== "cdp.result") throw new Error("Target.createTarget failed");
      const agentTargetId = String((created.result as { targetId: string }).targetId);
      const agentSurfaceId = ledger.surfaceIdForTarget(agentTargetId)!;
      expect(agentSurfaceId).toBeDefined();

      agentPage.cdpSession.responses.set("Emulation.setDeviceMetricsOverride", () =>
        heldSize.enter(),
      );
      pendingAgentViewport1 = controller.handle({
        type: "viewport.follow",
        surfaceId: agentSurfaceId,
        width: 900,
        height: 650,
      });
      await heldSize.entered;
      pendingAgentViewport2 = controller.handle({
        type: "viewport.follow",
        surfaceId: agentSurfaceId,
        width: 880,
        height: 640,
      });

      const closeId = randomUUID();
      await withTimeout(
        controller.handle({
          type: "cdp.command",
          requestId: closeId,
          command: { method: "Target.closeTarget", parameters: { targetId: agentTargetId } },
        }),
        500,
        { timeoutError: () => new Error("Target.closeTarget waited on held viewport.follow") },
      );
      expect(
        sink.messages.find(
          (message) => message.type === "cdp.result" && message.requestId === closeId,
        ),
      ).toMatchObject({ type: "cdp.result", result: { success: true } });
      expect(ledger.snapshot().map((surface) => surface.id)).not.toContain(agentSurfaceId);

      // 2. Person tab has a held pointer drag and an in-flight size write; person closes it.
      const personPage = new FakePage({ title: "Person tab", url: "https://example.test/person" });
      vi.spyOn(context, "createPage").mockImplementationOnce(async () => {
        context.addPage(personPage);
        return personPage;
      });
      await controller.handle({ type: "surface.open", url: "https://example.test/person" });
      const personSurfaceId = ledger.surfaceIdForTarget(await personPage.targetId())!;
      expect(personSurfaceId).toBeDefined();
      const personViewport = ledger.viewportOf(personSurfaceId)!;
      await controller.handle({
        type: "input.pointer",
        action: "down",
        button: "left",
        surfaceId: personSurfaceId,
        viewportWidth: personViewport.width,
        viewportHeight: personViewport.height,
        x: 0.25,
        y: 0.25,
        producerId: "00000000-0000-4000-8000-000000000001",
      });
      personPage.cdpSession.responses.set("Input.cancelDragging", () => heldDragCancel.enter());
      personPage.cdpSession.responses.set("Emulation.setDeviceMetricsOverride", () =>
        heldPersonSize.enter(),
      );
      pendingPersonViewport = controller.handle({
        type: "viewport.follow",
        surfaceId: personSurfaceId,
        width: 840,
        height: 600,
      });
      await heldDragCancel.entered;

      await withTimeout(
        controller.handle({ type: "surface.close", surfaceId: personSurfaceId }),
        500,
        { timeoutError: () => new Error("surface.close waited on held size/drag cleanup") },
      );
      expect(ledger.snapshot().map((surface) => surface.id)).not.toContain(personSurfaceId);

      heldSize.release();
      heldDragCancel.release();
      heldPersonSize.release();
      await Promise.all([pendingAgentViewport1, pendingAgentViewport2, pendingPersonViewport]);
      expect(sink.messages.filter((message) => message.type === "browser.error")).toEqual([]);
    } finally {
      heldSize.release();
      heldDragCancel.release();
      heldPersonSize.release();
      await Promise.allSettled([
        pendingAgentViewport1,
        pendingAgentViewport2,
        pendingPersonViewport,
      ]);
      await controller.close();
      await ledger.close();
    }
  });

  it("keeps a script detach pending while input cleanup is blocked by a dialog", async () => {
    const controller = createController();
    const scriptAttachmentId = randomUUID();
    const replyBudget = { maxBytes: 4096, maxDepth: 8, maxEntries: 64 };
    const press = Promise.withResolvers<void>();
    const releasePress = Promise.withResolvers<void>();
    let pressing: Promise<void> | undefined;
    let detaching: Promise<void> | undefined;
    try {
      await controller.start();
      const targetId = await page.targetId();
      cdpRouter.openScriptAttachment(
        validClaims().sessionId,
        scriptAttachmentId,
        targetId,
        replyBudget,
        () => undefined,
      );
      const send = (
        requestId: string,
        command: { method: string; parameters: Record<string, unknown>; sessionId?: string },
      ) =>
        controller.handle({
          type: "cdp.command",
          requestId,
          scriptAttachmentId,
          replyBudget,
          command,
        });
      const attachId = randomUUID();
      await send(attachId, { method: "Target.attachToTarget", parameters: { targetId } });
      const attached = sink.messages.find(
        (message) => message.type === "cdp.result" && message.requestId === attachId,
      );
      if (attached?.type !== "cdp.result" || typeof attached.result.sessionId !== "string")
        throw new Error("Script attachment did not return a session ID.");
      const { sessionId } = attached.result;
      page.cdpSession.responses.set(
        "Input.dispatchMouseEvent",
        async (parameters: Record<string, unknown> | undefined) => {
          if (parameters?.type === "mousePressed") {
            press.resolve();
            await releasePress.promise;
          }
          return {};
        },
      );
      pressing = send(randomUUID(), {
        method: "Input.dispatchMouseEvent",
        sessionId,
        parameters: { type: "mousePressed", button: "left", buttons: 1, x: 30, y: 40 },
      });
      await press.promise;
      page.cdpSession.emit("Page.javascriptDialogOpening", { message: "Held", type: "alert" });
      const detachId = randomUUID();
      detaching = send(detachId, { method: "Target.detachFromTarget", parameters: { sessionId } });
      const cancelId = randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId: cancelId,
        scriptAttachmentId,
        command: {
          method: browserHostMethods.cancelScriptCommand,
          parameters: { requestId: detachId },
        },
      });
      const replies = () =>
        sink.messages.filter((message) => "requestId" in message && message.requestId === detachId);
      expect(replies()).toEqual([]);
      page.cdpSession.emit("Page.javascriptDialogClosed", { result: false });
      releasePress.resolve();
      await Promise.all([pressing, detaching]);
      expect(replies()).toEqual([expect.objectContaining({ type: "cdp.result" })]);
      expect(
        cdpRouter.attachedTargetId(validClaims().sessionId, sessionId, scriptAttachmentId),
      ).toBeNull();
    } finally {
      page.cdpSession.emit("Page.javascriptDialogClosed", { result: false });
      releasePress.resolve();
      await Promise.allSettled([pressing, detaching]);
      await controller.close();
      await ledger.close();
    }
  });

  it("clears only the producer's own hover and never interrupts a held drag", async () => {
    const controller = createController();
    await controller.start();
    const point = {
      type: "input.pointer",
      button: "none",
      surfaceId: activeSurfaceId(),
      viewportWidth: 1280,
      viewportHeight: 720,
      x: 0.5,
      y: 0.5,
    } as const;
    const first = "00000000-0000-4000-8000-000000000001";
    const second = "00000000-0000-4000-8000-000000000002";
    try {
      await controller.handle({ ...point, action: "move", producerId: first });
      await controller.handle({ ...point, action: "leave", producerId: second });
      expect(commandsNamed("Input.dispatchMouseEvent", page)).toHaveLength(1);
      await controller.handle({ ...point, action: "leave", producerId: first });
      expect(commandsNamed("Input.dispatchMouseEvent", page).at(-1)?.parameters).toMatchObject({
        type: "mouseMoved",
        button: "none",
        buttons: 0,
        x: -1,
        y: -1,
      });
      await controller.handle({ ...point, action: "down", button: "left", producerId: first });
      const count = commandsNamed("Input.dispatchMouseEvent", page).length;
      await controller.handle({ ...point, action: "leave", producerId: first });
      expect(commandsNamed("Input.dispatchMouseEvent", page)).toHaveLength(count);
      expect(sink.messages.filter((message) => message.type === "browser.error")).toEqual([]);
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it("ends the hover of a viewer that is gone, and nobody else's", async () => {
    const controller = createController();
    await controller.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const surfaceId = activeSurfaceId();
    const first = "00000000-0000-4000-8000-000000000001";
    const second = "00000000-0000-4000-8000-000000000002";
    let inputGeneration = 0;
    const move = (producerId: string) =>
      controller.handle({
        type: "input.pointer",
        action: "move",
        button: "none",
        surfaceId,
        viewportWidth: 1280,
        viewportHeight: 720,
        x: 0.5,
        y: 0.5,
        producerId,
        inputGeneration: ++inputGeneration,
      });
    const cancel = (producerId: string, how: { ended?: true; releaseViewport?: true } = {}) =>
      controller.handle({
        type: "input.cancel",
        producerId,
        inputGeneration,
        ...(how.releaseViewport ? { surfaceId } : {}),
        ...how,
      });
    const left = () =>
      commandsNamed("Input.dispatchMouseEvent", page).filter(({ parameters }) => {
        const { x, y } = parameters as { x: number; y: number };
        return x === -1 && y === -1;
      }).length;
    try {
      await move(first);
      // Its window lost focus: it still points at the page.
      await cancel(first);
      expect(left()).toBe(0);
      await move(first);
      await cancel(second, { ended: true });
      expect(left()).toBe(0);
      // A viewer that only hovers sends nothing for a while, and then its connection ends.
      await vi.advanceTimersByTimeAsync(250);
      await cancel(first, { ended: true });
      expect(left()).toBe(1);
      // It shows another tab now.
      await move(second);
      await cancel(second, { releaseViewport: true });
      expect(left()).toBe(2);
      // Somebody else moved over the page since: another viewer, or the person at its own window.
      await move(first);
      await move(second);
      await cancel(first, { ended: true });
      expect(left()).toBe(2);
      Object.assign(page, { ownPointerHovers: () => true });
      await cancel(second, { ended: true });
      expect(left()).toBe(2);
      Object.assign(page, { ownPointerHovers: undefined });
      // It lost focus and left while its own move was still under way.
      await Promise.all([move(first), cancel(first), cancel(first, { ended: true })]);
      expect(left()).toBe(3);
      // It comes back and presses at once: the press is of the page it came back to, and is held.
      await move(first);
      await vi.advanceTimersByTimeAsync(250);
      const leaving = cancel(first, { releaseViewport: true });
      const press = {
        type: "input.pointer",
        button: "left",
        surfaceId,
        viewportWidth: 1280,
        viewportHeight: 720,
        x: 0.5,
        y: 0.5,
        producerId: first,
        inputGeneration: ++inputGeneration,
      } as const;
      await Promise.all([leaving, controller.handle({ ...press, action: "down" })]);
      expect(left()).toBe(4);
      const last = () => commandsNamed("Input.dispatchMouseEvent", page).at(-1)?.parameters;
      expect(last()).toMatchObject({ type: "mousePressed" });
      await controller.handle({ ...press, action: "up" });
      expect(last()).toMatchObject({ type: "mouseReleased" });
    } finally {
      vi.useRealTimers();
      Object.assign(page, { ownPointerHovers: undefined });
      await controller.close();
      await ledger.close();
    }
  });

  it("shares overlapping resize and takeover cleanup before admitting the replacement press", async () => {
    const controller = createController();
    await controller.start();
    const surfaceId = activeSurfaceId();
    const press = {
      type: "input.pointer",
      action: "down",
      button: "left",
      surfaceId,
      viewportWidth: 1280,
      viewportHeight: 720,
      x: 0.25,
      y: 0.25,
      producerId: "00000000-0000-4000-8000-000000000001",
    } as const;
    const cancellation = gate({ label: "overlapping drag cleanup", deadlineMs: 2000 });
    page.cdpSession.responses.set("Input.cancelDragging", () => cancellation.enter());
    let resize: Promise<void> | undefined;
    let takeover: Promise<void> | undefined;
    try {
      await controller.handle(press);
      resize = controller.prepareResize(surfaceId);
      await cancellation.entered;
      takeover = controller.handle({
        ...press,
        producerId: "00000000-0000-4000-8000-000000000002",
      });
      await flushMicrotasks();
      expect(commandsNamed("Input.cancelDragging", page)).toHaveLength(1);
      expect(commandsNamed("Input.dispatchMouseEvent", page)).toHaveLength(1);
      cancellation.release();
      await Promise.all([resize, takeover]);
      expect(
        commandsNamed("Input.dispatchMouseEvent", page).map((entry) => entry.parameters?.type),
      ).toEqual(["mousePressed", "mouseReleased", "mousePressed"]);
    } finally {
      cancellation.release();
      await Promise.all([resize, takeover]);
      await controller.close();
      await ledger.close();
    }
  });

  it("awaits drag cancellation and fences takeover when cancellation fails", async () => {
    const controller = createController();
    await controller.start();
    const surfaceId = activeSurfaceId();
    const press = {
      type: "input.pointer",
      action: "down",
      button: "left",
      surfaceId,
      viewportWidth: 1280,
      viewportHeight: 720,
      x: 0.25,
      y: 0.25,
      producerId: "00000000-0000-4000-8000-000000000001",
    } as const;
    const cancellation = gate({ label: "drag cancellation", deadlineMs: 2000 });
    page.cdpSession.responses.set("Input.cancelDragging", async () => {
      await cancellation.enter();
      throw new Error("cancel failed");
    });
    try {
      await controller.handle(press);
      const takeover = controller.handle({
        ...press,
        producerId: "00000000-0000-4000-8000-000000000002",
      });
      await cancellation.entered;
      expect(commandsNamed("Input.dispatchMouseEvent", page)).toHaveLength(1);
      cancellation.release();
      await takeover;
      expect(commandsNamed("Input.dispatchMouseEvent", page)).toHaveLength(1);
      expect(sink.messages).toContainEqual(expect.objectContaining({ type: "browser.error" }));
      page.cdpSession.responses.delete("Input.cancelDragging");
      await controller.handle({ ...press, producerId: "00000000-0000-4000-8000-000000000002" });
      expect(commandsNamed("Input.dispatchMouseEvent", page).at(-1)?.parameters?.type).toBe(
        "mousePressed",
      );
    } finally {
      cancellation.release();
      page.cdpSession.responses.delete("Input.cancelDragging");
      await controller.close();
      await ledger.close();
    }
  });

  it.each(["resize", "detach"] as const)(
    "cleans up an agent drag on its originating CDP session (%s)",
    async (cleanup) => {
      const agent = new FakeCdpSession();
      vi.spyOn(page, "agentCdp").mockResolvedValue(agent);
      const controller = createController();
      await controller.start();
      const attachId = crypto.randomUUID();
      try {
        await controller.handle({
          type: "cdp.command",
          requestId: attachId,
          command: {
            method: "Target.attachToTarget",
            parameters: { targetId: await page.targetId(), flatten: true },
          },
        });
        const attached = sink.messages.find(
          (message) => message.type === "cdp.result" && message.requestId === attachId,
        );
        if (attached?.type !== "cdp.result") throw new Error("Agent attachment never completed.");
        const { sessionId } = attached.result as { sessionId: string };
        await controller.handle({
          type: "cdp.command",
          requestId: crypto.randomUUID(),
          command: {
            method: "Input.dispatchMouseEvent",
            sessionId,
            parameters: { type: "mousePressed", button: "left", buttons: 1, x: 30, y: 40 },
          },
        });
        if (cleanup === "resize")
          await controller.handle({
            type: "viewport.set",
            surfaceId: activeSurfaceId(),
            width: 900,
            height: 600,
          });
        else
          await controller.handle({
            type: "cdp.command",
            requestId: crypto.randomUUID(),
            command: { method: "Target.detachFromTarget", parameters: { sessionId } },
          });
        expect(agent.sent.filter((entry) => entry.method.startsWith("Input."))).toMatchObject([
          { method: "Input.dispatchMouseEvent", parameters: { type: "mousePressed" } },
          { method: "Input.cancelDragging" },
          { method: "Input.dispatchMouseEvent", parameters: { type: "mouseReleased" } },
        ]);
        expect(commandsNamed("Input.dispatchMouseEvent", page)).toHaveLength(0);
      } finally {
        await controller.close();
        await ledger.close();
      }
    },
  );

  it("releases held pointer buttons and keys before another viewer resizes", async () => {
    const controller = createController();
    await controller.start();
    const surfaceId = activeSurfaceId();
    await controller.handle({
      action: "down",
      button: "left",
      surfaceId,
      type: "input.pointer",
      viewportHeight: 720,
      viewportWidth: 1_280,
      x: 0.25,
      y: 0.25,
    });

    await controller.handle({
      action: "down",
      code: "KeyA",
      key: "a",
      modifiers: [],
      surfaceId,
      type: "input.key",
    });
    const before = page.cdpSession.sent.length;
    await controller.handle({
      height: 600,
      surfaceId,
      type: "viewport.set",
      width: 900,
      producerId: randomUUID(),
    });
    expect(
      page.cdpSession.sent
        .slice(before)
        .filter(
          ({ method }) =>
            method === "Input.dispatchKeyEvent" ||
            method === "Input.dispatchMouseEvent" ||
            method === "Emulation.setDeviceMetricsOverride",
        ),
    ).toMatchObject([
      { method: "Input.dispatchMouseEvent", parameters: { type: "mouseReleased" } },
      { method: "Input.dispatchKeyEvent", parameters: { type: "keyUp", code: "KeyA" } },
      { method: "Emulation.setDeviceMetricsOverride", parameters: { width: 900, height: 600 } },
    ]);
    const pointerEvents = commandsNamed("Input.dispatchMouseEvent", page).map(
      (entry) => entry.parameters,
    );
    expect(pointerEvents.slice(0, 2)).toEqual([
      expect.objectContaining({ button: "left", buttons: 1, type: "mousePressed" }),
      expect.objectContaining({
        button: "left",
        buttons: 0,
        type: "mouseReleased",
        x: 320,
        y: 180,
      }),
    ]);

    // The first viewer can still send its old pointer-up, but the gesture is
    // already over, so the release names a button no longer held and is
    // dropped without disturbing the controller's cleared held state.
    await controller.handle({
      action: "up",
      button: "left",
      surfaceId,
      type: "input.pointer",
      viewportHeight: 720,
      viewportWidth: 1_280,
      x: 0.25,
      y: 0.25,
    });
    await controller.handle({
      action: "move",
      button: "none",
      surfaceId,
      type: "input.pointer",
      viewportHeight: 600,
      viewportWidth: 900,
      x: 0.5,
      y: 0.5,
    });
    expect(command("Input.dispatchMouseEvent", page)?.parameters).toMatchObject({
      button: "none",
      buttons: 0,
      type: "mouseMoved",
    });
    expect(sink.messages.filter((message) => message.type === "browser.error")).toHaveLength(0);
    await controller.close();
    await ledger.close();
  });

  it("silently drops keys and pastes aimed at a surface that is no longer active", async () => {
    const controller = createController();
    await controller.start();
    const originalSurfaceId = activeSurfaceId();
    await controller.handle({ type: "surface.open" });
    await flushMicrotasks();
    expect(activeSurfaceId()).not.toBe(originalSurfaceId);

    await controller.handle({
      action: "down",
      code: "KeyA",
      key: "a",
      modifiers: [],
      surfaceId: originalSurfaceId,
      type: "input.key",
    });
    await controller.handle({
      surfaceId: originalSurfaceId,
      text: "pasted",
      type: "clipboard.paste",
      contextId: crypto.randomUUID(),
    });

    const opened = context.pages().at(-1);
    if (!(opened instanceof FakePage) || opened === page) throw new Error("Missing opened page");
    expect(commandsNamed("Input.dispatchKeyEvent", page)).toHaveLength(0);
    expect(commandsNamed("Input.dispatchKeyEvent", opened)).toHaveLength(0);
    expect(commandsNamed("Input.insertText", page)).toHaveLength(0);
    expect(commandsNamed("Input.insertText", opened)).toHaveLength(0);
    expect(sink.messages.filter((message) => message.type === "browser.error")).toHaveLength(0);
    await controller.close();
    await ledger.close();
  });

  it("drops a release for a button this session never saw pressed", async () => {
    const controller = createController();
    await controller.start();
    await controller.handle({
      action: "up",
      button: "left",
      surfaceId: activeSurfaceId(),
      type: "input.pointer",
      viewportHeight: 720,
      viewportWidth: 1_280,
      x: 0.5,
      y: 0.5,
    });

    expect(commandsNamed("Input.dispatchMouseEvent", page)).toHaveLength(0);
    expect(sink.messages.filter((message) => message.type === "browser.error")).toHaveLength(0);
    await controller.close();
    await ledger.close();
  });

  it("releases a held press on the page that took it when the person opens another tab", async () => {
    const controller = createController();
    await controller.start();
    await controller.handle({
      action: "down",
      button: "left",
      surfaceId: activeSurfaceId(),
      type: "input.pointer",
      viewportHeight: 720,
      viewportWidth: 1_280,
      x: 0.25,
      y: 0.25,
    });
    await controller.handle({ type: "surface.open" });
    await flushMicrotasks();
    const opened = context.pages().at(-1);
    if (!(opened instanceof FakePage) || opened === page) throw new Error("Missing opened page");
    expect(activeSurfaceId()).not.toBe(ledger.snapshot()[0]?.id);

    // Sizing the new tab never reaches the page that took the press.
    await controller.handle({
      height: 600,
      surfaceId: activeSurfaceId(),
      type: "viewport.set",
      width: 900,
    });

    expect(
      commandsNamed("Input.dispatchMouseEvent", page).map((entry) => entry.parameters),
    ).toEqual([
      expect.objectContaining({ button: "left", buttons: 1, type: "mousePressed" }),
      expect.objectContaining({
        button: "left",
        buttons: 0,
        type: "mouseReleased",
        x: 320,
        y: 180,
      }),
    ]);
    expect(commandsNamed("Input.dispatchMouseEvent", opened)).toHaveLength(0);
    expect(sink.messages.filter((message) => message.type === "browser.error")).toHaveLength(0);
    await controller.close();
    await ledger.close();
  });

  it("dispatches editing keys with virtual key codes so they act without generated text", async () => {
    const controller = createController();
    await controller.start();
    const surfaceId = activeSurfaceId();
    const keyEvents: BrowserClientMessage[] = [
      {
        action: "down",
        code: "Backspace",
        key: "Backspace",
        modifiers: [],
        surfaceId,
        type: "input.key",
      },
      {
        action: "up",
        code: "Backspace",
        key: "Backspace",
        modifiers: [],
        surfaceId,
        type: "input.key",
      },
      {
        action: "down",
        code: "Enter",
        key: "Enter",
        modifiers: [],
        surfaceId,
        type: "input.key",
      },
      {
        action: "down",
        code: "KeyA",
        key: "a",
        modifiers: [],
        surfaceId,
        text: "a",
        type: "input.key",
      },
    ];
    for (const event of keyEvents) await controller.handle(event);

    const dispatched = commandsNamed("Input.dispatchKeyEvent", page).map(
      (entry) => entry.parameters,
    );
    expect(dispatched).toEqual([
      expect.objectContaining({
        key: "Backspace",
        type: "rawKeyDown",
        windowsVirtualKeyCode: 8,
      }),
      expect.objectContaining({ key: "Backspace", type: "keyUp", windowsVirtualKeyCode: 8 }),
      expect.objectContaining({
        key: "Enter",
        text: "\r",
        type: "keyDown",
        windowsVirtualKeyCode: 13,
      }),
      expect.objectContaining({ key: "a", text: "a", type: "keyDown", windowsVirtualKeyCode: 65 }),
    ]);
    await controller.close();
    await ledger.close();
  });

  async function attachInputAgent(controller: BrowserController, source: string) {
    const attachment = randomUUID();
    const budget = { maxBytes: 4096, maxDepth: 8, maxEntries: 64 };
    const agent = (
      requestId: string,
      command: Extract<BrowserClientMessage, { type: "cdp.command" }>["command"],
    ) =>
      controller.handle({
        type: "cdp.command",
        requestId,
        scriptAttachmentId: attachment,
        command,
        ...(source === "budgeted agent" ? { replyBudget: budget } : {}),
      });
    let channel = "";
    if (source !== "viewer") {
      const targetId = await page.targetId();
      cdpRouter.openScriptAttachment(
        validClaims().sessionId,
        attachment,
        targetId,
        budget,
        () => {},
      );
      const attachId = randomUUID();
      await agent(attachId, { method: "Target.attachToTarget", parameters: { targetId } });
      const response = sink.messages.find(
        (m) => m.type === "cdp.result" && m.requestId === attachId,
      );
      if (response?.type !== "cdp.result" || typeof response.result.sessionId !== "string")
        throw new Error("Missing agent channel.");
      channel = response.result.sessionId;
    }
    return { agent, channel };
  }

  it.each(["key cancel", "button cancel", "leave", "advert", "missing"])(
    "keeps input ordered when a frame disappears during %s",
    async (kind) => {
      const controller = createController(
        undefined,
        {},
        validClaims({ editingVersion: 2, clipboard: false }),
      );
      const cdp = page.cdpSession;
      const reply = Promise.withResolvers<unknown>();
      await controller.start();
      try {
        await flushMicrotasks();
        const surfaceId = activeSurfaceId(),
          producerId = randomUUID();
        const key = {
          type: "input.key" as const,
          action: "down" as const,
          surfaceId,
          producerId,
          key: "Enter",
          code: "Enter",
          modifiers: [],
        };
        const pointer = {
          type: "input.pointer" as const,
          surfaceId,
          producerId,
          x: 0.1,
          y: 0.1,
          viewportWidth: 1280,
          viewportHeight: 720,
        };
        const press = { ...pointer, action: "down" as const, button: "left" as const };
        const missing = kind === "advert" || kind === "missing";
        if (kind === "key cancel") await controller.handle(key);
        else if (kind === "leave")
          await controller.handle({ ...pointer, action: "move", button: "none" });
        else if (!missing) await controller.handle(press);
        cdp.responses.set("DOM.getFrameOwner", () => {
          if (missing) throw new Error("Frame gone");
          return { backendNodeId: 1 };
        });
        cdp.responses.set("DOM.getBoxModel", {
          model: { content: [0, 0, 400, 0, 400, 600, 0, 600] },
        });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const sent: unknown[] = [];
        cdp.responses.set("Input.dispatchMouseEvent", (p: Record<string, unknown> | undefined) => {
          sent.push(p?.type);
          return reply.promise;
        });
        cdp.responses.set("Input.dispatchKeyEvent", (p: Record<string, unknown> | undefined) => {
          sent.push(p?.key);
          return p?.key === "Enter" ? reply.promise : {};
        });
        const pending = controller.handle(
          missing
            ? press
            : kind === "leave"
              ? { ...pointer, action: "leave", button: "none" }
              : { type: "input.cancel", surfaceId, producerId },
        );
        const next = controller.handle({
          ...key,
          producerId: missing ? producerId : randomUUID(),
          key: "x",
          code: "KeyX",
        });
        await flushMicrotasks();
        expect(sent).toHaveLength(1);
        cdp.emit("Page.frameDetached", { frameId: "child", reason: "remove" });
        await flushMicrotasks();
        if (missing) {
          await vi.advanceTimersByTimeAsync(kind === "advert" ? 50 : 999);
          expect([...sent]).toEqual(["mousePressed"]);
          if (kind === "advert") reply.resolve({});
          else await vi.advanceTimersByTimeAsync(1);
          await flushMicrotasks();
        }
        expect([...sent]).toEqual([
          kind === "key cancel"
            ? "Enter"
            : kind === "leave"
              ? "mouseMoved"
              : missing
                ? "mousePressed"
                : "mouseReleased",
          "x",
        ]);
        await Promise.all([pending, next]);
        expect(sink.messages.filter((m) => m.type === "browser.error")).toEqual([]);
      } finally {
        vi.useRealTimers();
        reply.resolve({});
        await controller.close();
        await ledger.close();
      }
    },
  );

  it.each(
    ["move", "wheel", "drag", "up", "down"].flatMap((action) =>
      ["viewer", "budgeted agent"].map((source) => ({ action, source })),
    ),
  )(
    "releases a pending $action only when its frame leaves ($source)",
    async ({ action, source }) => {
      const controller = createController(
        undefined,
        {},
        validClaims({ editingVersion: 2, clipboard: false }),
      );
      const cdp = page.cdpSession;
      const reply = Promise.withResolvers<unknown>();
      await controller.start();
      try {
        await flushMicrotasks();
        const base = {
          surfaceId: activeSurfaceId(),
          producerId: randomUUID(),
          x: 0.1,
          y: 0.1,
          viewportWidth: 1280,
          viewportHeight: 720,
        };
        const down = {
          ...base,
          type: "input.pointer" as const,
          action: "down" as const,
          button: "left" as const,
        };
        const { agent, channel } = await attachInputAgent(controller, source);
        const mouse = (id: string, type: string) =>
          agent(id, {
            method: "Input.dispatchMouseEvent",
            sessionId: channel,
            parameters: {
              type,
              x: action === "drag" && type === "mouseMoved" ? 900 : 128,
              y: 72,
              button: type === "mousePressed" || type === "mouseReleased" ? "left" : "none",
              ...(type === "mouseWheel" ? { deltaX: 0, deltaY: 25 } : {}),
            },
          });
        if (action === "drag" || action === "up")
          await (channel ? mouse(randomUUID(), "mousePressed") : controller.handle(down));
        const box = vi.fn((p: Record<string, unknown> | undefined) => ({
          backendNodeId: p?.frameId === "other" ? 1 : 2,
        }));
        cdp.responses.set("DOM.getFrameOwner", box);
        cdp.responses.set("DOM.getBoxModel", (p: Record<string, unknown> | undefined) => ({
          model: {
            content:
              p?.backendNodeId === 1
                ? [800, 0, 1000, 0, 1000, 600, 800, 600]
                : [0, 0, 400, 0, 400, 600, 0, 600],
          },
        }));
        cdp.responses.set("Input.dispatchMouseEvent", () => reply.promise);
        const id = randomUUID();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const pending = channel
          ? mouse(
              id,
              action === "wheel"
                ? "mouseWheel"
                : action === "down"
                  ? "mousePressed"
                  : action === "up"
                    ? "mouseReleased"
                    : "mouseMoved",
            )
          : controller.handle(
              action === "wheel"
                ? { ...base, type: "input.wheel", deltaX: 0, deltaY: 25 }
                : action === "down" || action === "up"
                  ? { ...down, action }
                  : {
                      ...base,
                      type: "input.pointer",
                      action: "move",
                      button: "none",
                      x: action === "drag" ? 0.7 : base.x,
                    },
            );
        await flushMicrotasks();
        expect(box).not.toHaveBeenCalled();
        let ended = false;
        void pending.then(() => {
          ended = true;
        });
        const navigate = (id: string) =>
          cdp.emit("Page.frameNavigated", { frame: { id, parentId: "main" } });
        navigate("other");
        await flushMicrotasks();
        expect(ended).toBe(false);
        navigate("child");
        await flushMicrotasks();
        if (channel) {
          expect(ended).toBe(false);
          await vi.advanceTimersByTimeAsync(1000);
        }
        expect(ended).toBe(true);
        expect(sink.messages.filter((m) => m.type === "browser.error")).toEqual([]);
        if (channel) {
          const answer = sink.messages.find((m) => m.type === "cdp.error" && m.requestId === id);
          if (answer?.type !== "cdp.error") throw new Error("Missing unknown mouse outcome.");
          expect(answer.error.unsent).toBeUndefined();
          expect(answer.error.retryable).toBe(false);
        }
        reply.resolve({});
        if (channel)
          await agent(randomUUID(), { method: browserHostMethods.closeScriptAttachment });
        else
          await controller.handle({
            type: "input.cancel",
            surfaceId: base.surfaceId,
            producerId: base.producerId,
          });
        if (action === "up")
          expect(
            commandsNamed("Input.dispatchMouseEvent", page).filter(
              (c) => c.parameters?.type === "mouseReleased",
            ),
          ).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        reply.resolve({});
        await controller.close();
        await ledger.close();
      }
    },
  );

  it.each(
    ["main", "navigate", "detach", "cleared", "button", "removed", "unknown", "committed"].flatMap(
      (end) => ["viewer", "agent", "budgeted agent"].map((source) => ({ end, source })),
    ),
  )(
    "unblocks input when the focused frame leaves during keyUp ($end, $source)",
    async ({ end, source }) => {
      const controller = createController(
        undefined,
        {},
        validClaims({ editingVersion: 2, clipboard: false }),
      );
      const cdp = page.cdpSession;
      const sessionId = "child-session";
      const local = end === "main" || end === "removed";
      const emit = (method: string, params: unknown) =>
        local
          ? cdp.emit(method, params)
          : cdp.emit("Target.receivedMessageFromTarget", {
              sessionId,
              message: JSON.stringify({ method, params }),
            });
      let world: Record<string, unknown> = {};
      cdp.responses.set(
        "Target.sendMessageToTarget",
        (parameters: Record<string, unknown> | undefined) => {
          const { id, method, params } = JSON.parse(String(parameters?.message));
          if (
            method === "Runtime.addBinding" &&
            params.executionContextName?.startsWith("opensteer-editing-")
          )
            world = params;
          cdp.emit("Target.receivedMessageFromTarget", {
            sessionId,
            message: JSON.stringify({
              id,
              result: { frameTree: { frame: { id: "child" } }, identifier: "script" },
            }),
          });
          return {};
        },
      );
      const reply = Promise.withResolvers<unknown>();
      const nextReply = Promise.withResolvers<unknown>();
      await controller.start();
      try {
        await flushMicrotasks();
        if (local)
          world = cdp.sent.find(
            (entry) =>
              entry.method === "Runtime.addBinding" &&
              String(entry.parameters?.executionContextName).startsWith("opensteer-editing-"),
          )!.parameters!;
        else cdp.emit("Target.attachedToTarget", { sessionId, targetInfo: { type: "iframe" } });
        await flushMicrotasks();
        expect(world.name).toBeDefined();
        const frameId = end === "main" ? "main" : "child";
        emit("Runtime.executionContextCreated", {
          context: {
            id: 7,
            uniqueId: randomUUID(),
            name: world.executionContextName,
            origin: "https://example.test",
            auxData: { frameId, isDefault: false },
          },
        });
        if (end !== "unknown")
          emit("Runtime.bindingCalled", {
            name: world.name,
            executionContextId: 7,
            payload: JSON.stringify(
              end === "button"
                ? { fieldId: null, field: null, caret: null, focused: true }
                : {
                    fieldId: "password",
                    field: { kind: "text", multiline: false, sensitive: true },
                    caret: null,
                  },
            ),
          });
        await flushMicrotasks();
        const key = {
          type: "input.key" as const,
          surfaceId: activeSurfaceId(),
          key: "Enter",
          code: "Enter",
          modifiers: [],
          producerId: randomUUID(),
        };
        const { agent, channel } = await attachInputAgent(controller, source);
        const upId = randomUUID();
        const enter = (action: "up" | "down") =>
          source === "viewer"
            ? controller.handle({ ...key, action })
            : agent(action === "up" ? upId : randomUUID(), {
                method: "Input.dispatchKeyEvent",
                sessionId: channel,
                parameters: {
                  type: action === "down" ? "keyDown" : "keyUp",
                  key: "Enter",
                  code: "Enter",
                },
              });
        await enter("down");
        const sent: unknown[] = [];
        cdp.responses.set(
          "Input.dispatchKeyEvent",
          (params: Record<string, unknown> | undefined) => {
            sent.push(params?.key);
            return params?.key === "Enter" ? reply.promise : nextReply.promise;
          },
        );
        if (end === "cleared") emit("Runtime.executionContextsCleared", {});
        if (end === "committed") {
          emit("Runtime.executionContextsCleared", {});
          emit("Page.frameNavigated", { frame: { id: frameId } });
        }
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const up = enter("up");
        const next = () => controller.handle({ ...key, action: "down", key: "x", code: "KeyX" });
        const queued = end === "main" ? undefined : next();
        await flushMicrotasks();
        if (end !== "unknown" && end !== "committed")
          emit("Page.frameNavigated", { frame: { id: "other", parentId: "child" } });
        await flushMicrotasks();
        // The old widget can still receive a key between the first clear and commit.
        emit("Runtime.executionContextsCleared", {});
        await flushMicrotasks();
        expect([...sent]).toEqual(["Enter"]);
        if (end === "detach") cdp.emit("Target.detachedFromTarget", { sessionId });
        else if (end === "committed")
          emit("Runtime.executionContextCreated", {
            context: {
              id: 10,
              name: "",
              uniqueId: randomUUID(),
              origin: "https://example.test",
              auxData: { frameId, isDefault: true, type: "default" },
            },
          });
        else if (end === "removed") emit("Page.frameDetached", { frameId, reason: "remove" });
        else emit("Page.frameNavigated", { frame: { id: frameId } });
        await flushMicrotasks();
        const following = queued ?? next();
        await flushMicrotasks();
        expect([...sent]).toEqual(["Enter", "x"]);
        if (channel) {
          const replies = () =>
            sink.messages.filter(
              (m) => (m.type === "cdp.error" || m.type === "cdp.result") && m.requestId === upId,
            );
          expect(replies()).toEqual([]);
          if (end === "main") {
            await vi.advanceTimersByTimeAsync(50);
            reply.resolve({});
            await flushMicrotasks();
            expect(replies()).toMatchObject([{ type: "cdp.result", result: {} }]);
          } else {
            await vi.advanceTimersByTimeAsync(999);
            expect(replies()).toEqual([]);
            await vi.advanceTimersByTimeAsync(1);
            const answer = sink.messages.find(
              (m) => m.type === "cdp.error" && m.requestId === upId,
            );
            if (answer?.type !== "cdp.error") throw new Error("Missing unknown key outcome.");
            expect(answer.error).toMatchObject({
              retryable: false,
              message: "The page went on before the browser confirmed the key.",
            });
            expect(answer.error.unsent).toBeUndefined();
          }
          // Closing the physical channel waits for all its work, even after a logical detach.
          const before = cdp.detachCount;
          const closed = agent(randomUUID(), {
            method: "Target.detachFromTarget",
            parameters: { sessionId: channel },
          }).then(() => agent(randomUUID(), { method: browserHostMethods.closeScriptAttachment }));
          await flushMicrotasks();
          expect(cdp.detachCount).toBe(before + 1);
          await closed;
        }
        await up;
        let finished = false;
        void following.then(() => {
          finished = true;
        });
        if (end === "detach") reply.reject(new Error("late reply"));
        else reply.resolve({});
        await flushMicrotasks();
        expect(finished).toBe(false);
        nextReply.resolve({});
        await following;
        const clicks: unknown[] = [];
        cdp.responses.set(
          "Input.dispatchMouseEvent",
          (params: Record<string, unknown> | undefined) => {
            clicks.push(params?.type);
            return {};
          },
        );
        for (const action of ["down", "up"] as const)
          await controller.handle({
            type: "input.pointer",
            surfaceId: key.surfaceId,
            producerId: key.producerId,
            action,
            button: "left",
            x: 0.5,
            y: 0.5,
            viewportWidth: 1280,
            viewportHeight: 720,
          });
        expect(clicks).toEqual(["mousePressed", "mouseReleased"]);
        expect(sink.messages.filter((message) => message.type === "browser.error")).toEqual([]);
        await controller.handle({
          type: "input.cancel",
          surfaceId: key.surfaceId,
          producerId: key.producerId,
        });
        expect(sent).toEqual(["Enter", "x", "x"]);
      } finally {
        vi.useRealTimers();
        reply.resolve({});
        nextReply.resolve({});
        await controller.close();
        await ledger.close();
      }
    },
  );

  it("brackets a burst of queued keys once and closes it before a click and when the lane drains", async () => {
    const cdp = page.cdpSession;
    const controller = createController(
      undefined,
      {},
      validClaims({ editingVersion: 2, clipboard: false }),
    );
    await controller.start();
    await flushMicrotasks();
    const surfaceId = activeSurfaceId();
    const world = cdp.sent.find(
      (entry) =>
        entry.method === "Runtime.addBinding" &&
        String(entry.parameters?.executionContextName).startsWith("opensteer-editing-"),
    )!.parameters!;
    cdp.emit("Runtime.executionContextCreated", {
      context: {
        id: 7,
        uniqueId: globalThis.crypto.randomUUID(),
        name: world.executionContextName,
        origin: "https://example.test",
        auxData: { frameId: "main", isDefault: false },
      },
    });
    cdp.emit("Runtime.bindingCalled", {
      name: world.name,
      executionContextId: 7,
      payload: JSON.stringify({
        fieldId: "1:control:text:false:false",
        selectionRevision: 0,
        field: { kind: "text", multiline: false, sensitive: false },
        caret: null,
      }),
    });
    await flushMicrotasks();
    // What reaches the page, in order: the bracket's open and close, each key and the click.
    const trace = () =>
      cdp.sent.flatMap((entry) => {
        const expression = String(entry.parameters?.expression ?? "");
        if (expression.startsWith("globalThis.editingOwner?.beginInput(")) return ["begin"];
        if (expression.startsWith("globalThis.editingOwner?.finishInput(")) return ["finish"];
        if (entry.method === "Input.dispatchKeyEvent")
          return [`key:${String(entry.parameters?.key)}`];
        if (entry.method === "Input.dispatchMouseEvent")
          return [`mouse:${String(entry.parameters?.type)}`];
        return [];
      });
    const producerId = globalThis.crypto.randomUUID();
    const key = (letter: string): BrowserClientMessage => ({
      type: "input.key",
      surfaceId,
      producerId,
      code: `Key${letter.toUpperCase()}`,
      key: letter,
      text: letter,
      action: "down",
      modifiers: [],
    });
    // The page is slow on the first key: the rest of the word queues behind it.
    const slow = Promise.withResolvers<unknown>();
    let first = true;
    cdp.responses.set("Input.dispatchKeyEvent", () => {
      if (!first) return {};
      first = false;
      return slow.promise;
    });
    const typed = [..."hello"].map((letter) => controller.handle(key(letter)));
    await flushMicrotasks();
    slow.resolve({});
    await Promise.all(typed);
    await vi.waitFor(() => expect(trace().at(-1)).toBe("finish"));
    expect(trace()).toEqual(["begin", "key:h", "key:e", "key:l", "key:l", "key:o", "finish"]);

    // A click after queued keys reaches the page only once their bracket has closed.
    cdp.sent.length = 0;
    const slowAgain = Promise.withResolvers<unknown>();
    first = true;
    cdp.responses.set("Input.dispatchKeyEvent", () => {
      if (!first) return {};
      first = false;
      return slowAgain.promise;
    });
    const point = {
      type: "input.pointer",
      surfaceId,
      producerId,
      x: 0.5,
      y: 0.5,
      viewportWidth: 1_280,
      viewportHeight: 720,
      button: "left",
      clickCount: 1,
    } as const;
    const queued = [
      controller.handle(key("a")),
      controller.handle(key("b")),
      controller.handle({ ...point, action: "down" }),
      controller.handle({ ...point, action: "up" }),
      controller.handle(key("c")),
    ];
    await flushMicrotasks();
    slowAgain.resolve({});
    await Promise.all(queued);
    await vi.waitFor(() => expect(trace().at(-1)).toBe("finish"));
    expect(trace()).toEqual([
      "begin",
      "key:a",
      "key:b",
      "finish",
      "mouse:mousePressed",
      "mouse:mouseReleased",
      "begin",
      "key:c",
      "finish",
    ]);
    await controller.close();
    await ledger.close();
  });

  it("names the held button on moves so drags select text instead of hovering", async () => {
    const controller = createController();
    await controller.start();
    const point = {
      surfaceId: activeSurfaceId(),
      viewportHeight: 720,
      viewportWidth: 1_280,
      x: 0.25,
      y: 0.25,
    } as const;
    await controller.handle({ action: "down", button: "left", type: "input.pointer", ...point });
    await controller.handle({
      action: "move",
      button: "none",
      surfaceId: activeSurfaceId(),
      type: "input.pointer",
      viewportHeight: 720,
      viewportWidth: 1_280,
      x: 0.5,
      y: 0.5,
    });
    await controller.handle({ action: "up", button: "left", type: "input.pointer", ...point });
    await controller.handle({
      action: "move",
      button: "none",
      surfaceId: activeSurfaceId(),
      type: "input.pointer",
      viewportHeight: 720,
      viewportWidth: 1_280,
      x: 0.75,
      y: 0.75,
    });

    const moves = commandsNamed("Input.dispatchMouseEvent", page)
      .map((entry) => entry.parameters)
      .filter((parameters) => parameters?.type === "mouseMoved");
    expect(moves).toEqual([
      expect.objectContaining({ button: "left", buttons: 1 }),
      expect.objectContaining({ button: "none", buttons: 0 }),
    ]);
    await controller.close();
    await ledger.close();
  });

  it("publishes the page selection when a copy or cut chord reaches the browser", async () => {
    const controller = createController();
    await controller.start();
    const surfaceId = activeSurfaceId();
    page.cdpSession.responses.set("Runtime.evaluate", { result: { value: "selected words" } });
    const chord = (key: string, modifiers: Array<"alt" | "control" | "meta" | "shift">) =>
      controller.handle({
        action: "down" as const,
        code: `Key${key.toUpperCase()}`,
        key,
        modifiers,
        surfaceId,
        type: "input.key" as const,
      });

    await chord("c", ["meta"]);
    await chord("x", ["control"]);
    // Not copy chords: plain key, shifted chord, and keyup must stay silent.
    await chord("c", []);
    await chord("c", ["meta", "shift"]);
    await controller.handle({
      action: "up",
      code: "KeyC",
      key: "c",
      modifiers: ["meta"],
      surfaceId,
      type: "input.key",
    });

    const published = sink.messages.filter((message) => message.type === "clipboard.data");
    expect(published).toEqual([
      expect.objectContaining({ text: "selected words" }),
      expect.objectContaining({ text: "selected words" }),
    ]);
    // The chord still reaches the page even while the selection is captured.
    expect(
      commandsNamed("Input.dispatchKeyEvent", page).filter(
        (entry) => entry.parameters?.type !== "keyUp",
      ),
    ).toHaveLength(4);

    page.cdpSession.responses.set("Runtime.evaluate", { result: { value: "" } });
    await chord("c", ["meta"]);
    expect(sink.messages.filter((message) => message.type === "clipboard.data")).toHaveLength(2);
    await controller.close();
    await ledger.close();
  });

  it("translates the Meta chord to Control when the engine runs on a Control-primary OS", async () => {
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims(),
      files,
      ledger,
      replaceSiteCookies,
      platform: "linux",
      signIns: noSignIns(),
      sink,
    });
    await controller.start();
    await controller.handle({
      action: "down",
      code: "KeyA",
      key: "a",
      modifiers: ["meta"],
      surfaceId: activeSurfaceId(),
      type: "input.key",
    });
    expect(command("Input.dispatchKeyEvent", page)?.parameters).toMatchObject({ modifiers: 2 });
    await controller.close();
    await ledger.close();
  });

  it("opens a new surface on demand and navigates it when a URL is provided", async () => {
    const controller = createController();
    await controller.start();
    await controller.handle({ type: "surface.open" });
    await flushMicrotasks();
    expect(ledger.snapshot()).toEqual([
      expect.objectContaining({ active: false, title: "Controlled" }),
      expect.objectContaining({ active: true }),
    ]);

    await controller.handle({
      type: "surface.open",
      url: "https://opensteer.com/fresh",
    });
    await flushMicrotasks();
    const surfaces = ledger.snapshot();
    expect(surfaces).toHaveLength(3);
    const opened = surfaces.at(-1);
    expect(opened).toMatchObject({ active: true });
    const binding = opened ? ledger.binding(opened.id) : null;
    if (!binding) throw new Error("Missing opened surface binding");
    const navigated = (binding.page as FakePage).cdpSession.sent.find(
      (entry) => entry.method === "Page.navigate",
    );
    expect(navigated?.parameters).toEqual({ url: "https://opensteer.com/fresh" });

    await controller.handle({ type: "surface.open", url: "file:///etc/passwd" });
    const errors = sink.messages.filter((message) => message.type === "browser.error");
    expect(errors.map((message) => message.error.code)).toEqual(["forbidden"]);
    await controller.close();
    await ledger.close();
  });

  it("preserves raw CDP commands, attached-session IDs, and streamed events", async () => {
    const controller = createController();
    await controller.start();
    const targetId = await page.targetId();
    const settleTarget = vi.spyOn(ledger, "settleTarget");
    const attachRequestId = "00000000-0000-4000-8000-000000000101";
    await controller.handle({
      command: { method: "Target.attachToTarget", parameters: { targetId } },
      requestId: attachRequestId,
      type: "cdp.command",
    });
    const attached = sink.messages.find(
      (message) => message.type === "cdp.result" && message.requestId === attachRequestId,
    );
    if (!attached || attached.type !== "cdp.result") throw new Error("Missing CDP attach result");
    expect(settleTarget).toHaveBeenCalledWith(targetId);
    const sessionId = (attached.result as { sessionId?: unknown }).sessionId;
    if (typeof sessionId !== "string") throw new Error("Missing virtual CDP session ID");

    await controller.handle({
      command: {
        method: "Page.navigate",
        parameters: { url: "https://example.test/raw" },
        sessionId,
      },
      requestId: "00000000-0000-4000-8000-000000000102",
      type: "cdp.command",
    });
    expect(command("Page.navigate", page)?.parameters).toEqual({
      url: "https://example.test/raw",
    });

    page.cdpSession.emit("Page.loadEventFired", { timestamp: 1 });
    await flushMicrotasks();
    expect(sink.messages.at(-1)).toMatchObject({
      event: { method: "Page.loadEventFired", parameters: { timestamp: 1 }, sessionId },
      type: "cdp.event",
    });
    await controller.close();
    await ledger.close();
  });

  it("does not reorder the agent's target inventory when the person changes tabs", async () => {
    const controller = createController();
    await controller.start();
    const createRequestId = "00000000-0000-4000-8000-000000000201";
    await controller.handle({
      command: { method: "Target.createTarget", parameters: { url: "about:blank" } },
      requestId: createRequestId,
      type: "cdp.command",
    });
    const created = sink.messages.find(
      (message) => message.type === "cdp.result" && message.requestId === createRequestId,
    );
    if (!created || created.type !== "cdp.result") throw new Error("Missing target create result");
    const targetId = (created.result as { targetId?: unknown }).targetId;
    if (typeof targetId !== "string") throw new Error("Missing created target ID");
    await flushMicrotasks();
    const second = ledger.snapshot().find((surface) => surface.url === "about:blank");
    if (!second) throw new Error("Missing created surface");
    await controller.handle({ type: "surface.activate", surfaceId: second.id });
    expect(ledger.snapshot()).toEqual([
      expect.objectContaining({ active: false, title: "Controlled" }),
      expect.objectContaining({ active: true, url: "about:blank" }),
    ]);

    const listRequestId = "00000000-0000-4000-8000-000000000202";
    await controller.handle({
      command: { method: "Target.getTargets" },
      requestId: listRequestId,
      type: "cdp.command",
    });
    const listed = sink.messages.find(
      (message) => message.type === "cdp.result" && message.requestId === listRequestId,
    );
    if (!listed || listed.type !== "cdp.result") throw new Error("Missing target list result");
    const targetInfos = (listed.result as { targetInfos?: unknown }).targetInfos;
    expect(Array.isArray(targetInfos) ? targetInfos[0] : null).toMatchObject({
      targetId: await page.targetId(),
    });
    await controller.close();
    await ledger.close();
  });

  it("delivers ordered human input while an agent command is still running", async () => {
    const controller = createController();
    await controller.start();
    const evaluation = Promise.withResolvers<unknown>();
    const entered = Promise.withResolvers<void>();
    const send = vi.spyOn(cdpRouter, "send");
    send.mockImplementationOnce(async () => {
      entered.resolve();
      return evaluation.promise;
    });
    const pending = controller.handle({
      command: { method: "Runtime.evaluate", parameters: { expression: "slow()" } },
      requestId: "00000000-0000-4000-8000-000000000221",
      type: "cdp.command",
    });
    await entered.promise;
    const active = ledger.active();
    if (!active) throw new Error("Missing active surface");
    const typing = controller.handle({
      type: "input.key",
      surfaceId: active.surface.id,
      code: "KeyX",
      key: "x",
      action: "down",
      modifiers: [],
    });
    await flushMicrotasks();
    expect(commandsNamed("Input.dispatchKeyEvent", page)).toHaveLength(1);
    expect(sink.messages.some((message) => message.type === "cdp.result")).toBe(false);
    evaluation.resolve({});
    await Promise.all([pending, typing]);
    await controller.close();
    await ledger.close();
  });

  // CZ5: a paste goes into the field it was made for, or nowhere: one made for a context the page
  // has left is refused whole, and nothing is typed.
  it("refuses a paste made for a context the page has left", async () => {
    const controller = createController(
      undefined,
      {},
      validClaims({ editingVersion: 2, clipboard: false }),
    );
    await controller.start();
    const active = ledger.active();
    if (!active) throw new Error("Missing active surface");
    await vi.waitFor(() =>
      expect(sink.messages.some((message) => message.type === "browser.editing")).toBe(true),
    );
    const published = sink.messages.filter((message) => message.type === "browser.editing").at(-1);
    if (published?.type !== "browser.editing") throw new Error("Missing editing context");
    await controller.handle({
      type: "clipboard.paste",
      surfaceId: active.surface.id,
      text: "secret",
      contextId: crypto.randomUUID(),
    });
    expect(commandsNamed("Input.insertText", page)).toHaveLength(0);
    // The person is told.
    expect(sink.messages.filter((message) => message.type === "browser.error")).toMatchObject([
      { error: { message: "The field changed. Paste again." } },
    ]);
    await controller.handle({
      type: "clipboard.paste",
      surfaceId: active.surface.id,
      text: "secret",
      contextId: published.context.contextId,
    });
    expect(commandsNamed("Input.insertText", page)).toHaveLength(1);
    await controller.close();
    await ledger.close();
  });

  it.each(["copy", "cut", "paste", "undo", "beginInput", "finishInput", "insertText"] as const)(
    "ends %s when the receiving document goes away",
    async (kind) => {
      const cdp = page.cdpSession;
      const close = vi.fn(async () => null);
      const controller = new BrowserController({
        cdpRouter,
        claims: validClaims({ editingVersion: 2, clipboard: true }),
        files,
        ledger,
        replaceSiteCookies,
        signIns: noSignIns(),
        sink,
        clipboard: { open: async () => ({ close }) },
      });
      const lost = Promise.withResolvers<unknown>();
      await controller.start();
      try {
        await flushMicrotasks();
        const surfaceId = activeSurfaceId();
        const world = cdp.sent.find(
          (entry) =>
            entry.method === "Runtime.addBinding" &&
            String(entry.parameters?.executionContextName).startsWith("opensteer-editing-"),
        )!.parameters!;
        cdp.emit("Runtime.executionContextCreated", {
          context: {
            id: 7,
            uniqueId: randomUUID(),
            name: world.executionContextName,
            origin: "https://example.test",
            auxData: { frameId: "child", isDefault: false },
          },
        });
        cdp.emit("Runtime.bindingCalled", {
          name: world.name,
          executionContextId: 7,
          payload: JSON.stringify({
            fieldId: "field",
            selectionRevision: 0,
            field: { kind: "text", multiline: false, sensitive: false },
            caret: null,
          }),
        });
        await flushMicrotasks();
        const editing = sink.messages.filter((m) => m.type === "browser.editing").at(-1)!;
        const contextId = editing.context.contextId;
        const producerId = randomUUID();
        const operationId = randomUUID();
        const common = { surfaceId, contextId, producerId, operationId };
        let blocked = false;
        const hang = () => {
          blocked = true;
          return lost.promise;
        };
        cdp.responses.set("Runtime.evaluate", (p?: Record<string, unknown>) =>
          (kind === "beginInput" || kind === "finishInput") && String(p?.expression).includes(kind)
            ? hang()
            : { result: { value: { ok: true } } },
        );
        if (kind === "insertText") cdp.responses.set("Input.insertText", hang);
        else if (kind !== "beginInput" && kind !== "finishInput")
          cdp.responses.set("Input.dispatchKeyEvent", hang);
        const clipboard = kind === "paste" || kind === "copy" || kind === "cut";
        const work = controller.handle(
          kind === "paste"
            ? { ...common, type: "clipboard.paste-data", items: [{ type: "text/plain", size: 1 }] }
            : kind === "copy" || kind === "cut"
              ? { ...common, type: kind === "copy" ? "clipboard.copy" : "clipboard.cut" }
              : kind === "insertText"
                ? {
                    type: "input.text",
                    surfaceId,
                    producerId,
                    edit: { contextId, text: "a", before: "", after: "" },
                  }
                : { type: "input.command", command: "undo", surfaceId, contextId, producerId },
        );
        if (kind === "paste")
          await controller.handle({
            type: "clipboard.part",
            producerId,
            part: { operationId, index: 0, data: "YQ==" },
          });
        let done = false;
        void work.then(() => {
          done = true;
        });
        await flushMicrotasks();
        expect(blocked).toBe(true);
        cdp.emit("Page.frameNavigated", { frame: { id: "other", parentId: "main" } });
        await flushMicrotasks();
        expect(done).toBe(false);
        cdp.emit("Page.frameNavigated", { frame: { id: "child", parentId: "main" } });
        await flushMicrotasks();
        expect(done).toBe(true);
        if (clipboard) {
          expect(close).toHaveBeenCalledTimes(1);
          expect(
            sink.messages.filter(
              (m) => m.type === "clipboard.result" && m.operationId === operationId,
            ),
          ).toMatchObject([{ outcome: "stale" }]);
          expect(controller.diagnostics()[0]?.editing["clipboard.unknown"]).toBe(1);
          lost.resolve({});
          await flushMicrotasks();
          expect(commandsNamed("Input.dispatchKeyEvent", page)).toHaveLength(1);
        }
      } finally {
        lost.resolve({});
        await controller.close();
        await ledger.close();
      }
    },
  );

  // PH2: live in-page focus check for clipboard.paste-data and clipboard.paste after all awaits,
  // and paste over selection refused as one unit when its preceding deletion edit was refused.
  it("verifies focus live in page right before pasting and refuses paste-over-selection after a refused deletion", async () => {
    const cdp = page.cdpSession;
    let clipboardOpenHook: (() => void) | null = null;
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims({ editingVersion: 2, clipboard: true }),
      files,
      ledger,
      replaceSiteCookies,
      signIns: noSignIns(),
      sink,
      clipboard: {
        open: async () => {
          clipboardOpenHook?.();
          return { close: async () => null };
        },
      },
    });
    await controller.start();
    try {
      await flushMicrotasks();
      const active = ledger.active();
      if (!active) throw new Error("Missing active surface");
      const world = cdp.sent.find(
        (entry) =>
          entry.method === "Runtime.addBinding" &&
          String(entry.parameters?.executionContextName).startsWith("opensteer-editing-"),
      )!.parameters!;
      cdp.emit("Runtime.executionContextCreated", {
        context: {
          id: 7,
          uniqueId: globalThis.crypto.randomUUID(),
          name: world.executionContextName,
          origin: "https://example.test",
          auxData: { frameId: "main", isDefault: false },
        },
      });
      cdp.emit("Runtime.bindingCalled", {
        name: world.name,
        executionContextId: 7,
        payload: JSON.stringify({
          fieldId: "1:control:text:false:false",
          selectionRevision: 0,
          field: { kind: "text", multiline: false, sensitive: false },
          caret: null,
        }),
      });
      await flushMicrotasks();
      const firstContext = sink.messages
        .filter((message) => message.type === "browser.editing")
        .at(-1);
      if (firstContext?.type !== "browser.editing") throw new Error("Missing editing context");
      const ctx = firstContext.context.contextId;
      const producer = crypto.randomUUID();

      // 1) Focus flips in page DURING clipboard.open (after admitsInsertion passed): must refuse!
      let liveOk = true;
      cdp.responses.set("Runtime.evaluate", (params?: Record<string, unknown>) => {
        const expr = String(params?.expression ?? "");
        if (expr.includes("prepareClipboard"))
          return {
            result: { value: liveOk ? { ok: true } : { ok: false, reason: "focus-changed" } },
          };
        if (expr.includes("prepare("))
          return { result: { value: { ok: false, reason: "range-mismatch" } } };
        return { result: { value: false } };
      });
      clipboardOpenHook = () => {
        liveOk = false;
      };
      const op1 = crypto.randomUUID();
      const data = Buffer.from("secret");
      const pasteDone = controller.handle({
        type: "clipboard.paste-data",
        surfaceId: active.surface.id,
        operationId: op1,
        items: [{ type: "text/plain", size: data.length }],
        contextId: ctx,
        producerId: producer,
      });
      await controller.handle({
        type: "clipboard.part",
        part: { operationId: op1, index: 0, data: data.toString("base64") },
        producerId: producer,
      });
      await pasteDone;
      expect(
        sink.messages.find((m) => m.type === "clipboard.result" && m.operationId === op1),
      ).toMatchObject({ outcome: "refused" });
      expect(commandsNamed("Input.dispatchKeyEvent", page)).toHaveLength(0);

      // 2) Paste over selection (follows: true) after its preceding deletion edit was refused:
      // even though ctx is in earlier of the same field after mismatch rotation, paste must refuse.
      clipboardOpenHook = null;
      liveOk = true;
      await controller.handle({
        type: "input.text",
        surfaceId: active.surface.id,
        edit: { contextId: ctx, before: "sel", after: "", text: "" },
        producerId: producer,
      });
      const op2 = crypto.randomUUID();
      const followPaste = controller.handle({
        type: "clipboard.paste-data",
        surfaceId: active.surface.id,
        operationId: op2,
        items: [{ type: "text/plain", size: data.length }],
        contextId: ctx,
        follows: true,
        producerId: producer,
      } as never);
      await controller.handle({
        type: "clipboard.part",
        part: { operationId: op2, index: 0, data: data.toString("base64") },
        producerId: producer,
      });
      await followPaste;
      expect(
        sink.messages.find((m) => m.type === "clipboard.result" && m.operationId === op2),
      ).toMatchObject({ outcome: "refused" });
      expect(commandsNamed("Input.dispatchKeyEvent", page)).toHaveLength(0);

      // 3) Legacy clipboard.paste also verifies focus live in page.
      liveOk = false;
      const latestContext = sink.messages
        .filter((message) => message.type === "browser.editing")
        .at(-1);
      if (latestContext?.type !== "browser.editing") throw new Error("Missing latest context");
      await controller.handle({
        type: "clipboard.paste",
        surfaceId: active.surface.id,
        text: "secret",
        contextId: latestContext.context.contextId,
        producerId: producer,
      });
      expect(commandsNamed("Input.insertText", page)).toHaveLength(0);

      // 4) PH5: clipboard.copy and clipboard.cut verify contextId and live non-sensitive focus in page.
      liveOk = true;
      const staleOp = crypto.randomUUID();
      await controller.handle({
        type: "clipboard.cut",
        surfaceId: active.surface.id,
        operationId: staleOp,
        contextId: crypto.randomUUID(),
        producerId: producer,
      });
      expect(
        sink.messages.find((m) => m.type === "clipboard.result" && m.operationId === staleOp),
      ).toMatchObject({ outcome: "refused" });
      expect(commandsNamed("Input.dispatchKeyEvent", page)).toHaveLength(0);

      clipboardOpenHook = () => {
        liveOk = false;
      };
      const liveCutOp = crypto.randomUUID();
      await controller.handle({
        type: "clipboard.cut",
        surfaceId: active.surface.id,
        operationId: liveCutOp,
        contextId: latestContext.context.contextId,
        producerId: producer,
      });
      expect(
        sink.messages.find((m) => m.type === "clipboard.result" && m.operationId === liveCutOp),
      ).toMatchObject({ outcome: "refused" });
      expect(commandsNamed("Input.dispatchKeyEvent", page)).toHaveLength(0);

      // 5) P2 (S2): typing over a selection (input.text with follows: true) is refused when its
      // preceding selection removal was refused under the same context.
      clipboardOpenHook = null;
      liveOk = true;
      const beforeS2 = sink.messages.filter((message) => message.type === "browser.editing").at(-1);
      if (beforeS2?.type !== "browser.editing") throw new Error("Missing context for S2");
      const s2Ctx = beforeS2.context.contextId;
      await controller.handle({
        type: "input.text",
        surfaceId: active.surface.id,
        edit: { contextId: s2Ctx, before: "world", after: "", text: "" },
        producerId: producer,
      });
      await controller.handle({
        type: "input.text",
        surfaceId: active.surface.id,
        edit: { contextId: s2Ctx, before: "", after: "", text: "X" },
        follows: true,
        producerId: producer,
      });
      expect(commandsNamed("Input.insertText", page)).toHaveLength(0);

      // 6) P3 (S1): under an earlier context of the same field when the live selection is NOT
      // collapsed, relative insertion, deleteBackward, paste, and cut are all refused.
      const earlierCtx = sink.messages
        .filter((message) => message.type === "browser.editing")
        .at(-1);
      if (earlierCtx?.type !== "browser.editing") throw new Error("Missing earlierCtx");
      cdp.emit("Runtime.bindingCalled", {
        executionContextId: 7,
        name: world.name,
        payload: JSON.stringify({
          fieldId: "1:control:text:false:false",
          selectionRevision: 2,
          field: { kind: "text", multiline: false, sensitive: false },
          caret: null,
        }),
      });
      await flushMicrotasks();
      cdp.responses.set("Runtime.evaluate", (params?: Record<string, unknown>) => {
        const expr = String(params?.expression ?? "");
        if (
          expr.includes("prepare(") ||
          expr.includes("prepareClipboard(") ||
          expr.includes("beginInput(")
        ) {
          if (expr.includes('"requireCollapsed":true') || expr.includes('"earlier":true')) {
            return { result: { value: { ok: false, reason: "selection-not-collapsed" } } };
          }
          return { result: { value: { ok: true } } };
        }
        return { result: { value: false } };
      });
      const insertsBefore = commandsNamed("Input.insertText", page).length;
      const keysBefore = commandsNamed("Input.dispatchKeyEvent", page).length;
      await controller.handle({
        type: "input.text",
        surfaceId: active.surface.id,
        edit: { contextId: earlierCtx.context.contextId, before: "", after: "", text: "a" },
        producerId: producer,
      });
      await controller.handle({
        type: "input.command",
        surfaceId: active.surface.id,
        command: "deleteBackward",
        contextId: earlierCtx.context.contextId,
        producerId: producer,
      });
      const nonCollapsedPasteOp = crypto.randomUUID();
      const pasteRefused = controller.handle({
        type: "clipboard.paste-data",
        surfaceId: active.surface.id,
        operationId: nonCollapsedPasteOp,
        items: [{ type: "text/plain", size: data.length }],
        contextId: earlierCtx.context.contextId,
        producerId: producer,
      });
      await controller.handle({
        type: "clipboard.part",
        part: { operationId: nonCollapsedPasteOp, index: 0, data: data.toString("base64") },
        producerId: producer,
      });
      await pasteRefused;
      const nonCollapsedCutOp = crypto.randomUUID();
      await controller.handle({
        type: "clipboard.cut",
        surfaceId: active.surface.id,
        operationId: nonCollapsedCutOp,
        contextId: earlierCtx.context.contextId,
        producerId: producer,
      });
      expect(commandsNamed("Input.insertText", page)).toHaveLength(insertsBefore);
      expect(commandsNamed("Input.dispatchKeyEvent", page)).toHaveLength(keysBefore);
      expect(
        sink.messages.find(
          (m) => m.type === "clipboard.result" && m.operationId === nonCollapsedPasteOp,
        ),
      ).toMatchObject({ outcome: "refused" });
      expect(
        sink.messages.find(
          (m) => m.type === "clipboard.result" && m.operationId === nonCollapsedCutOp,
        ),
      ).toMatchObject({ outcome: "refused" });

      // 7) S7: command() verifies live field in-page (refusing when live field changed/readOnly
      // even before the binding report arrives).
      cdp.responses.set("Runtime.evaluate", (params?: Record<string, unknown>) => {
        const expr = String(params?.expression ?? "");
        if (expr.includes("beginInput(")) {
          return { result: { value: { ok: false, reason: "focus-changed" } } };
        }
        return { result: { value: { ok: true } } };
      });
      const currentAfterEarlier = sink.messages
        .filter((message) => message.type === "browser.editing")
        .at(-1);
      if (currentAfterEarlier?.type !== "browser.editing")
        throw new Error("Missing current context for S7");
      const keysBeforeS7 = commandsNamed("Input.dispatchKeyEvent", page).length;
      await controller.handle({
        type: "input.command",
        surfaceId: active.surface.id,
        command: "selectAll",
        contextId: currentAfterEarlier.context.contextId,
        producerId: producer,
      });
      expect(commandsNamed("Input.dispatchKeyEvent", page)).toHaveLength(keysBeforeS7);

      // 8) S6: a refused edit when no field is focused changes NO context and emits NO rotation.
      cdp.emit("Runtime.bindingCalled", {
        executionContextId: 7,
        name: world.name,
        payload: JSON.stringify({
          fieldId: null,
          selectionRevision: 0,
          field: null,
          caret: null,
        }),
      });
      await flushMicrotasks();
      const editingBeforeS6 = sink.messages.filter((m) => m.type === "browser.editing");
      const noFieldCtx = editingBeforeS6.at(-1);
      if (noFieldCtx?.type !== "browser.editing" || noFieldCtx.context.field !== null)
        throw new Error("Expected no-field editing context before S6");
      await controller.handle({
        type: "input.text",
        surfaceId: active.surface.id,
        edit: { contextId: noFieldCtx.context.contextId, before: "", after: "", text: "x" },
        producerId: producer,
      });
      const editingAfterS6 = sink.messages.filter((m) => m.type === "browser.editing");
      expect(editingAfterS6).toHaveLength(editingBeforeS6.length);
      expect(editingAfterS6.at(-1)).toEqual(noFieldCtx);

      // 9) S7 (no-field branch): a page-level command while observer believes no field is focused
      // must still verify live in-page that no editable field actually took focus.
      cdp.responses.set("Runtime.evaluate", (params?: Record<string, unknown>) => {
        const expr = String(params?.expression ?? "");
        if (expr.includes("beginInput(") && expr.includes('"fieldId":null')) {
          return { result: { value: { ok: false, reason: "focus-changed" } } };
        }
        return { result: { value: { ok: true } } };
      });
      const keysBeforeNoFieldCmd = commandsNamed("Input.dispatchKeyEvent", page).length;
      await controller.handle({
        type: "input.command",
        surfaceId: active.surface.id,
        command: "selectAll",
        contextId: noFieldCtx.context.contextId,
        producerId: producer,
      });
      expect(commandsNamed("Input.dispatchKeyEvent", page)).toHaveLength(keysBeforeNoFieldCmd);
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it("reports only the latest human action on its exact target without typed content", async () => {
    // CZ5: a paste names the field it was made for: the page's context, published with editing.
    const controller = createController(
      undefined,
      {},
      validClaims({ editingVersion: 2, clipboard: false }),
    );
    await controller.start();
    const active = ledger.active();
    if (!active) throw new Error("Missing active surface");
    await vi.waitFor(() =>
      expect(sink.messages.some((message) => message.type === "browser.editing")).toBe(true),
    );
    const published = sink.messages.filter((message) => message.type === "browser.editing").at(-1);
    if (published?.type !== "browser.editing") throw new Error("Missing editing context");
    await controller.handle({
      type: "clipboard.paste",
      surfaceId: active.surface.id,
      text: "never-include-this-secret-in-activity",
      contextId: published.context.contextId,
    });
    await controller.handle({
      command: {
        method: "Target.getTargetInfo",
        parameters: { targetId: await page.targetId() },
      },
      requestId: "00000000-0000-4000-8000-000000000222",
      type: "cdp.command",
    });
    const result = sink.messages.find(
      (message) => message.type === "cdp.result" && message.requestId.endsWith("222"),
    );
    if (!result || result.type !== "cdp.result") throw new Error("Missing target info");
    expect(result.result).toMatchObject({
      targetInfo: {
        targetId: await page.targetId(),
        userActivity: { kind: "typing", at: expect.any(String) },
      },
    });
    expect(JSON.stringify(result.result)).not.toContain("never-include-this-secret");
    await controller.close();
    await ledger.close();
  });

  it("clears a dialog before publishing a different active surface", async () => {
    const controller = createController();
    await controller.start();
    await controller.handle({ type: "surface.open" });
    await flushMicrotasks();
    const original = ledger.snapshot().find((surface) => surface.title === "Controlled");
    const opened = ledger.snapshot().find((surface) => surface.active);
    const openedBinding = opened ? ledger.binding(opened.id) : null;
    if (!original || !openedBinding) throw new Error("Missing test surfaces");

    (openedBinding.page as FakePage).cdpSession.emit("Page.javascriptDialogOpening", {
      message: "Stay here?",
      type: "confirm",
    });
    await flushMicrotasks();
    const switchMessagesStart = sink.messages.length;
    await controller.handle({
      surfaceId: original.id,
      type: "surface.activate",
    });
    await flushMicrotasks();

    expect(
      sink.messages
        .slice(switchMessagesStart)
        .filter(
          (message) => message.type === "browser.dialog.changed" || message.type === "browser.tabs",
        )
        .map((message) =>
          message.type === "browser.dialog.changed"
            ? `${message.type}:${message.dialog === null ? "cleared" : "open"}`
            : message.type,
        ),
    ).toEqual(["browser.dialog.changed:cleared", "browser.tabs"]);
    await controller.close();
    await ledger.close();
  });

  it("rejects malformed messages and unsafe navigation", async () => {
    const controller = createController();
    await controller.start();
    await controller.handle({ type: "stream.subscribe" });
    await controller.handleRaw("not-json");
    await controller.handleRaw(JSON.stringify({ type: "unknown" }));
    await controller.handle({ type: "navigation.go", url: "file:///etc/passwd" });
    await controller.handleRaw(
      JSON.stringify({
        action: "down",
        button: "left",
        type: "input.pointer",
        x: 0.5,
        y: 0.5,
      }),
    );

    const errors = sink.messages.filter((message) => message.type === "browser.error");
    expect(errors.map((message) => message.error.code)).toEqual([
      "bad_message",
      "bad_message",
      "forbidden",
      "bad_message",
    ]);
    expect(commandsNamed("Page.navigate", page)).toHaveLength(0);
    await controller.close();
    await controller.close();
    await ledger.close();
  });

  it("lets Stop overtake an unfinished native load", async () => {
    const controller = createController();
    await controller.start();
    const network = Promise.withResolvers<{ errorText: string }>();
    const navigate = vi.fn(() => network.promise);
    const stopLoading = vi.fn(async () => {
      network.resolve({ errorText: "net::ERR_ABORTED" });
    });
    Object.assign(page, { nativeSurface: { navigate, stopLoading } });
    try {
      const loading = controller.handle({ type: "navigation.go", url: "https://slow.test/" });
      const stopping = controller.handle({ type: "navigation.stop" });
      await vi.waitFor(() => expect(stopLoading).toHaveBeenCalledOnce());
      expect(navigate).toHaveBeenCalledExactlyOnceWith("https://slow.test/");
      await Promise.all([loading, stopping]);
      expect(ledger.snapshot()[0]?.navigationError).toBeNull();
    } finally {
      network.resolve({ errorText: "net::ERR_ABORTED" });
      Reflect.deleteProperty(page, "nativeSurface");
      await controller.close();
      await ledger.close();
    }
  });

  it("retries the failed URL and maps a history index to the current CDP entry ID", async () => {
    const url = "https://failed.test/";
    page.cdpSession.responses.set("Page.navigate", { errorText: "net::ERR_NAME_NOT_RESOLVED" });
    const controller = createController();
    await controller.start();
    try {
      await controller.handle({ type: "navigation.go", url });
      expect(ledger.snapshot()[0]?.navigationError).toMatchObject({ kind: "dns", failedUrl: url });
      await controller.handle({ type: "navigation.reload" });
      expect(commandsNamed("Page.navigate", page)).toHaveLength(2);
      expect(command("Page.navigate", page)?.parameters).toMatchObject({ url });
      expect(command("Page.reload", page)).toBeUndefined();
      page.cdpSession.responses.set("Page.getNavigationHistory", {
        currentIndex: 1,
        entries: [
          { id: 82, url, title: "Failed" },
          { id: 85, url: "https://home.test/", title: "Home" },
        ],
      });
      await controller.handleRaw(JSON.stringify({ type: "navigation.goToHistory", index: 0 }));
      expect(command("Page.navigateToHistoryEntry", page)?.parameters).toEqual({ entryId: 82 });
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it("finishes admitted commands before publishing terminal lifecycle state", async () => {
    let releaseNavigation: () => void = () => undefined;
    const navigation = new Promise<void>((resolve) => {
      releaseNavigation = resolve;
    });
    page.cdpSession.responses.set("Page.navigate", async () => navigation);
    const controller = createController();
    await controller.start();
    const navigationRequest = controller.handle({
      type: "navigation.go",
      url: "https://example.test/slow",
    });
    await flushMicrotasks();
    expect(command("Page.navigate", page)).toBeDefined();
    const reloadRequest = controller.handle({ type: "navigation.reload" });

    const closing = controller.close();
    await flushMicrotasks();
    expect(sink.messages.some((message) => message.type === "browser.status")).toBe(false);
    releaseNavigation();
    await navigationRequest;
    await reloadRequest;
    await closing;

    expect(command("Page.reload", page)).toBeDefined();
    expect(
      sink.messages
        .filter((message) => message.type === "browser.status")
        .map((message) => `${message.type}:${message.state}`),
    ).toEqual(["browser.status:closing", "browser.status:closed"]);
    await ledger.close();
  });

  it("delays surface commands behind a slow one, in order, and refuses none for waiting", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    let releaseNavigation: () => void = () => undefined;
    const navigation = new Promise<void>((resolve) => {
      releaseNavigation = resolve;
    });
    page.cdpSession.responses.set("Page.navigate", async () => navigation);
    // The general command bound (here 1) no longer bounds a surface's ordered input.
    const controller = createController(1);
    await controller.start();

    const activeCommand = controller.handle({
      type: "navigation.go",
      url: "https://opensteer.com/slow",
    });
    const waiting = [1, 2, 3].map((inputSequence) =>
      controller.handle({ type: "navigation.reload", inputSequence }),
    );
    // Far longer than the old 250 ms age refusal.
    vi.advanceTimersByTime(5_000);
    await flushMicrotasks();
    const refusals = () =>
      sink.messages.filter(
        (message) => message.type === "browser.error" && message.error.code === "conflict",
      );
    expect(refusals()).toEqual([]);
    expect(commandsNamed("Page.reload", page)).toHaveLength(0);

    releaseNavigation();
    await Promise.all([activeCommand, ...waiting]);
    expect(commandsNamed("Page.reload", page)).toHaveLength(3);
    expect(refusals()).toEqual([]);
    vi.useRealTimers();
    await controller.close();
    await ledger.close();
  });

  it.each(["address", "initial", "tab-open"] as const)(
    "refuses unnegotiated attribution for %s navigation and keeps baseline navigation available",
    async (path) => {
      const controller = createController();
      await controller.start();
      const url = "https://person.test/";
      const navigationId = globalThis.crypto.randomUUID();
      try {
        expect(
          sink.messages.find((message) => message.type === "browser.snapshot"),
        ).not.toHaveProperty("navigationAttributionVersion");
        if (path === "address")
          await controller.handle({ type: "navigation.go", url, navigationId });
        else {
          const attached = await cdpRouter.send(validClaims().sessionId, {
            method: "Target.attachToTarget",
            parameters: { targetId: await page.targetId(), flatten: true },
          });
          const { sessionId } = attached as { sessionId: string };
          await controller.handle({
            type: "cdp.command",
            requestId: globalThis.crypto.randomUUID(),
            navigationId,
            command:
              path === "initial"
                ? { method: "Page.navigate", sessionId, parameters: { url } }
                : {
                    method: browserHostMethods.openTab,
                    parameters: { idempotencyKey: "unnegotiated-open", url },
                  },
          });
        }
        expect(sink.messages).toContainEqual(
          expect.objectContaining({
            type: "browser.error",
            error: expect.objectContaining({ code: "forbidden" }),
          }),
        );
        expect(commandsNamed("Page.navigate", page)).toHaveLength(0);
        await controller.handle({ type: "navigation.go", url });
        expect(commandsNamed("Page.navigate", page)).toHaveLength(1);
        // A ledger attribution must not escape a session admitted by an older Host.
        page.cdpSession.responses.set("Page.navigate", () => {
          page.cdpSession.emit("Page.frameNavigated", {
            frame: { id: "main", loaderId: "person-loader", url },
          });
          return { loaderId: "person-loader" };
        });
        await ledger.navigate(activeSurfaceId(), url, navigationId);
        await flushMicrotasks();
        expect(sink.messages.some((message) => message.type === "navigation.committed")).toBe(
          false,
        );
      } finally {
        await controller.close();
        await ledger.close();
      }
    },
  );

  it.each(
    (["address", "initial", "tab-open"] as const).flatMap((path) =>
      (["reply-first", "commit-first", "push-state", "redirect"] as const).map((ordering) => ({
        path,
        ordering,
      })),
    ),
  )("uses browser attribution for $path navigation ($ordering)", async ({ path, ordering }) => {
    const controller = createController(
      undefined,
      {},
      validClaims({ navigationAttributionVersion: 1 }),
    );
    await controller.start();
    expect(sink.messages.find((message) => message.type === "browser.snapshot")).toHaveProperty(
      "navigationAttributionVersion",
      1,
    );
    const navigationId = globalThis.crypto.randomUUID();
    const url = "https://person.test/";
    let navigatedPage = page;
    if (path === "tab-open") {
      const nextPage = new FakePage();
      vi.spyOn(context, "createPage").mockImplementation(async () => {
        context.addPage(nextPage);
        return nextPage;
      });
      navigatedPage = nextPage;
    }
    const frameId = await navigatedPage.targetId();
    const commit = () =>
      navigatedPage.cdpSession.emit("Page.frameNavigated", {
        frame: { id: "main", loaderId: "person-loader", url: "https://redirect.test/" },
      });
    navigatedPage.cdpSession.responses.set("Page.navigate", () => {
      if (ordering !== "reply-first") {
        commit();
        if (ordering === "push-state")
          navigatedPage.cdpSession.emit("Page.navigatedWithinDocument", {
            frameId,
            url: "https://redirect.test/agent-route",
            navigationType: "historyApi",
          });
        if (ordering === "redirect") navigatedPage.navigate("https://agent.test/", "Agent");
      }
      return { loaderId: "person-loader" };
    });
    try {
      if (path === "address") await controller.handle({ type: "navigation.go", url, navigationId });
      else if (path === "tab-open")
        await controller.handle({
          type: "cdp.command",
          requestId: globalThis.crypto.randomUUID(),
          navigationId,
          command: {
            method: browserHostMethods.openTab,
            parameters: { idempotencyKey: "attributed-open", url },
          },
        });
      else {
        const attached = await cdpRouter.send(validClaims().sessionId, {
          method: "Target.attachToTarget",
          parameters: { targetId: await page.targetId(), flatten: true },
        });
        const { sessionId } = attached as { sessionId: string };
        await controller.handle({
          type: "cdp.command",
          requestId: globalThis.crypto.randomUUID(),
          navigationId,
          command: { method: "Page.navigate", sessionId, parameters: { url } },
        });
      }
      if (ordering === "reply-first") commit();
      // No microtask gap: snapshot coalescing may omit the committed document.
      navigatedPage.navigate("https://agent.test/", "Agent");
      await flushMicrotasks();
      expect(sink.messages.filter((message) => message.type === "navigation.committed")).toEqual([
        expect.objectContaining({
          navigationId,
          url: "https://redirect.test/",
          documentId: expect.any(String),
          surfaceId: expect.any(String),
        }),
      ]);
      expect(
        ledger.snapshot().find((surface) => surface.url === "https://agent.test/"),
      ).not.toHaveProperty("navigationId");
      if (path === "tab-open") {
        const before = navigatedPage.cdpSession.sent.filter(
          (command) => command.method === "Page.navigate",
        ).length;
        await controller.handle({
          type: "cdp.command",
          requestId: globalThis.crypto.randomUUID(),
          navigationId: globalThis.crypto.randomUUID(),
          command: {
            method: browserHostMethods.openTab,
            parameters: { idempotencyKey: "attributed-open", url },
          },
        });
        expect(
          navigatedPage.cdpSession.sent.filter((command) => command.method === "Page.navigate"),
        ).toHaveLength(before);
      }
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it("coalesces surface churn to the latest state while the output sink is slow", async () => {
    const controller = createController();
    await controller.start();
    let releaseSlowSend: () => void = () => undefined;
    const slowSend = new Promise<void>((resolve) => {
      releaseSlowSend = resolve;
    });
    let blocked = true;
    sink.sendServerImplementation = async (message) => {
      if (blocked && message.type === "browser.tabs") await slowSend;
    };

    page.setMetadata("Update 0", "https://example.test/update-0");
    await flushMicrotasks();
    for (let index = 1; index <= 100; index += 1) {
      page.setMetadata(`Update ${index}`, `https://example.test/update-${index}`);
      await flushMicrotasks();
    }
    expect(
      sink.messages.filter(
        (message) => message.type === "browser.tabs" && message.stream.op === "change",
      ),
    ).toHaveLength(1);

    blocked = false;
    releaseSlowSend();
    await flushMicrotasks();
    await flushMicrotasks();
    const snapshots = sink.messages.filter(
      (message) => message.type === "browser.tabs" && message.stream.op === "change",
    );
    expect(snapshots).toHaveLength(2);
    expect(snapshots.at(-1)).toMatchObject({
      stream: {
        op: "change",
        update: [expect.objectContaining({ url: "https://example.test/update-100" })],
      },
    });
    await controller.close();
    await ledger.close();
  });

  it("bounds non-coalescible output queued behind a slow sink", async () => {
    const controller = createController(undefined, {
      maxPendingMessages: 2,
    });
    await controller.start();
    let releaseSlowSend: () => void = () => undefined;
    const slowSend = new Promise<void>((resolve) => {
      releaseSlowSend = resolve;
    });
    let blocked = true;
    sink.sendServerImplementation = async (message) => {
      if (blocked && message.type === "browser.dialog.changed") await slowSend;
    };

    for (let index = 0; index < 100; index += 1) {
      page.cdpSession.emit("Page.javascriptDialogOpening", {
        message: `Dialog ${index}`,
        type: "alert",
      });
    }
    await flushMicrotasks();
    expect(
      sink.messages.filter((message) => message.type === "browser.dialog.changed"),
    ).toHaveLength(1);

    blocked = false;
    releaseSlowSend();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(
      sink.messages.filter((message) => message.type === "browser.dialog.changed"),
    ).toHaveLength(2);
    await controller.close();
    await ledger.close();
  });

  async function autofillController(
    options: {
      native?: boolean;
      missing?: "accounts" | "fill";
      nativeLive?: () => boolean;
      negotiated?: boolean;
      accounts?: import("./sign-in.js").BrowserLoginAuthority["personFillAccounts"];
      fill?: import("./sign-in.js").BrowserLoginAuthority["personFill"];
    } = {},
  ) {
    const cdp = page.cdpSession;
    cdp.responses.set("Page.getFrameTree", {
      frameTree: { frame: { id: "main", securityOrigin: "https://example.test" } },
    });
    cdp.responses.set("Page.addScriptToEvaluateOnNewDocument", { identifier: "observer" });
    cdp.responses.set("Runtime.evaluate", { result: { value: true } });
    const account = {
      id: crypto.randomUUID(),
      revision: 2,
      username: "fixture",
      label: null,
      ready: false,
    };
    const accounts = vi.fn(options.accounts ?? (async () => [account]));
    const fill = vi.fn(
      options.fill ??
        (async (input) => ((await input.write("target", "fixture")) ? "filled" : "stale")),
    );
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims({
        editingVersion: 2,
        clipboard: false,
        personFillVersion: options.negotiated === false ? undefined : 1,
      }),
      files,
      ledger,
      replaceSiteCookies,
      signIns: noSignIns(),
      sink,
      loginAuthority: {
        probe: async () => "unavailable",
        authorize: async () => ({
          kind: "ended",
          outcome: { kind: "unavailable", reason: "not-set-up" },
        }),
        fill: async () => "unavailable",
        end: async () => {},
        ...(options.missing === "accounts" ? {} : { personFillAccounts: accounts }),
        ...(options.missing === "fill" ? {} : { personFill: fill }),
      },
      nativePresentation: () => options.nativeLive?.() ?? true,
    });
    await controller.start();
    await flushMicrotasks();
    const world = cdp.sent.find(
      (entry) =>
        entry.method === "Runtime.addBinding" &&
        String(entry.parameters?.executionContextName).startsWith("opensteer-editing-"),
    )!.parameters!;
    cdp.emit("Runtime.executionContextCreated", {
      context: {
        id: 7,
        uniqueId: crypto.randomUUID(),
        name: world.executionContextName,
        origin: "https://untrusted.test",
        auxData: { frameId: "main", isDefault: false },
      },
    });
    const producer = crypto.randomUUID(),
      surfaceId = activeSurfaceId();
    const report = (
      bindingId = crypto.randomUUID(),
      activated = true,
      box = { x: 100, y: 100, width: 200, height: 30 },
    ) => {
      cdp.emit("Runtime.bindingCalled", {
        name: world.name,
        executionContextId: 7,
        payload: JSON.stringify({
          kind: "person-fill",
          bindingId,
          role: "username",
          activated,
          box,
          slots: { partner: true, group: false },
        }),
      });
      return bindingId;
    };
    const activate = () => {
      ledger.recordViewerInput(surfaceId, producer, options.native);
      return report();
    };
    const offers = () =>
      sink.messages.filter((message) => message.type === "browser.autofill.offer");
    const waitOffer = async () => {
      await vi.waitFor(() =>
        expect(offers().length, "The attributed field never offered accounts").toBeGreaterThan(0),
      );
      return offers().at(-1)!;
    };
    return {
      cdp,
      controller,
      account,
      accounts,
      fill,
      producer,
      surfaceId,
      report,
      activate,
      offers,
      waitOffer,
      blur: () =>
        cdp.emit("Runtime.bindingCalled", {
          name: world.name,
          executionContextId: 7,
          payload: JSON.stringify({ fieldId: null, field: null, caret: null }),
        }),
      focus: () =>
        cdp.emit("Runtime.bindingCalled", {
          name: world.name,
          executionContextId: 7,
          payload: JSON.stringify({ kind: "person-focus", bindingId: null }),
        }),
      choice: (offerId: string, producerId = producer) => ({
        type: "autofill.fill" as const,
        surfaceId,
        offerId,
        producerId,
        loginId: account.id,
        revision: account.revision,
      }),
    };
  }

  it("offers only after attributed activation newer than agent commands and upserts its anchor", async () => {
    const fixture = await autofillController();
    // A page laid out wider than the stage is captured cropped; the anchor stays viewport-relative.
    Object.defineProperty(page, "capture", {
      value: {
        read: () => ({ width: 800, height: 450, revision: 1, rasterScale: 1 }),
        subscribe: () => () => undefined,
      },
    });
    try {
      fixture.report();
      await flushMicrotasks();
      expect(fixture.accounts).not.toHaveBeenCalled();
      ledger.recordViewerInput(fixture.surfaceId, fixture.producer);
      ledger.recordAgentCommand(await page.targetId());
      fixture.report();
      await flushMicrotasks();
      expect(fixture.accounts).not.toHaveBeenCalled();
      const binding = fixture.activate();
      const offer = await fixture.waitOffer();
      expect(fixture.accounts).toHaveBeenCalledWith(
        expect.objectContaining({
          origin: "https://example.test",
          consumerToken: fixture.producer,
          presence: "elsewhere",
        }),
      );
      expect(offer.anchor).toEqual({
        x: 100 / 1280,
        y: 100 / 720,
        width: 200 / 1280,
        height: expect.closeTo(30 / 720),
      });
      fixture.report(binding, false);
      await vi.waitFor(() =>
        expect(fixture.offers(), "The bound anchor never updated").toHaveLength(2),
      );
      expect(fixture.offers()[1]?.offerId).toBe(offer.offerId);
      fixture.report(binding, false, { x: 100, y: -100, width: 200, height: 30 });
      await vi.waitFor(() =>
        expect(sink.messages, "A field scrolled out of view kept its offer").toContainEqual({
          type: "browser.autofill.withdrawn",
          surfaceId: fixture.surfaceId,
          consumerToken: fixture.producer,
          offerId: offer.offerId,
        }),
      );
    } finally {
      await fixture.controller.close();
    }
  });

  it.each(["agent", "focus", "navigation", "document"] as const)(
    "withdraws a live offer on %s",
    async (reason) => {
      const fixture = await autofillController();
      try {
        fixture.activate();
        const offer = await fixture.waitOffer();
        if (reason === "agent") ledger.recordAgentCommand(await page.targetId());
        if (reason === "focus") fixture.focus();
        if (reason === "navigation")
          fixture.cdp.emit("Page.frameNavigated", { frame: { id: "main" } });
        if (reason === "document")
          fixture.cdp.emit("Runtime.executionContextDestroyed", { executionContextId: 7 });
        await vi.waitFor(() =>
          expect(sink.messages, "The stale autofill offer was never withdrawn").toContainEqual({
            type: "browser.autofill.withdrawn",
            surfaceId: fixture.surfaceId,
            consumerToken: fixture.producer,
            offerId: offer.offerId,
          }),
        );
        await fixture.controller.handle(fixture.choice(offer.offerId));
        expect(fixture.fill).not.toHaveBeenCalled();
      } finally {
        await fixture.controller.close();
      }
    },
  );

  it("asks the authority to reuse only when the offer listed the account as confirmed", async () => {
    const fixture = await autofillController({
      accounts: async () => [{ ...fixture.account, ready: true }],
    });
    try {
      fixture.activate();
      const offer = await fixture.waitOffer();
      await fixture.controller.handle(fixture.choice(offer.offerId));
      expect(fixture.fill).toHaveBeenCalledWith(expect.objectContaining({ reuseOnly: true }));
    } finally {
      await fixture.controller.close();
    }
  });

  it("drops account replies from an older activation and accepts only one listed choice from its producer", async () => {
    const pending = Promise.withResolvers<import("@opensteer/protocol").PersonFillAccountView[]>();
    let called = 0;
    const fixture = await autofillController({
      accounts: async () =>
        ++called === 1
          ? withTimeout(pending.promise, 1000, {
              timeoutError: () => new Error("The older account lookup never settled"),
            })
          : [fixture.account],
    });
    try {
      fixture.activate();
      await vi.waitFor(() =>
        expect(fixture.accounts, "First account lookup never started").toHaveBeenCalledTimes(1),
      );
      fixture.activate();
      const offer = await fixture.waitOffer();
      pending.resolve([fixture.account]);
      await flushMicrotasks();
      expect(fixture.offers()).toHaveLength(1);
      await fixture.controller.handle(fixture.choice(offer.offerId, crypto.randomUUID()));
      await fixture.controller.handle({ ...fixture.choice(offer.offerId), revision: 3 });
      await fixture.controller.handle({
        ...fixture.choice(offer.offerId),
        loginId: crypto.randomUUID(),
      });
      expect(fixture.fill).not.toHaveBeenCalled();
      await Promise.all([
        fixture.controller.handle(fixture.choice(offer.offerId)),
        fixture.controller.handle(fixture.choice(offer.offerId)),
      ]);
      expect(fixture.fill).toHaveBeenCalledTimes(1);
      // The offer listed this account as unconfirmed, so the authority may confirm it.
      expect(fixture.fill).toHaveBeenCalledWith(expect.objectContaining({ reuseOnly: false }));
      expect(sink.messages).toContainEqual({
        type: "browser.autofill.result",
        surfaceId: fixture.surfaceId,
        consumerToken: fixture.producer,
        offerId: offer.offerId,
        status: "filled",
      });
    } finally {
      pending.resolve([]);
      await fixture.controller.close();
    }
  });

  it("keeps plain blur usable but refuses native presence after its presentation ends", async () => {
    let live = true;
    const fixture = await autofillController({ native: true, nativeLive: () => live });
    try {
      fixture.activate();
      const offer = await fixture.waitOffer();
      expect(fixture.accounts).toHaveBeenCalledWith(expect.objectContaining({ presence: "here" }));
      fixture.blur();
      expect(
        sink.messages.filter((message) => message.type === "browser.autofill.withdrawn"),
      ).toEqual([]);
      live = false;
      await fixture.controller.handle(fixture.choice(offer.offerId));
      expect(fixture.fill).not.toHaveBeenCalled();
      expect(sink.messages).toContainEqual({
        type: "browser.autofill.result",
        surfaceId: fixture.surfaceId,
        consumerToken: fixture.producer,
        offerId: offer.offerId,
        status: "unavailable",
      });
    } finally {
      await fixture.controller.close();
    }
  });

  it("never negotiates or offers person fill without its ticket claim", async () => {
    const fixture = await autofillController({ negotiated: false });
    try {
      fixture.activate();
      await flushMicrotasks();
      expect(sink.messages[0]).not.toHaveProperty("personFillVersion");
      expect(fixture.accounts).not.toHaveBeenCalled();
      await fixture.controller.handle(fixture.choice(crypto.randomUUID()));
      expect(fixture.fill).not.toHaveBeenCalled();
    } finally {
      await fixture.controller.close();
    }
  });

  it.each(["accounts", "fill"] as const)(
    "requires the authority's %s method before negotiating autofill",
    async (missing) => {
      const fixture = await autofillController({ missing });
      try {
        fixture.activate();
        await flushMicrotasks();
        expect(sink.messages[0]).not.toHaveProperty("personFillVersion");
        expect(fixture.accounts).not.toHaveBeenCalled();
      } finally {
        await fixture.controller.close();
      }
    },
  );

  it("aborts a claimed fill and refuses its delayed write when an agent command reaches the page", async () => {
    const waiting = Promise.withResolvers<void>();
    let wrote: boolean | undefined;
    let aborted: boolean | undefined;
    const fixture = await autofillController({
      fill: async (input) => {
        await withTimeout(waiting.promise, 1000, {
          timeoutError: () => new Error("The pending fill was never released"),
        });
        aborted = input.signal.aborted;
        wrote = await input.write("target", "fixture");
        return wrote ? "filled" : "stale";
      },
    });
    let filling: Promise<void> | undefined;
    try {
      fixture.activate();
      const offer = await fixture.waitOffer();
      filling = fixture.controller.handle(fixture.choice(offer.offerId));
      await vi.waitFor(() =>
        expect(fixture.fill, "The chosen fill never started").toHaveBeenCalledTimes(1),
      );
      ledger.recordAgentCommand(await page.targetId());
      waiting.resolve();
      await filling;
      expect(aborted).toBe(true);
      expect(wrote).toBe(false);
    } finally {
      waiting.resolve();
      await filling;
      await fixture.controller.close();
    }
  });

  function createController(
    maxPendingCommands?: number,
    outputLimits: { maxPendingMessageBytes?: number; maxPendingMessages?: number } = {},
    claims: BrowserAttachTicketClaims = validClaims(),
  ): BrowserController {
    return new BrowserController({
      cdpRouter,
      claims,
      files,
      ledger,
      replaceSiteCookies,
      ...(maxPendingCommands === undefined ? {} : { maxPendingCommands }),
      ...outputLimits,
      platform: "darwin",
      signIns: noSignIns(),
      sink,
    });
  }

  function activeSurfaceId() {
    const surfaceId = ledger.active()?.surface.id;
    if (!surfaceId) throw new Error("Missing active browser surface");
    return surfaceId;
  }

  describe("page references", () => {
    const candidate = async (controller: BrowserController, surfaceId: string) => {
      const requestId = globalThis.crypto.randomUUID();
      await controller.handle({
        type: "cdp.command",
        requestId,
        command: { method: browserHostMethods.contextCandidate, parameters: { surfaceId } },
      });
      return sink.messages.find(
        (message) =>
          (message.type === "cdp.result" || message.type === "cdp.error") &&
          message.requestId === requestId,
      );
    };
    const started = async () => {
      const controller = new BrowserController({
        cdpRouter,
        claims: validClaims(),
        files,
        ledger,
        replaceSiteCookies,
        platform: "darwin",
        signIns: noSignIns(),
        sink,
      });
      await controller.start();
      for (let turn = 0; turn < 20; turn += 1) await flushMicrotasks();
      return controller;
    };

    it("answers from the ledger without a CDP command, with no title before the document names one", async () => {
      const controller = await started();
      try {
        const surface = ledger.snapshot()[0]!;
        const sent = page.cdpSession.sent.length;
        expect(await candidate(controller, surface.id)).toMatchObject({
          type: "cdp.result",
          result: {
            documentId: surface.documentId,
            title: "Controlled",
            url: "https://example.test",
          },
        });
        // The next document's own title has not been read yet.
        page.cdpSession.responses.set("Runtime.evaluate", () => new Promise(() => undefined));
        page.navigate("https://example.test/next", "Next");
        // Background sampling is not the read's; let it reach its held evaluation.
        for (let turn = 0; turn < 20; turn += 1) await flushMicrotasks();
        const next = ledger.snapshot()[0]!;
        const before = page.cdpSession.sent.length;
        expect(await candidate(controller, surface.id)).toMatchObject({
          type: "cdp.result",
          result: { documentId: next.documentId, title: "", url: "https://example.test/next" },
        });
        expect(page.cdpSession.sent.length).toBe(before);
        expect(sent).toBeLessThanOrEqual(before);
        expect(next.title).toBe("");
      } finally {
        await controller.close();
        await ledger.close();
      }
    });

    it("refuses a page reference while the live address is ahead of the committed document", async () => {
      const controller = await started();
      try {
        const surface = ledger.snapshot()[0]!;
        vi.spyOn(page, "url").mockReturnValue("https://example.test/ahead");
        expect(await candidate(controller, surface.id)).toMatchObject({
          type: "cdp.error",
          error: { code: "conflict" },
        });
      } finally {
        await controller.close();
        await ledger.close();
      }
    });

    it("exports parsed cookies on state.export, skips opaque partitions, and refuses view-only attachments", async () => {
      const controller = new BrowserController({
        cdpRouter,
        claims: validClaims(),
        files,
        ledger,
        replaceSiteCookies,
        readCookies: async () => [
          {
            domain: ".github.com",
            expires: -1,
            httpOnly: true,
            name: "user_session",
            path: "/",
            sameSite: "Lax",
            secure: true,
            value: "tok-1",
          },
          {
            domain: "opaque.example",
            expires: -1,
            httpOnly: false,
            name: "skip_me",
            partitionKeyOpaque: true,
            path: "/",
            secure: true,
            value: "opaque",
          },
        ],
        platform: "darwin",
        signIns: noSignIns(),
        sink,
      });
      await controller.start();
      try {
        const opId = crypto.randomUUID();
        await controller.handle({ type: "state.export", operationId: opId });
        expect(sink.messages.find((m) => m.type === "state.export.result")).toEqual({
          type: "state.export.result",
          operationId: opId,
          error: null,
          cookies: [
            {
              domain: ".github.com",
              expires: -1,
              hostOnly: false,
              httpOnly: true,
              name: "user_session",
              path: "/",
              sameSite: "Lax",
              secure: true,
              value: "tok-1",
            },
          ],
        });
      } finally {
        await controller.close();
      }
    });

    it("refuses state.export on a view-only session", async () => {
      const controller = new BrowserController({
        cdpRouter,
        claims: validClaims({ access: "read" }),
        files,
        ledger,
        replaceSiteCookies,
        readCookies: async () => [],
        platform: "darwin",
        signIns: noSignIns(),
        sink,
      });
      await controller.start();
      try {
        const opId = crypto.randomUUID();
        await controller.handle({ type: "state.export", operationId: opId });
        expect(sink.messages.find((m) => m.type === "state.export.result")).toEqual({
          type: "state.export.result",
          operationId: opId,
          error: {
            code: "forbidden",
            message: "Browser state transfer requires read-write access.",
            retryable: false,
            unsent: true,
          },
        });
      } finally {
        await controller.close();
      }
    });

    it("paginates state.export across site-aligned chunks under 1 MiB and skips oversized sites without failing jars above 6 MiB", async () => {
      const payload = "v".repeat(32 * 1_024);
      const bigJar: Array<Record<string, unknown>> = [];
      // 22 normal sites x 10 cookies x 32 KiB ~= 7 MiB total (exceeds old 6 MiB dead-end and 1 MiB frame cap).
      for (let s = 0; s < 22; s++) {
        const domain = `site-${String(s).padStart(2, "0")}.example`;
        for (let c = 0; c < 10; c++) {
          bigJar.push({
            domain,
            expires: -1,
            httpOnly: true,
            name: `k_${c}`,
            path: "/",
            sameSite: "Lax",
            secure: true,
            value: payload,
          });
        }
      }
      // 1 monster site (~1.2 MiB > 960 KiB per-site limit) must be skipped, not abort the rest.
      for (let c = 0; c < 40; c++) {
        bigJar.push({
          domain: "monster.example",
          expires: -1,
          httpOnly: true,
          name: `big_${c}`,
          path: "/",
          sameSite: "Lax",
          secure: true,
          value: payload,
        });
      }

      const controller = new BrowserController({
        cdpRouter,
        claims: validClaims(),
        files,
        ledger,
        replaceSiteCookies,
        readCookies: async () => bigJar,
        platform: "darwin",
        signIns: noSignIns(),
        sink,
      });
      await controller.start();
      try {
        const collectedCookies: unknown[] = [];
        const collectedSkipped: unknown[] = [];
        let afterSite: string | undefined;
        let chunks = 0;
        for (;;) {
          const opId = crypto.randomUUID();
          await controller.handle({
            type: "state.export",
            operationId: opId,
            ...(afterSite ? { afterSite } : {}),
          } as never);
          const reply = sink.messages.find(
            (m) => m.type === "state.export.result" && m.operationId === opId,
          ) as
            | {
                error: unknown;
                cookies?: unknown[];
                skipped?: unknown[];
                nextAfterSite?: string;
              }
            | undefined;
          expect(reply).toBeDefined();
          expect(reply?.error).toBeNull();
          expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(1 * 1_024 * 1_024);
          collectedCookies.push(...(reply?.cookies ?? []));
          collectedSkipped.push(...(reply?.skipped ?? []));
          chunks++;
          if (!reply?.nextAfterSite) break;
          if (afterSite) expect(reply.nextAfterSite > afterSite).toBe(true);
          afterSite = reply.nextAfterSite;
          expect(chunks).toBeLessThan(50);
        }
        expect(chunks).toBeGreaterThanOrEqual(8);
        expect(collectedCookies).toHaveLength(220);
        expect(collectedSkipped).toEqual([
          { site: "https://monster.example", reason: "too-large" },
        ]);
      } finally {
        await controller.close();
      }
    });
  });
});

function command(method: string, page: FakePage) {
  return [...page.cdpSession.sent].reverse().find((entry) => entry.method === method);
}

function commandsNamed(method: string, page: FakePage) {
  return page.cdpSession.sent.filter((entry) => entry.method === method);
}

function noSignIns(): HostSignIns {
  return new HostSignIns({
    authority: undefined,
    runtimeId: "test-runtime",
  });
}
