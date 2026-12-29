import { randomUUID } from "node:crypto";
import { SessionCdpRouter } from "@opensteer/browser-core";
import {
  BrowserRuntimeServerMessageSchema,
  BrowserSurfaceIdSchema,
  type BrowserRuntimeServerMessage,
} from "@opensteer/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import {
  FakeBrowserCdpBackend,
  FakeContext,
  FakePage,
  flushMicrotasks,
  testSessionFilesRoot,
  validClaims,
} from "../test-support/fakes.js";
import type { EngineClipboard } from "./backend.js";
import { BrowserController, type BrowserControllerSink } from "./controller.js";
import { pageClipboardWrite, publishClipboardItems } from "./editing-clipboard.js";
import { HostSignIns } from "./host-sign-ins.js";
import { SessionFiles } from "./session-files.js";
import { SurfaceLedger } from "./surface-ledger.js";

function noSignIns(): HostSignIns {
  return new HostSignIns({
    authority: undefined,
    runtimeId: "test-runtime",
  });
}

describe("Cloud browser clipboard publishing with Chromium web custom formats", () => {
  let context: FakeContext;
  let page: FakePage;
  let ledger: SurfaceLedger;
  let cdpRouter: SessionCdpRouter;
  const replaceSiteCookies = () => Promise.resolve();
  const files = new SessionFiles(testSessionFilesRoot());

  beforeEach(async () => {
    page = new FakePage({ title: "Document", url: "https://docs.example.test/doc" });
    context = new FakeContext([page]);
    cdpRouter = new SessionCdpRouter(new FakeBrowserCdpBackend(context));
    ledger = new SurfaceLedger(context, {
      claimTarget: (targetId) => cdpRouter.claimTarget(validClaims().sessionId, targetId),
      releaseTarget: (targetId) => cdpRouter.releaseTarget(validClaims().sessionId, targetId),
      initialViewport: { devicePixelRatio: 1, height: 720, width: 1_280 },
      rootPages: [page],
    });
    cdpRouter.registerSession(
      validClaims().sessionId,
      await page.targetId(),
      (targetId) => ledger.resolveTarget(targetId),
      files.root,
    );
    await ledger.start();
  });

  it("delivers valid text and HTML from clipboard.copy when the page also writes a Chromium web custom format", async () => {
    const plain = "copied paragraph";
    const html = '<p>copied paragraph</p><img src="https://docs.example.test/pic.png">';
    const messages: BrowserRuntimeServerMessage[] = [];
    const validatingSink: BrowserControllerSink = {
      sendServer: async (message) => {
        messages.push(BrowserRuntimeServerMessageSchema.parse(message));
      },
    };
    let copyDispatched = false;
    const clipboard: EngineClipboard = {
      open: async () => {
        copyDispatched = false;
        return {
          close: async () =>
            copyDispatched
              ? [
                  { type: "text/plain", bytes: Buffer.from(plain, "utf8") },
                  { type: "text/html", bytes: Buffer.from(html, "utf8") },
                  {
                    type: "web application/x-app-doc",
                    bytes: Buffer.from('{"node":1}', "utf8"),
                  },
                ]
              : null,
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
      sink: validatingSink,
    });
    await controller.start();
    try {
      await flushMicrotasks();
      const active = ledger.active();
      if (!active) throw new Error("Missing active browser surface");
      const surfaceId = active.surface.id;
      const editing = messages.find((message) => message.type === "browser.editing");
      if (editing?.type !== "browser.editing") throw new Error("Missing browser.editing context");
      const contextId = editing.context.contextId;
      const producerId = randomUUID();
      const operationId = randomUUID();

      page.cdpSession.responses.set(
        "Input.dispatchKeyEvent",
        (params?: Record<string, unknown>) => {
          if (Array.isArray(params?.commands) && params.commands.includes("copy")) {
            copyDispatched = true;
          }
          return {};
        },
      );

      await controller.handle({
        type: "clipboard.copy",
        surfaceId,
        operationId,
        contextId,
        producerId,
        consumerToken: producerId,
      });

      const result = messages.find(
        (message) => message.type === "clipboard.result" && message.operationId === operationId,
      );
      expect(result).toMatchObject({
        type: "clipboard.result",
        surfaceId,
        operationId,
        consumerToken: producerId,
        outcome: "copied",
        items: [
          { type: "text/plain", size: Buffer.byteLength(plain, "utf8") },
          { type: "text/html", size: Buffer.byteLength(html, "utf8") },
        ],
      });

      const part = messages.find(
        (message) => message.type === "clipboard.part" && message.part.operationId === operationId,
      );
      if (part?.type !== "clipboard.part") throw new Error("Missing clipboard.part");
      expect(Buffer.from(part.part.data, "base64").toString("utf8")).toBe(plain + html);
    } finally {
      await controller.close();
      await ledger.close();
    }
  });

  it("publishes valid clipboard.written representations when a page write includes a Chromium web custom format", async () => {
    const surfaceId = BrowserSurfaceIdSchema.parse("page-1");
    const consumerToken = randomUUID();
    const plain = "copied paragraph";
    const published: BrowserRuntimeServerMessage[] = [];

    await publishClipboardItems(
      pageClipboardWrite(surfaceId, consumerToken),
      [
        { type: "text/plain", bytes: Buffer.from(plain, "utf8") },
        { type: "web text/x-app-meta", bytes: Buffer.from("meta", "utf8") },
      ],
      async (message) => {
        published.push(BrowserRuntimeServerMessageSchema.parse(message));
      },
    );

    expect(published[0]).toMatchObject({
      type: "clipboard.written",
      surfaceId,
      consumerToken,
      items: [{ type: "text/plain", size: Buffer.byteLength(plain, "utf8") }],
    });
    expect(published[1]).toMatchObject({
      type: "clipboard.part",
      consumerToken,
      part: {
        index: 0,
        data: Buffer.from(plain, "utf8").toString("base64"),
      },
    });

    const onlyCustom: BrowserRuntimeServerMessage[] = [];
    await publishClipboardItems(
      {
        type: "clipboard.result",
        surfaceId,
        operationId: randomUUID(),
        consumerToken,
        outcome: "copied",
      },
      [{ type: "web application/x-app-doc", bytes: Buffer.from("{}", "utf8") }],
      async (message) => {
        onlyCustom.push(BrowserRuntimeServerMessageSchema.parse(message));
      },
    );
    expect(onlyCustom).toMatchObject([{ type: "clipboard.result", outcome: "empty" }]);
  });
});
