import { randomUUID } from "node:crypto";
import { SessionCdpRouter } from "@opensteer/browser-core";
import { beforeEach, describe, expect, it } from "vitest";
import {
  FakeBrowserCdpBackend,
  FakeContext,
  FakePage,
  FakeSink,
  flushMicrotasks,
  testSessionFilesRoot,
  validClaims,
} from "../test-support/fakes.js";
import type { EngineClipboard } from "./backend.js";
import { BrowserController } from "./controller.js";
import { HostSignIns } from "./host-sign-ins.js";
import { SessionFiles } from "./session-files.js";
import { SurfaceLedger } from "./surface-ledger.js";

function noSignIns(): HostSignIns {
  return new HostSignIns({
    authority: undefined,
    runtimeId: "test-runtime",
  });
}

describe("BrowserController clipboard copy on focus blur", () => {
  let context: FakeContext;
  let page: FakePage;
  let ledger: SurfaceLedger;
  let cdpRouter: SessionCdpRouter;
  let sink: FakeSink;
  const replaceSiteCookies = () => Promise.resolve();
  const files = new SessionFiles(testSessionFilesRoot());

  beforeEach(async () => {
    page = new FakePage({ title: "Article", url: "https://example.test/post" });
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

  it("completes a queued clipboard.copy when a non-departing blur cancel follows Cmd+C", async () => {
    const paragraph = "copied paragraph";
    const metaEntered = Promise.withResolvers<void>();
    const metaRelease = Promise.withResolvers<Record<string, unknown>>();
    let copyDispatched = false;
    const clipboard: EngineClipboard = {
      open: async () => {
        copyDispatched = false;
        return {
          close: async () =>
            copyDispatched ? [{ type: "text/plain", bytes: Buffer.from(paragraph, "utf8") }] : null,
        };
      },
    };
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims({ editingVersion: 2, clipboard: true }),
      clipboard,
      files,
      ledger,
      platform: "linux",
      replaceSiteCookies,
      signIns: noSignIns(),
      sink,
    });
    await controller.start();
    try {
      await flushMicrotasks();
      const active = ledger.active();
      if (!active) throw new Error("Missing active browser surface");
      const surfaceId = active.surface.id;
      const editing = sink.messages.find((message) => message.type === "browser.editing");
      if (editing?.type !== "browser.editing") throw new Error("Missing browser.editing context");
      const contextId = editing.context.contextId;
      const producerId = randomUUID();
      const operationId = randomUUID();

      page.cdpSession.responses.set(
        "Input.dispatchKeyEvent",
        (params?: Record<string, unknown>) => {
          if (params?.code === "MetaLeft" && params?.type !== "keyUp") {
            metaEntered.resolve();
            return metaRelease.promise;
          }
          if (Array.isArray(params?.commands) && params.commands.includes("copy")) {
            copyDispatched = true;
          }
          return {};
        },
      );

      // Cmd down starts running in the input lane; Cmd+C queues clipboard.copy behind it.
      const metaDown = controller.handle({
        type: "input.key",
        surfaceId,
        action: "down",
        key: "Meta",
        code: "MetaLeft",
        modifiers: ["primary"],
        producerId,
        consumerToken: producerId,
        inputGeneration: 0,
      });
      await metaEntered.promise;

      const copy = controller.handle({
        type: "clipboard.copy",
        surfaceId,
        operationId,
        contextId,
        producerId,
        consumerToken: producerId,
        inputGeneration: 0,
      });

      // Clicking the composer or switching windows immediately after Cmd+C sends a blur cancel.
      const blurCancel = controller.handle({
        type: "input.cancel",
        surfaceId,
        producerId,
        inputGeneration: 0,
      });

      metaRelease.resolve({});
      await Promise.all([metaDown, copy, blurCancel]);

      const result = sink.messages.find(
        (message) => message.type === "clipboard.result" && message.operationId === operationId,
      );
      expect(result).toMatchObject({
        type: "clipboard.result",
        surfaceId,
        operationId,
        consumerToken: producerId,
        outcome: "copied",
        items: [{ type: "text/plain", size: paragraph.length }],
      });
      expect(
        page.cdpSession.sent.some(
          (entry) =>
            entry.method === "Input.dispatchKeyEvent" &&
            entry.parameters?.type === "keyUp" &&
            entry.parameters?.code === "MetaLeft",
        ),
      ).toBe(true);
    } finally {
      metaRelease.resolve({});
      await controller.close();
      await ledger.close();
    }
  });

  it("still cancels a queued clipboard.copy when the viewer departs", async () => {
    const metaEntered = Promise.withResolvers<void>();
    const metaRelease = Promise.withResolvers<Record<string, unknown>>();
    const clipboard: EngineClipboard = {
      open: async () => ({ close: async () => null }),
    };
    const controller = new BrowserController({
      cdpRouter,
      claims: validClaims({ editingVersion: 2, clipboard: true }),
      clipboard,
      files,
      ledger,
      platform: "linux",
      replaceSiteCookies,
      signIns: noSignIns(),
      sink,
    });
    await controller.start();
    try {
      await flushMicrotasks();
      const active = ledger.active();
      if (!active) throw new Error("Missing active browser surface");
      const surfaceId = active.surface.id;
      const editing = sink.messages.find((message) => message.type === "browser.editing");
      if (editing?.type !== "browser.editing") throw new Error("Missing browser.editing context");
      const contextId = editing.context.contextId;
      const producerId = randomUUID();
      const operationId = randomUUID();

      page.cdpSession.responses.set(
        "Input.dispatchKeyEvent",
        (params?: Record<string, unknown>) => {
          if (params?.code === "MetaLeft" && params?.type !== "keyUp") {
            metaEntered.resolve();
            return metaRelease.promise;
          }
          return {};
        },
      );

      const metaDown = controller.handle({
        type: "input.key",
        surfaceId,
        action: "down",
        key: "Meta",
        code: "MetaLeft",
        modifiers: ["primary"],
        producerId,
        consumerToken: producerId,
        inputGeneration: 0,
      });
      await metaEntered.promise;

      const copy = controller.handle({
        type: "clipboard.copy",
        surfaceId,
        operationId,
        contextId,
        producerId,
        consumerToken: producerId,
        inputGeneration: 0,
      });

      const departCancel = controller.handle({
        type: "input.cancel",
        surfaceId,
        producerId,
        inputGeneration: 0,
        ended: true,
      });

      metaRelease.resolve({});
      await Promise.all([metaDown, copy, departCancel]);

      const result = sink.messages.find(
        (message) => message.type === "clipboard.result" && message.operationId === operationId,
      );
      expect(result).toMatchObject({
        type: "clipboard.result",
        surfaceId,
        operationId,
        consumerToken: producerId,
        outcome: "refused",
      });
    } finally {
      metaRelease.resolve({});
      await controller.close();
      await ledger.close();
    }
  });
});
