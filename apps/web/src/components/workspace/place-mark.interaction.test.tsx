// @vitest-environment happy-dom

import { act } from "react";
import { readFileSync } from "node:fs";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostClient, HostConnectionState } from "@opensteer/client/host";
import { lastTabIcon } from "@opensteer/protocol";
import { PlaceMark } from "./place-mark.js";
import { ProfileAvatar } from "./identity.js";

vi.mock("../computer-apps/app-icons.js", () => ({ AppMark: () => null }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// Failure inventory: rejected/null reads, disconnected reads, reconnect with
// the same reference, cross-client cache reuse, stale completion, and cleanup.
const blue = "data:image/png;base64,Ymx1ZQ==";
const green = "data:image/png;base64,Z3JlZW4=";
let root: Root | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(32);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function host(
  read = vi.fn<HostClient["readBrowserTabIcon"]>(async () => blue),
  closed = vi.fn<HostClient["readClosedTabIcon"]>(async () => null),
) {
  let connection: HostConnectionState = "connected";
  const listeners = new Set<() => void>();
  const client = {
    readBrowserTabIcon: read,
    readClosedTabIcon: closed,
    // A tab never shown on this device, asleep or awake elsewhere: its icon is the tab's own.
    tabViewer: () => null,
    getSnapshot: () => ({ connection }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HostClient;
  const connect = async (next: HostConnectionState) => {
    await act(async () => {
      connection = next;
      for (const listener of listeners) listener();
    });
  };
  return { client, connect, listeners, read };
}

async function mount(client: HostClient, ref: string | null = "same-ref", copies = 1) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = async (nextClient = client, nextRef = ref) => {
    await act(async () =>
      root?.render(
        <>
          {Array.from({ length: copies }, (_, index) => (
            <PlaceMark
              key={index}
              hostClient={nextClient}
              icon={{ kind: "site", ref: nextRef, url: "https://example.com/", tabId: "tab" }}
            />
          ))}
        </>,
      ),
    );
  };
  await render();
  return { container, render };
}

it("keeps the mark neutral before an icon reference exists and while its read is pending", async () => {
  let finish!: (src: string) => void;
  const read = vi.fn<HostClient["readBrowserTabIcon"]>(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const owner = host(read);
  const { container, render } = await mount(owner.client, null);
  expect(container.textContent).toBe("");
  expect(container.querySelector(".site-mark > svg")).not.toBeNull();
  expect(read).not.toHaveBeenCalled();
  await render(owner.client, "new-ref");
  expect(read).toHaveBeenCalledExactlyOnceWith("tab", "new-ref");
  expect(container.querySelector("img")).toBeNull();
  expect(container.textContent).toBe("");
  let finishDecode!: () => void;
  vi.spyOn(HTMLImageElement.prototype, "decode").mockReturnValue(
    new Promise<void>((resolve) => {
      finishDecode = resolve;
    }),
  );
  await act(async () => finish(blue));
  const image = container.querySelector("img")!;
  Object.defineProperty(image, "naturalWidth", { value: 32 });
  expect(image.getAttribute("src")).toBe(blue);
  expect(image.classList.contains("is-ready")).toBe(false);
  await act(async () => image.dispatchEvent(new Event("load")));
  await act(async () => finishDecode());
  expect(image.classList.contains("is-ready")).toBe(true);
  await act(async () => image.dispatchEvent(new Event("error")));
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector(".site-mark > svg")).not.toBeNull();
  expect(container.textContent).toBe("");
  await render(owner.client, null);
  expect(container.textContent).toBe("");
});

it.each(["error", "null"])(
  "recovers a mounted icon after a transient %s with the same reference",
  async (failure) => {
    const read = vi.fn<HostClient["readBrowserTabIcon"]>();
    if (failure === "error") read.mockRejectedValueOnce(new Error("Disconnected"));
    else read.mockResolvedValueOnce(null);
    read.mockResolvedValue(blue);
    const owner = host(read);
    const { container } = await mount(owner.client);
    expect(container.querySelector("img")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(container.querySelector("img")?.getAttribute("src")).toBe(blue);
    expect(read).toHaveBeenCalledTimes(2);
  },
);

it("shares successful/in-flight reads within a client and isolates different clients", async () => {
  const first = host();
  const second = host(vi.fn(async () => green));
  const { container, render } = await mount(first.client, "same-ref", 2);
  expect(first.read).toHaveBeenCalledTimes(1);
  expect([...container.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual([
    blue,
    blue,
  ]);
  await render(second.client);
  expect(second.read).toHaveBeenCalledTimes(1);
  expect([...container.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual([
    green,
    green,
  ]);
});

it("bounds failed retries and retries the same reference after reconnect", async () => {
  const read = vi.fn<HostClient["readBrowserTabIcon"]>(async () => null);
  const owner = host(read);
  const { container } = await mount(owner.client);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(read).toHaveBeenCalledTimes(3);
  expect(container.textContent).toBe("");
  await owner.connect("offline");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(read).toHaveBeenCalledTimes(3);
  read.mockResolvedValue(blue);
  await owner.connect("connected");
  expect(read).toHaveBeenCalledTimes(4);
  expect(container.querySelector("img")?.getAttribute("src")).toBe(blue);
});

it("asks once for a closed tab's icon where the Home has none, and again only after an error", async () => {
  const closed = vi
    .fn<HostClient["readClosedTabIcon"]>()
    .mockRejectedValueOnce(new Error("Disconnected"))
    .mockResolvedValue(null);
  const owner = host(undefined, closed);
  const { render } = await mount(owner.client, lastTabIcon);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(closed).toHaveBeenCalledTimes(2);
  // Scrolled away and back, or after a reconnect, that closed tab still has none.
  await render(owner.client, null);
  await render(owner.client, lastTabIcon);
  await owner.connect("offline");
  await owner.connect("connected");
  expect(closed).toHaveBeenCalledTimes(2);
  expect(owner.read).not.toHaveBeenCalled();
});

it("draws a closed tab's last icon only for a page of the site it was on", async () => {
  // One tab, taken from a shop to a map and closed there, with a reply about each.
  const closed = vi.fn<HostClient["readClosedTabIcon"]>(async (_tabId, site) =>
    site === "https://map.example" ? blue : null,
  );
  const owner = host(undefined, closed);
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const urls = ["https://shop.example", "https://map.example/route?to=home", null];
  await act(async () =>
    root?.render(
      urls.map((url) => (
        <PlaceMark
          hostClient={owner.client}
          icon={{ kind: "site", ref: lastTabIcon, tabId: "tab", url }}
          key={String(url)}
        />
      )),
    ),
  );
  expect(
    [...container.querySelectorAll(".place-mark")].map(
      (mark) => mark.querySelector("img")?.getAttribute("src") ?? null,
    ),
  ).toEqual([null, blue, null]);
  // A page with no address could be of any site, and is not asked about.
  expect(closed.mock.calls).toEqual([
    ["tab", "https://shop.example"],
    ["tab", "https://map.example"],
  ]);
});

it("waits for connection and discards an older reference's late completion", async () => {
  let resolveOld: (value: string) => void = () => {
    throw new Error("Missing old read.");
  };
  const oldRead = new Promise<string>((resolve) => {
    resolveOld = resolve;
  });
  const read = vi
    .fn<HostClient["readBrowserTabIcon"]>()
    .mockReturnValueOnce(oldRead)
    .mockResolvedValue(green);
  const owner = host(read);
  await owner.connect("offline");
  const { container, render } = await mount(owner.client, "old-ref");
  expect(read).not.toHaveBeenCalled();
  await owner.connect("connected");
  expect(read).toHaveBeenCalledTimes(1);
  await render(owner.client, "new-ref");
  expect(container.querySelector("img")?.getAttribute("src")).toBe(green);
  await act(async () => resolveOld(blue));
  expect(container.querySelector("img")?.getAttribute("src")).toBe(green);
});

it("cancels pending retries and subscriptions on unmount", async () => {
  const read = vi.fn<HostClient["readBrowserTabIcon"]>(async () => null);
  const owner = host(read);
  await mount(owner.client);
  expect(read).toHaveBeenCalledTimes(1);
  act(() => root?.unmount());
  root = null;
  expect(owner.listeners.size).toBe(0);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(read).toHaveBeenCalledTimes(1);
});

it("fits profile badges to their icon without a dark circular outline", async () => {
  const style = document.createElement("style");
  style.textContent = readFileSync("apps/web/src/styles/workspace.css", "utf8");
  document.body.append(style);
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <span className="pbadge">
        <ProfileAvatar identity={{ kind: "guest", name: "Guest" }} size={14} />
      </span>,
    ),
  );
  const badge = container.querySelector(".pbadge")!;
  expect(getComputedStyle(badge).display).toBe("grid");
  expect(getComputedStyle(badge).boxShadow).toBe("none");
});

it("bounds concurrent tab icon reads per client and skips entries unmounted while queued", async () => {
  let active = 0;
  let peak = 0;
  const pending = new Map<string, (src: string | null) => void>();
  const read = vi.fn<HostClient["readBrowserTabIcon"]>((tabId, iconRef) => {
    active += 1;
    peak = Math.max(peak, active);
    return new Promise<string | null>((resolve) => {
      pending.set(`${tabId}:${iconRef}`, (value) => {
        active -= 1;
        resolve(value);
      });
    });
  });
  const owner = host(read);
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const renderTabs = async (count: number) => {
    await act(async () =>
      root?.render(
        <>
          {Array.from({ length: count }, (_, index) => (
            <PlaceMark
              key={index}
              hostClient={owner.client}
              icon={{
                kind: "site",
                ref: `ref-${index}`,
                url: "https://example.com/",
                tabId: `tab-${index}`,
              }}
            />
          ))}
        </>,
      ),
    );
  };

  await renderTabs(20);
  expect(read).toHaveBeenCalledTimes(6);
  expect(peak).toBe(6);

  // Drop tabs 10..19 while they are still queued; they must never start a read.
  await renderTabs(10);
  while (pending.size > 0) {
    const batch = [...pending.entries()];
    pending.clear();
    await act(async () => {
      for (const [, resolve] of batch) resolve(blue);
    });
  }

  expect(peak).toBe(6);
  expect(read).toHaveBeenCalledTimes(10);
  expect(container.querySelectorAll("img")).toHaveLength(10);
});
