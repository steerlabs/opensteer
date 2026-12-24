// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerMobileMediaHost } from "./media-host-registry.js";

const appState = vi.hoisted(() => ({
  foreground: true,
  listeners: new Set<() => void>(),
}));

vi.mock("../ui/foreground.js", async () => {
  const { useSyncExternalStore } = await vi.importActual<typeof import("react")>("react");
  return {
    useAppForeground: () =>
      useSyncExternalStore(
        (listener) => {
          appState.listeners.add(listener);
          return () => appState.listeners.delete(listener);
        },
        () => appState.foreground,
      ),
  };
});

const { coldMediaAuthRetryDelaysMs, useMobileMediaEndpoint } =
  await import("./use-mobile-media-endpoint.js");

type HookResult = ReturnType<typeof useMobileMediaEndpoint>;

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  appState.foreground = true;
  appState.listeners.clear();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function setForeground(next: boolean): void {
  appState.foreground = next;
  for (const listener of appState.listeners) listener();
}

function mountHook(initialHost: object, initialEnabled = true) {
  let latest: HookResult | null = null;
  function Probe({
    host,
    enabled,
    active,
  }: {
    readonly host: object;
    readonly enabled: boolean;
    readonly active: boolean;
  }): ReactNode {
    latest = useMobileMediaEndpoint(host, enabled, active);
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const render = async (host: object, enabled = true, active = true) => {
    await act(async () => {
      root.render(<Probe active={active} enabled={enabled} host={host} />);
    });
  };
  return {
    current: () => {
      if (!latest) throw new Error("Hook did not render");
      return latest;
    },
    render,
    mount: () => render(initialHost, initialEnabled),
  };
}

describe("useMobileMediaEndpoint", () => {
  it("holds the picture without refreshing while inactive or backgrounded", async () => {
    vi.useFakeTimers();
    const host = {};
    const current = vi.fn(async () => "Bearer held");
    registerMobileMediaHost(host, {
      origin: "https://held.example",
      authorization: { cached: () => null, current },
    });
    const harness = mountHook(host);
    await harness.mount();
    const endpoint = harness.current().endpoint;
    expect(endpoint).not.toBeNull();
    await harness.render(host, true, false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_000);
    });
    expect(harness.current().endpoint).toBe(endpoint);
    expect(current).toHaveBeenCalledTimes(1);
    await harness.render(host);
    expect(current).toHaveBeenCalledTimes(2);
    await act(async () => setForeground(false));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_000);
    });
    expect(current).toHaveBeenCalledTimes(2);
    await act(async () => setForeground(true));
    expect(current).toHaveBeenCalledTimes(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(240_000);
    });
    expect(current).toHaveBeenCalledTimes(4);
  });

  it("resumes with the Host's rotated credential before the refresh resolves", async () => {
    const host = {};
    let cached = "Bearer first";
    const pending = Promise.withResolvers<string>();
    const current = vi.fn(async () => pending.promise).mockResolvedValueOnce(cached);
    registerMobileMediaHost(host, {
      origin: "https://held.example",
      authorization: { cached: () => cached, current },
    });
    const harness = mountHook(host);
    await harness.mount();
    await harness.render(host, true, false);
    cached = "Bearer rotated";
    await harness.render(host);
    expect(harness.current().endpoint?.authHeader).toBe(cached);
    await act(async () => {
      pending.resolve("Bearer fresh");
    });
    expect(harness.current().endpoint?.authHeader).toBe("Bearer fresh");
  });

  it("never leaks Host A's endpoint or lets A's in-flight fetch swallow or clobber Host B", async () => {
    const hostA = {};
    const hostB = {};
    const pendingA = Promise.withResolvers<string | null>();
    const pendingB = Promise.withResolvers<string | null>();
    const currentA = vi.fn(() => pendingA.promise);
    const currentB = vi.fn(() => pendingB.promise);

    registerMobileMediaHost(hostA, {
      origin: "https://host-a.example",
      authorization: { cached: () => "Bearer cached-a", current: currentA },
    });
    registerMobileMediaHost(hostB, {
      origin: "https://host-b.example",
      authorization: { cached: () => null, current: currentB },
    });

    const harness = mountHook(hostA);
    await harness.mount();
    expect(harness.current().endpoint).toMatchObject({
      endpointUrl: "wss://host-a.example/v1/media",
      authHeader: "Bearer cached-a",
    });
    expect(currentA).toHaveBeenCalledTimes(1);

    // Switch to Host B while Host A's `current()` is still in flight.
    await harness.render(hostB);
    // Must immediately drop Host A's endpoint rather than leaking it onto Host B.
    expect(harness.current().endpoint).toBeNull();
    // Host A's in-flight request must NOT block Host B's fetch.
    expect(currentB).toHaveBeenCalledTimes(1);

    // Host A finishes late with a token: must NOT overwrite Host B.
    await act(async () => {
      pendingA.resolve("Bearer fresh-a");
      await Promise.resolve();
    });
    expect(harness.current().endpoint).toBeNull();

    // Host B resolves cleanly.
    await act(async () => {
      pendingB.resolve("Bearer fresh-b");
      await Promise.resolve();
    });
    expect(harness.current().endpoint).toMatchObject({
      endpointUrl: "wss://host-b.example/v1/media",
      authHeader: "Bearer fresh-b",
    });
  });

  it("retries cold credential failures with bounded backoff, exposes terminal failure, and recovers on manual retry or foreground", async () => {
    vi.useFakeTimers();
    const host = {};
    const failure = new Error("network offline");
    let failMode = true;
    const current = vi.fn(async () => {
      if (failMode) throw failure;
      return "Bearer recovered";
    });
    registerMobileMediaHost(host, {
      origin: "https://cold.example",
      authorization: { cached: () => null, current },
    });

    const harness = mountHook(host);
    await harness.mount();
    await act(async () => {
      await Promise.resolve();
    });

    expect(current).toHaveBeenCalledTimes(1);
    expect(harness.current().endpoint).toBeNull();
    expect(harness.current().error).toBe(failure);
    expect(harness.current().retrying).toBe(true);

    // Advance through every scheduled bounded backoff delay.
    for (let i = 0; i < coldMediaAuthRetryDelaysMs.length; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(coldMediaAuthRetryDelaysMs[i]!);
      });
    }

    // 1 initial attempt + N bounded retries, then stops retrying and exposes terminal error.
    expect(current).toHaveBeenCalledTimes(1 + coldMediaAuthRetryDelaysMs.length);
    expect(harness.current().error).toBe(failure);
    expect(harness.current().retrying).toBe(false);

    // No runaway polling after retries are exhausted.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(current).toHaveBeenCalledTimes(1 + coldMediaAuthRetryDelaysMs.length);

    // Manual retry recovers immediately once auth is reachable again.
    failMode = false;
    await act(async () => {
      harness.current().retry();
      await Promise.resolve();
    });
    expect(harness.current().endpoint).toMatchObject({
      endpointUrl: "wss://cold.example/v1/media",
      authHeader: "Bearer recovered",
    });
    expect(harness.current().error).toBeNull();
    expect(harness.current().retrying).toBe(false);
  });

  it("preserves a working stream across transient warm refresh errors and rotates credentials cleanly", async () => {
    vi.useFakeTimers();
    const host = {};
    let attempt = 0;
    const current = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) return "Bearer token-1";
      if (attempt === 2) throw new Error("transient refresh blip");
      return "Bearer token-2";
    });
    registerMobileMediaHost(host, {
      origin: "https://warm.example",
      authorization: { cached: () => null, current },
    });

    const harness = mountHook(host);
    await harness.mount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(harness.current().endpoint?.authHeader).toBe("Bearer token-1");

    // Transient failure during reactive refresh keeps the existing endpoint intact.
    vi.advanceTimersByTime(2_000);
    await act(async () => {
      harness.current().refreshAuth();
      await Promise.resolve();
    });
    expect(harness.current().endpoint?.authHeader).toBe("Bearer token-1");
    expect(harness.current().error).toBeNull();

    // Returning to foreground rotates in-place to the fresh credential without clearing endpoint.
    await act(async () => {
      setForeground(false);
    });
    await act(async () => {
      setForeground(true);
      await Promise.resolve();
    });
    expect(harness.current().endpoint?.authHeader).toBe("Bearer token-2");
    expect(harness.current().error).toBeNull();
  });
});
