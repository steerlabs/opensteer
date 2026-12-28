import { randomUUID } from "node:crypto";
import { SessionCdpRouter } from "@opensteer/browser-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeBrowserCdpBackend,
  FakeContext,
  FakePage,
  FakeSink,
  testSessionFilesRoot,
  validClaims,
} from "../test-support/fakes.js";
import type { EngineClipboard, EngineClipboardItem } from "./backend.js";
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

describe("BrowserController page clipboard write scope", () => {
  let context: FakeContext;
  let page: FakePage;
  let ledger: SurfaceLedger;
  let cdpRouter: SessionCdpRouter;
  let sink: FakeSink;
  const replaceSiteCookies = () => Promise.resolve();
  const files = new SessionFiles(testSessionFilesRoot());

  beforeEach(async () => {
    page = new FakePage({ title: "Docs", url: "https://example.test/docs" });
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

  it("keeps a Copy button's clipboard scope open across the viewer's own pointer move without extending it", async () => {
    let scopeOpen = false;
    let writtenInScope: EngineClipboardItem[] | null = null;
    const clipboard: EngineClipboard = {
      open: async () => {
        scopeOpen = true;
        writtenInScope = null;
        return {
          close: async () => {
            scopeOpen = false;
            const captured = writtenInScope;
            writtenInScope = null;
            return captured;
          },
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
      vi.useFakeTimers();
      const active = ledger.active();
      if (!active) throw new Error("Missing active browser surface");
      const surfaceId = active.surface.id;
      const consumerToken = randomUUID();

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

      await vi.advanceTimersByTimeAsync(250);
      // Moving the cursor away right after clicking Copy must not drop an async page write.
      await controller.handle({
        type: "input.pointer",
        surfaceId,
        action: "move",
        button: "none",
        x: 0.55,
        y: 0.55,
        viewportWidth: 800,
        viewportHeight: 600,
        consumerToken,
        producerId: consumerToken,
      });

      const copied = "copied from button";
      if (scopeOpen) {
        writtenInScope = [{ type: "text/plain", bytes: Buffer.from(copied, "utf8") }];
      }
      // The move must not extend the original 500 ms window.
      await vi.advanceTimersByTimeAsync(250);
      expect(scopeOpen).toBe(false);

      const written = sink.messages.find((message) => message.type === "clipboard.written");
      expect(written).toMatchObject({
        type: "clipboard.written",
        surfaceId,
        consumerToken,
        items: [{ type: "text/plain", size: copied.length }],
      });
    } finally {
      vi.useRealTimers();
      await controller.close();
      await ledger.close();
    }
  });

  it("captures a Copy button activated on Space keyup and closes the scope on rival pointer moves", async () => {
    let scopeOpen = false;
    let writtenInScope: EngineClipboardItem[] | null = null;
    const clipboard: EngineClipboard = {
      open: async () => {
        scopeOpen = true;
        writtenInScope = null;
        return {
          close: async () => {
            scopeOpen = false;
            const captured = writtenInScope;
            writtenInScope = null;
            return captured;
          },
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
      vi.useFakeTimers();
      const active = ledger.active();
      if (!active) throw new Error("Missing active browser surface");
      const surfaceId = active.surface.id;
      const consumerToken = randomUUID();
      const copied = "space activated copy";

      // HTML <button> fires click on Space keyup, not keydown.
      page.cdpSession.responses.set(
        "Input.dispatchKeyEvent",
        (params?: Record<string, unknown>) => {
          if (params?.type === "keyUp" && params?.code === "Space" && scopeOpen) {
            writtenInScope = [{ type: "text/plain", bytes: Buffer.from(copied, "utf8") }];
          }
          return {};
        },
      );

      await controller.handle({
        type: "input.key",
        surfaceId,
        action: "down",
        key: " ",
        code: "Space",
        modifiers: [],
        consumerToken,
        producerId: consumerToken,
      });
      await controller.handle({
        type: "input.key",
        surfaceId,
        action: "up",
        key: " ",
        code: "Space",
        modifiers: [],
        consumerToken,
        producerId: consumerToken,
      });
      await vi.advanceTimersByTimeAsync(500);

      const written = sink.messages.find((message) => message.type === "clipboard.written");
      expect(written).toMatchObject({
        type: "clipboard.written",
        surfaceId,
        consumerToken,
        items: [{ type: "text/plain", size: copied.length }],
      });

      // Another viewer's pointer move still closes the active scope immediately.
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
      expect(scopeOpen).toBe(true);
      await controller.handle({
        type: "input.pointer",
        surfaceId,
        action: "move",
        button: "none",
        x: 0.6,
        y: 0.6,
        viewportWidth: 800,
        viewportHeight: 600,
        producerId: randomUUID(),
      });
      expect(scopeOpen).toBe(false);
    } finally {
      vi.useRealTimers();
      await controller.close();
      await ledger.close();
    }
  });

  it("ends a page clipboard write scope when an agent sends a standard CDP command and allows the next click", async () => {
    let scopeOpen = false;
    let writtenInScope: EngineClipboardItem[] | null = null;
    const clipboard: EngineClipboard = {
      open: async () => {
        scopeOpen = true;
        writtenInScope = null;
        return {
          close: async () => {
            scopeOpen = false;
            const captured = writtenInScope;
            writtenInScope = null;
            return captured;
          },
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
    const standard = controller.openStandardCdp(false, () => undefined);
    try {
      const targetId = await page.targetId();
      const { sessionId } = (await standard.send({
        method: "Target.attachToTarget",
        parameters: { targetId, flatten: true },
      })) as { sessionId: string };
      vi.useFakeTimers();
      const active = ledger.active();
      if (!active) throw new Error("Missing active browser surface");
      const surfaceId = active.surface.id;
      const consumerToken = randomUUID();

      const clickCopy = async () => {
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
      };

      // A browser-level standard CDP command ends the active write scope before the page writes.
      await clickCopy();
      expect(scopeOpen).toBe(true);
      await standard.send({ method: "Browser.getVersion" });
      if (scopeOpen) {
        writtenInScope = [{ type: "text/plain", bytes: Buffer.from("suppressed browser", "utf8") }];
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(scopeOpen).toBe(false);
      expect(sink.messages.filter((message) => message.type === "clipboard.written")).toEqual([]);

      // A page-session standard CDP command also ends the active write scope before the page writes.
      await clickCopy();
      expect(scopeOpen).toBe(true);
      await standard.send({
        method: "Runtime.evaluate",
        parameters: { expression: "1" },
        sessionId,
      });
      if (scopeOpen) {
        writtenInScope = [{ type: "text/plain", bytes: Buffer.from("suppressed page", "utf8") }];
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(scopeOpen).toBe(false);
      expect(sink.messages.filter((message) => message.type === "clipboard.written")).toEqual([]);

      // Once the standard CDP command has finished, the next click publishes normally.
      const copied = "copied on next click";
      await clickCopy();
      expect(scopeOpen).toBe(true);
      if (scopeOpen) {
        writtenInScope = [{ type: "text/plain", bytes: Buffer.from(copied, "utf8") }];
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(scopeOpen).toBe(false);
      const written = sink.messages.filter((message) => message.type === "clipboard.written");
      expect(written).toHaveLength(1);
      expect(written[0]).toMatchObject({
        type: "clipboard.written",
        surfaceId,
        consumerToken,
        items: [{ type: "text/plain", size: copied.length }],
      });
    } finally {
      standard.close();
      vi.useRealTimers();
      await controller.close();
      await ledger.close();
    }
  });

  it("ends a page clipboard write scope when another controller's agent acts through the shared ledger", async () => {
    let scopeOpen = false;
    let writtenInScope: EngineClipboardItem[] | null = null;
    const clipboard: EngineClipboard = {
      open: async () => {
        scopeOpen = true;
        writtenInScope = null;
        return {
          close: async () => {
            scopeOpen = false;
            const captured = writtenInScope;
            writtenInScope = null;
            return captured;
          },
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
    const peerController = new BrowserController({
      cdpRouter,
      claims: validClaims(),
      files,
      ledger,
      platform: "linux",
      replaceSiteCookies,
      signIns: noSignIns(),
      sink: new FakeSink(),
    });
    await controller.start();
    await peerController.start();
    const peerStandard = peerController.openStandardCdp(false, () => undefined);
    try {
      const targetId = await page.targetId();
      const { sessionId } = (await peerStandard.send({
        method: "Target.attachToTarget",
        parameters: { targetId, flatten: true },
      })) as { sessionId: string };
      vi.useFakeTimers();
      const active = ledger.active();
      if (!active) throw new Error("Missing active browser surface");
      const surfaceId = active.surface.id;
      const consumerToken = randomUUID();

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
      expect(scopeOpen).toBe(true);

      await peerStandard.send({
        method: "Runtime.evaluate",
        parameters: { expression: "1" },
        sessionId,
      });
      if (scopeOpen) {
        writtenInScope = [{ type: "text/plain", bytes: Buffer.from("suppressed peer", "utf8") }];
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(scopeOpen).toBe(false);
      expect(sink.messages.filter((message) => message.type === "clipboard.written")).toEqual([]);
    } finally {
      peerStandard.close();
      vi.useRealTimers();
      await peerController.close();
      await controller.close();
      await ledger.close();
    }
  });
});
