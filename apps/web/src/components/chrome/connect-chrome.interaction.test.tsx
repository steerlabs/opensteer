// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserSourceIdSchema } from "@opensteer/core";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { ConnectChrome, type ConnectChromeClient } from "./connect-chrome.js";
import {
  useChromeConnectEnvironment,
  type ChromeConnectEnvironment,
} from "./chrome-environment.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

function desktop(): ChromeConnectEnvironment {
  return {
    copy: async () => true,
    hostHere: true,
    openExtensionConnect: () => true,
    openInChrome: async () => "opened",
    place: "desktop",
    probeExtension: async () => false,
  };
}

describe("ConnectChrome auto-connect guidance", () => {
  it("guides installing the extension without dispatching browser.source.pair or showing a link", async () => {
    const dispatch = vi.fn();
    const client = {
      dispatch,
      rpc: {
        "browser.sources.get": async () => ({
          data: {
            extensionDirectory:
              "/Users/test/Library/Application Support/Opensteer/Browser Extension",
            sites: [],
            sources: [],
          },
          ok: true,
        }),
      },
    } as unknown as ConnectChromeClient;

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ConnectChrome client={client} environment={desktop()} />));

    await vi.waitFor(() =>
      expect(container.textContent).toContain(
        "Install the Opensteer Chrome extension on this Mac. It connects by itself while Opensteer is open and you’re signed in.",
      ),
    );
    expect(container.textContent).toContain("Browser Extension");
    expect(container.textContent).not.toContain("Copy a link");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("stops checking Chrome when hidden and reads immediately on return", async () => {
    vi.useFakeTimers();
    const get = vi.fn(async () => ({
      ok: true,
      data: { extensionDirectory: null, sites: [], sources: [] },
    }));
    const client = { rpc: { "browser.sources.get": get } } as unknown as ConnectChromeClient;
    const root = createRoot(document.createElement("div"));
    roots.push(root);
    const setVisibility = async (value: string) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };
    try {
      await act(async () => root.render(<ConnectChrome client={client} environment={desktop()} />));
      get.mockClear();
      await setVisibility("hidden");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(get).not.toHaveBeenCalled();
      await setVisibility("visible");
      expect(get).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }
  });

  it("finishes automatically once Chrome connects on its own", async () => {
    vi.useFakeTimers();
    let connected = false;
    const onConnected = vi.fn();
    const client = {
      dispatch: vi.fn(),
      rpc: {
        "browser.sources.get": async () => ({
          data: {
            extensionDirectory: null,
            sites: [],
            sources: connected
              ? [
                  {
                    connected: true,
                    createdAt: "2026-09-18T12:00:00.000Z",
                    id: "bsr_11111111-1111-4111-8111-111111111111",
                    lastSeenAt: "2026-09-18T12:00:00.000Z",
                    name: "Chrome on Test Mac",
                  },
                ]
              : [],
          },
          ok: true,
        }),
      },
    } as unknown as ConnectChromeClient;

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(
        <ConnectChrome client={client} environment={desktop()} onConnected={onConnected} />,
      ),
    );
    connected = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    expect(container.textContent).toContain("Connected Chrome on Test Mac.");
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it("finishes an automatic update on the same profile without requiring a new connection ID", async () => {
    vi.useFakeTimers();
    const id = BrowserSourceIdSchema.parse("bsr_11111111-1111-4111-8111-111111111111");
    let extensionVersion = "1.0.0";
    const onConnected = vi.fn();
    const client = {
      rpc: {
        "browser.sources.get": async () => ({
          ok: true,
          data: {
            bundledExtensionVersion: "1.1.0",
            extensionDirectory: "/Users/test/Browser Extension",
            sources: [
              ...(extensionVersion === "1.0.0"
                ? []
                : [{ id: "other", name: "Other", connected: true, extensionVersion: "1.1.0" }]),
              { id, name: "Helium", connected: true, extensionVersion },
            ],
          },
        }),
      },
    } as unknown as ConnectChromeClient;
    const container = document.createElement("div");
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(
        <ConnectChrome
          client={client}
          environment={desktop()}
          requireUpdate
          replaceSourceId={id}
          onConnected={onConnected}
        />,
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(onConnected).not.toHaveBeenCalled();
    expect(container.textContent).toContain("update automatically");
    expect(container.querySelector("details")?.open).toBe(false);
    expect(container.querySelector("details")?.textContent).toContain("Reload");
    extensionVersion = "";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(onConnected).not.toHaveBeenCalled();
    extensionVersion = "1.1.0";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(onConnected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }));
    expect(container.textContent).toContain("Connected Helium.");
  });

  it("offers the legacy Connect Chrome handoff button when given an invitation for released extensions", async () => {
    const openExtensionConnect = vi.fn(() => true);
    const chromiumEnvironment: ChromeConnectEnvironment = {
      copy: async () => true,
      hostHere: true,
      openExtensionConnect,
      openInChrome: async () => "opened",
      place: "chromium",
      probeExtension: async () => true,
    };

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(
        <ConnectChrome
          client={null}
          environment={chromiumEnvironment}
          invitation="opensteer-browser-source:legacy"
        />,
      ),
    );

    const button = await vi.waitFor(() => {
      const candidate = container.querySelector<HTMLButtonElement>("button");
      expect(candidate?.textContent).toBe("Connect Chrome");
      return candidate!;
    });
    await act(async () => {
      button.click();
    });
    expect(openExtensionConnect).toHaveBeenCalledExactlyOnceWith("opensteer-browser-source:legacy");
  });
});

describe("the Mac app's way to Chrome", () => {
  function environmentFor(
    bridge: Pick<OpensteerDesktopBridge, "openExternalUrl" | "openInChrome">,
  ) {
    let environment: ChromeConnectEnvironment | null = null;
    function Probe() {
      environment = useChromeConnectEnvironment({ desktopBridge: bridge, hostHere: true });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    roots.push(root);
    act(() => root.render(<Probe />));
    return environment!;
  }

  it("asks the app for Chrome, not for the default browser", async () => {
    const openExternalUrl = vi.fn(async () => ({ opened: true }) as const);
    const openInChrome = vi.fn(async () => ({ opened: true }) as const);
    const environment = environmentFor({ openExternalUrl, openInChrome });
    await expect(environment.openInChrome("http://127.0.0.1:4000/connect/chrome")).resolves.toBe(
      "opened",
    );
    expect(openInChrome).toHaveBeenCalledExactlyOnceWith({
      url: "http://127.0.0.1:4000/connect/chrome",
    });
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it("hears that Chrome isn't installed", async () => {
    const environment = environmentFor({
      openExternalUrl: vi.fn(async () => ({ opened: true }) as const),
      openInChrome: async () => ({ opened: false, reason: "chrome-not-installed" }),
    });
    await expect(environment.openInChrome("http://127.0.0.1:4000/connect/chrome")).resolves.toBe(
      "no-chrome",
    );
  });
});
