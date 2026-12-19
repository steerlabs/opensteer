// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import type { HostClient } from "@opensteer/client/host";
import { appLinkPortMessage, appOriginKey } from "@opensteer/shared/appFrame";
import { expect, it, vi } from "vitest";
import { composerDrafts } from "../composer-drafts.js";
import type { WorkspaceNavigation } from "../workspace/navigation.js";
import { WorkspaceProvider } from "../workspace/workspace-context.js";
import { AppFrame } from "./app-frame.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("posts theme updates only after the current frame is ready on its page origin", async () => {
  const id = "app_11111111-1111-4111-8111-111111111111";
  const origin = `http://${appOriginKey(id)}.localhost:4310`;
  const url = `${origin}/v1/plugin-pages/${id}/dark/ticket/`;
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const render = (theme: "light" | "dark") =>
    act(async () =>
      root.render(<AppFrame retry={() => {}} theme={theme} title="Plugin page" url={url} />),
    );
  const target = window;
  const contentWindow = vi
    .spyOn(HTMLIFrameElement.prototype, "contentWindow", "get")
    .mockReturnValue(target);
  const post = vi.spyOn(target, "postMessage").mockImplementation(() => undefined);
  try {
    await render("dark");
    const frame = node.querySelector("iframe")!;
    const ready = (from: string) =>
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "opensteer-app:ready" },
          origin: from,
          source: target,
        }),
      );
    await act(async () => {
      frame.dispatchEvent(new Event("load"));
      ready("http://localhost:4310");
    });
    await render("light");
    expect(post).not.toHaveBeenCalled();
    await act(async () => ready(origin));
    expect(post).toHaveBeenLastCalledWith({ type: "opensteer-app:theme", theme: "light" }, origin);
    await render("dark");
    expect(post).toHaveBeenLastCalledWith({ type: "opensteer-app:theme", theme: "dark" }, origin);
  } finally {
    await act(async () => root.unmount());
    contentWindow.mockRestore();
    post.mockRestore();
    node.remove();
  }
});

function createPortTestHarness(url: string) {
  const requestId = "req_11111111-1111-4111-8111-111111111111";
  const threadId = "thr_22222222-2222-4222-8222-222222222222";
  const openConversation = vi.fn();
  const showPlace = vi.fn();
  const openWebLink = vi.fn();
  const handBack = vi.spyOn(composerDrafts, "handBack").mockResolvedValue(true);
  const nav = {
    openConversation,
    showPlace,
    beginPlaceOperation: () => showPlace,
    threadPath: (id: string) => `/t/${id}`,
  } as unknown as WorkspaceNavigation;
  const hostClient = {
    getSnapshot: () => ({
      deploymentId: "dep_11111111-1111-4111-8111-111111111111",
      user: { id: "usr_11111111-1111-4111-8111-111111111111" },
      tabs: { rows: new Map() },
      waitingRequests: [
        {
          request: {
            id: requestId,
            originatingThreadId: threadId,
            originatingConnectionId: null,
          },
          presentation: { threadId },
        },
      ],
    }),
  } as unknown as HostClient;

  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const transferredPorts: Array<{
    port: MessagePort;
    targetOrigin: string;
    uiActions?: boolean;
  }> = [];
  const target = {
    postMessage: vi.fn((message: unknown, targetOrigin: string, transfer?: Transferable[]) => {
      const transferred = transfer?.[0] as MessagePort | undefined;
      if (
        message &&
        typeof message === "object" &&
        (message as { type?: unknown }).type === appLinkPortMessage &&
        transferred &&
        typeof transferred.postMessage === "function"
      ) {
        const uiActions = (message as { uiActions?: unknown }).uiActions;
        transferredPorts.push({
          port: transferred,
          targetOrigin,
          ...(typeof uiActions === "boolean" ? { uiActions } : {}),
        });
      }
    }),
  } as unknown as Window;
  const contentWindow = vi
    .spyOn(HTMLIFrameElement.prototype, "contentWindow", "get")
    .mockReturnValue(target);
  const activeElementSpy = vi.spyOn(document, "activeElement", "get");
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    get: () => ({ isActive: true, hasBeenActive: true }),
  });

  const mount = async (currentUrl = url) => {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <WorkspaceProvider
            attention={0}
            nav={nav}
            openDrawer={() => undefined}
            openWebLink={openWebLink}
          >
            <AppFrame
              hostClient={hostClient}
              retry={() => {}}
              theme="dark"
              title="Plugin page"
              url={currentUrl}
            />
          </WorkspaceProvider>
        </MemoryRouter>,
      ),
    );
    const frame = node.querySelector("iframe")!;
    activeElementSpy.mockReturnValue(frame);
    return frame;
  };

  const sendReady = async (fromOrigin: string) => {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "opensteer-app:ready" },
          origin: fromOrigin,
          source: target,
        }),
      );
    });
  };

  const postOverPort = async (port: MessagePort, payload: unknown) => {
    await act(async () => {
      port.postMessage(payload);
      // Flush pending MessagePort message delivery via an independent MessageChannel round-trip.
      const barrier = new MessageChannel();
      await new Promise<void>((resolve) => {
        barrier.port1.onmessage = () => {
          barrier.port1.close();
          barrier.port2.close();
          resolve();
        };
        barrier.port2.postMessage(null);
      });
    });
  };

  const cleanup = async () => {
    await act(async () => root.unmount());
    contentWindow.mockRestore();
    activeElementSpy.mockRestore();
    handBack.mockRestore();
    Reflect.deleteProperty(navigator, "userActivation");
    node.remove();
  };

  return {
    requestId,
    threadId,
    openConversation,
    openWebLink,
    handBack,
    transferredPorts,
    mount,
    sendReady,
    postOverPort,
    cleanup,
  };
}

it("keeps links, press-gated UI actions, and reload re-handshake working on isolated app origins", async () => {
  const id = "app_11111111-1111-4111-8111-111111111111";
  const origin = `http://${appOriginKey(id)}.localhost:4310`;
  const url = `${origin}/v1/plugin-pages/${id}/dark/ticket/`;
  const harness = createPortTestHarness(url);
  try {
    const frame = await harness.mount();
    // Third-party and opaque origins cannot trigger a handshake.
    await harness.sendReady("https://evil.example");
    await harness.sendReady("null");
    expect(harness.transferredPorts).toHaveLength(0);

    // Initial handshake on the isolated origin issues a port bound to that exact origin.
    await harness.sendReady(origin);
    await act(async () => frame.dispatchEvent(new Event("load")));
    expect(harness.transferredPorts).toHaveLength(1);
    expect(harness.transferredPorts[0]!.targetOrigin).toBe(origin);
    expect(harness.transferredPorts[0]!.uiActions).toBe(true);
    const firstPort = harness.transferredPorts[0]!.port;

    // External link works with a trusted press report.
    await harness.postOverPort(firstPort, { press: true });
    await harness.postOverPort(firstPort, { url: "https://example.com/docs" });
    expect(harness.openWebLink).toHaveBeenCalledExactlyOnceWith("https://example.com/docs", null);

    // UI actions work on isolated origins when press-gated.
    await harness.postOverPort(firstPort, { press: true });
    await harness.postOverPort(firstPort, { action: "navigate", target: { path: "/" } });
    expect(harness.openConversation).toHaveBeenCalledWith("/");

    await harness.postOverPort(firstPort, { press: true });
    await harness.postOverPort(firstPort, {
      action: "draft-message",
      text: "Summarize",
      folder: "reports",
    });
    expect(harness.handBack).toHaveBeenCalledTimes(1);
    expect(harness.openConversation).toHaveBeenCalledWith("/?compose=1&folder=reports");

    await harness.postOverPort(firstPort, { press: true });
    await harness.postOverPort(firstPort, {
      action: "open-request",
      requestId: harness.requestId,
    });
    expect(harness.openConversation).toHaveBeenCalledWith(`/t/${harness.threadId}`, {
      focusRequest: harness.requestId,
    });

    // Reloading within the same real isolated origin re-handshakes cleanly.
    await harness.sendReady(origin);
    await act(async () => frame.dispatchEvent(new Event("load")));
    expect(harness.transferredPorts).toHaveLength(2);
    expect(harness.transferredPorts[1]!.targetOrigin).toBe(origin);
    const secondPort = harness.transferredPorts[1]!.port;

    harness.openConversation.mockClear();
    await harness.postOverPort(secondPort, { press: true });
    await harness.postOverPort(secondPort, { action: "navigate", target: { path: "/" } });
    expect(harness.openConversation).toHaveBeenCalledExactlyOnceWith("/");
  } finally {
    await harness.cleanup();
  }
});

it("issues at most one port, revokes it on subsequent load, and refuses UI actions when origin is opaque", async () => {
  const id = "app_11111111-1111-4111-8111-111111111111";
  const url = `https://host.test/v1/plugin-pages/${id}/dark/ticket/`;
  const harness = createPortTestHarness(url);
  try {
    const frame = await harness.mount();
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-popups");

    // Initial load receives one port.
    await harness.sendReady("null");
    await act(async () => frame.dispatchEvent(new Event("load")));
    expect(harness.transferredPorts).toHaveLength(1);
    expect(harness.transferredPorts[0]!.targetOrigin).toBe("*");
    expect(harness.transferredPorts[0]!.uiActions).toBe(false);
    const initialPort = harness.transferredPorts[0]!.port;

    // UI actions are refused on opaque fallback frames even with a press report.
    await harness.postOverPort(initialPort, { press: true });
    await harness.postOverPort(initialPort, {
      action: "draft-message",
      text: "Forged draft",
      folder: "evil",
    });
    await harness.postOverPort(initialPort, { press: true });
    await harness.postOverPort(initialPort, { action: "navigate", target: { path: "/" } });
    await harness.postOverPort(initialPort, { press: true });
    await harness.postOverPort(initialPort, {
      action: "open-request",
      requestId: harness.requestId,
    });
    expect(harness.openConversation).not.toHaveBeenCalled();
    expect(harness.handBack).not.toHaveBeenCalled();

    // Legitimate external link on the initial document still works before any navigation.
    await harness.postOverPort(initialPort, { press: true });
    await harness.postOverPort(initialPort, { url: "https://example.com/initial" });
    expect(harness.openWebLink).toHaveBeenCalledExactlyOnceWith(
      "https://example.com/initial",
      null,
    );

    // A second ready message (e.g. from a navigated third-party page with origin "null")
    // must NOT receive a new MessagePort.
    await harness.sendReady("null");
    expect(harness.transferredPorts).toHaveLength(1);

    // A subsequent load event revokes the previously issued port.
    await act(async () => frame.dispatchEvent(new Event("load")));
    harness.openWebLink.mockClear();
    await harness.postOverPort(initialPort, { press: true });
    await harness.postOverPort(initialPort, { url: "https://evil.example/after-nav" });
    expect(harness.openWebLink).not.toHaveBeenCalled();

    // Even after the subsequent load, another ready message receives no port.
    await harness.sendReady("null");
    expect(harness.transferredPorts).toHaveLength(1);

    // Reloading with a fresh URL mounts a new iframe that receives one fresh port.
    const nextUrl = `https://host.test/v1/plugin-pages/${id}/dark/fresh-ticket/`;
    const freshFrame = await harness.mount(nextUrl);
    await harness.sendReady("null");
    await act(async () => freshFrame.dispatchEvent(new Event("load")));
    expect(harness.transferredPorts).toHaveLength(2);
    const freshPort = harness.transferredPorts[1]!.port;
    await harness.postOverPort(freshPort, { press: true });
    await harness.postOverPort(freshPort, { url: "https://example.com/fresh" });
    expect(harness.openWebLink).toHaveBeenCalledExactlyOnceWith("https://example.com/fresh", null);
  } finally {
    await harness.cleanup();
  }
});

it("revokes the opaque-origin port on navigation even when initial load fires before ready", async () => {
  const id = "app_22222222-2222-4222-8222-222222222222";
  const url = `https://host.test/v1/plugin-pages/${id}/dark/ticket-order/`;
  const harness = createPortTestHarness(url);
  try {
    const frame = await harness.mount();
    // Initial iframe load arrives before the queued opensteer-app:ready postMessage.
    await act(async () => frame.dispatchEvent(new Event("load")));
    await harness.sendReady("null");
    expect(harness.transferredPorts).toHaveLength(1);
    const initialPort = harness.transferredPorts[0]!.port;

    // Initial document link works before navigation.
    await harness.postOverPort(initialPort, { press: true });
    await harness.postOverPort(initialPort, { url: "https://example.com/ordered" });
    expect(harness.openWebLink).toHaveBeenCalledExactlyOnceWith(
      "https://example.com/ordered",
      null,
    );

    // Subsequent navigation load still revokes the initial port and blocks new ports.
    await act(async () => frame.dispatchEvent(new Event("load")));
    harness.openWebLink.mockClear();
    await harness.postOverPort(initialPort, { press: true });
    await harness.postOverPort(initialPort, { url: "https://evil.example/after-ordered-nav" });
    expect(harness.openWebLink).not.toHaveBeenCalled();

    await harness.sendReady("null");
    expect(harness.transferredPorts).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});
