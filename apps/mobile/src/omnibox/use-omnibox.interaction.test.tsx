// @vitest-environment happy-dom
import { HttpHostClient } from "@opensteer/client/host";
import { MockHostClient, MockPersonalHost } from "@opensteer/client/mock";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("react-native", () => ({}));
vi.mock("expo-haptics", () => ({
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  notificationAsync: vi.fn(async () => undefined),
}));
vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => null }));

const { useOmnibox } = await import("./use-omnibox.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("watches what it searches only while it is open", async () => {
  vi.useFakeTimers();
  const seed = new MockHostClient({ automations: "absent", latencyMs: 0 });
  await seed.load();
  const host = new MockPersonalHost(seed);
  const watches: (readonly string[])[] = [];
  const detailReads: string[] = [];
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/resources.detail.get")) {
        detailReads.push(JSON.parse(url.searchParams.get("input")!).kind as string);
      }
      return host.fetch(input, init);
    },
    webSocketFactory: () => {
      const socket = host.connect();
      const send = socket.send.bind(socket);
      socket.send = (data: string) => {
        const frame = JSON.parse(data) as {
          readonly type?: string;
          readonly interests?: string[];
        };
        if (frame.type === "client.resources.watch" && Array.isArray(frame.interests)) {
          watches.push([...frame.interests].sort());
        }
        send(data);
      };
      return socket;
    },
    capabilities: [],
  });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let latest!: ReturnType<typeof useOmnibox>;
  function Search() {
    latest = useOmnibox({
      address: null,
      deploymentId: client.getSnapshot().deploymentId ?? "dep_test",
      hostClient: client,
      onShow: () => undefined,
      only: null,
      query: "launch",
      viewport: { height: 852, width: 393 },
    });
    return null;
  }

  try {
    await client.load();
    // Search watches tabs, tab-layout, browser-profile, machine and browser-placement.
    await act(async () => {
      root.render(<Search />);
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(watches.at(-1)).toEqual(
      expect.arrayContaining([
        "browser-availability",
        "browser-placement",
        "browser-profile",
        "machine",
        "tab",
        "tab-layout",
      ]),
    );
    expect(latest.results.length).toBeGreaterThan(0);

    // Closing it releases every one of them past the 5s reader grace window, and a fresh
    // revision fetches nothing more for it.
    await act(async () => root.render(null));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(watches.at(-1)).toEqual([]);

    const readsAfterClose = detailReads.length;
    await act(async () => {
      await client.refresh();
      await vi.advanceTimersByTimeAsync(1_000);
    });
    const postCloseKinds = detailReads.slice(readsAfterClose);
    expect(postCloseKinds).not.toContain("browser-profile");
    expect(postCloseKinds).not.toContain("tab");
    expect(postCloseKinds).not.toContain("tab-layout");
    expect(postCloseKinds).not.toContain("machine");
    expect(postCloseKinds).not.toContain("browser-placement");
  } finally {
    act(() => root.unmount());
    client.dispose();
    host.dispose();
    seed.dispose();
    vi.useRealTimers();
  }
});
