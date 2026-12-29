import { randomUUID } from "node:crypto";
import {
  BrowserController,
  HostSignIns,
  SessionCdpRouter,
  SessionFiles,
  SurfaceLedger,
} from "@opensteer/browser-runtime-core";
import {
  FakeBrowserCdpBackend,
  FakeContext,
  FakePage,
  FakeSink,
  testSessionFilesRoot,
  validClaims,
} from "@opensteer/browser-runtime-core/test-support";
import { createId } from "@opensteer/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BrowserService } from "../browser/browser-service.js";
import { BrowserReplService } from "./browser-repl-service.js";
import { createBrowserUsePort, type BrowserUseTabAccess } from "./browser-use-port.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const claims = validClaims();
  const page = new FakePage({ title: "Order form", url: "https://example.test/form" });
  const context = new FakeContext([page]);
  const cdpRouter = new SessionCdpRouter(new FakeBrowserCdpBackend(context));
  const files = new SessionFiles(testSessionFilesRoot());
  const ledger = new SurfaceLedger(context, {
    claimTarget: (targetId) => cdpRouter.claimTarget(claims.sessionId, targetId),
    releaseTarget: (targetId) => cdpRouter.releaseTarget(claims.sessionId, targetId),
    initialViewport: { devicePixelRatio: 1, height: 600, width: 800 },
    rootPages: [page],
  });
  cdpRouter.registerSession(
    claims.sessionId,
    await page.targetId(),
    (targetId) => ledger.resolveTarget(targetId),
    files.root,
  );
  await ledger.start();
  const sink = new FakeSink();
  const controller = new BrowserController({
    cdpRouter,
    claims,
    files,
    ledger,
    platform: "darwin",
    replaceSiteCookies: () => Promise.resolve(),
    signIns: new HostSignIns({ authority: undefined, runtimeId: "test-runtime" }),
    sink,
  });
  await controller.start();
  page.cdpSession.responses.set(
    "Runtime.evaluate",
    (parameters: Record<string, unknown> | undefined) => {
      if (parameters?.uniqueContextId !== undefined)
        return { result: { value: { href: "https://example.test/form", title: "Order form" } } };
      return {
        result: {
          value: {
            url: "https://example.test/form",
            title: "Order form",
            w: 800,
            h: 600,
            sx: 0,
            sy: 0,
            pw: 800,
            ph: 1200,
          },
        },
      };
    },
  );

  const tabId = ledger.snapshot()[0]!.id;
  const owner = { kind: "task", threadId: createId("thread") } as const;
  const authority = { ownerId: createId("user"), agentBindingId: `run:${createId("run")}` };
  const binding = {
    tabId,
    sessionId: claims.sessionId,
    backend: "cdp" as const,
    reloaded: false,
  };
  const tabs = {
    async *pages() {
      yield { tabId, url: "https://example.test/form", title: "Order form", profile: "Personal" };
    },
    bind: vi.fn<BrowserUseTabAccess["bind"]>(async () => ({ binding, owner })),
    open: vi.fn<BrowserUseTabAccess["open"]>(async () => ({ binding, owner })),
  };
  type Attach = BrowserService["attachCdpForAgent"];
  type Relay = Awaited<ReturnType<Attach>>;
  let end: Parameters<Attach>[2];
  const dispatch = vi.fn<Relay["dispatch"]>(async (command) => {
    const requestId = randomUUID();
    await controller.handle({ type: "cdp.command", requestId, command });
    const reply = sink.messages.findLast(
      (message): message is Extract<typeof message, { type: "cdp.result" | "cdp.error" }> =>
        (message.type === "cdp.result" || message.type === "cdp.error") &&
        message.requestId === requestId,
    );
    if (!reply) throw new Error(`Missing CDP reply for ${command.method}`);
    if (reply.type === "cdp.error") throw new Error(reply.error.message);
    return { result: Promise.resolve(reply.result) };
  });
  const close = vi.fn(() => end?.());
  const browser = {
    attachCdpForAgent: vi.fn<Attach>(async (_authority, _listener, closed) => {
      end = closed;
      return { session: {} as Relay["session"], close, dispatch, request: vi.fn() };
    }),
  };
  const port = createBrowserUsePort({ authority, tabs, browser });
  const service = new BrowserReplService({ port });
  cleanups.push(async () => {
    await service.close();
    await controller.close();
    await ledger.close();
  });
  return { tabId, service, ledger };
}

describe("browser_use userActivity across openPage()", () => {
  it("keeps pre-attach userActivity and pageResize unseen across openPage() until a page command runs", async () => {
    const { tabId, service, ledger } = await setup();
    ledger.recordHumanActivity(tabId, { kind: "typing" });
    await ledger.followViewport(tabId, null, { width: 900, height: 650 });

    const result = await service.execute(
      "context",
      `const page = await openPage(${JSON.stringify(tabId)});
       const tab = await page.currentTab();
       const info = await page.pageInfo();
       const after = await page.currentTab();
       return { tab, info, after };`,
    );
    expect(result.isError).not.toBe(true);
    const output = JSON.parse((result.content[0] as { text: string }).text) as {
      tab: { userActivity?: unknown; pageResize?: unknown };
      info: { userActivity?: unknown; pageResize?: unknown };
      after: { userActivity?: unknown; pageResize?: unknown };
    };
    expect(output.tab.userActivity).toMatchObject({
      kind: "typing",
      sinceLastAgentCommand: true,
    });
    expect(output.tab.pageResize).toMatchObject({
      width: 900,
      height: 650,
      sinceLastAgentCommand: true,
    });
    expect(output.info.userActivity).toMatchObject({
      kind: "typing",
      sinceLastAgentCommand: true,
    });
    expect(output.after.userActivity).toMatchObject({
      kind: "typing",
      sinceLastAgentCommand: false,
    });
    expect(output.after.pageResize).toMatchObject({
      width: 900,
      height: 650,
      sinceLastAgentCommand: false,
    });
  });

  it("reports post-attach person activity on pageInfo() and clears it after the page read runs", async () => {
    const { tabId, service, ledger } = await setup();
    ledger.recordHumanActivity(tabId, { kind: "typing" });
    ledger.recordViewerInput(tabId, "viewer");

    const openResult = await service.execute(
      "context",
      `globalThis.page = await openPage(${JSON.stringify(tabId)}); return true;`,
    );
    expect(openResult.isError).not.toBe(true);
    expect(ledger.latestViewerInput(tabId), "the attach counts as the agent's").toBeNull();

    ledger.recordHumanActivity(tabId, { kind: "click", x: 24, y: 36 });
    const infoResult = await service.execute(
      "context",
      `const first = await page.pageInfo();
       const second = await page.pageInfo();
       return { first, second };`,
    );
    expect(infoResult.isError).not.toBe(true);
    const info = JSON.parse((infoResult.content[0] as { text: string }).text) as {
      first: { userActivity?: unknown };
      second: { userActivity?: unknown };
    };
    expect(info.first.userActivity).toMatchObject({
      kind: "click",
      x: 24,
      y: 36,
      sinceLastAgentCommand: true,
    });
    expect(info.second.userActivity).toMatchObject({
      kind: "click",
      x: 24,
      y: 36,
      sinceLastAgentCommand: false,
    });
  });
});
