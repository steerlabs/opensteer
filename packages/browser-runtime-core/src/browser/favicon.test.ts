import { afterEach, expect, it, vi } from "vitest";
import { FakeCdpSession } from "../test-support/fakes.js";
import type { CdpSession } from "./backend.js";
import { PageFavicon } from "./favicon.js";

const icon = `data:image/png;base64,${"A".repeat(16)}`;

afterEach(() => vi.useRealTimers());

/** A page whose first plans take `busyMs`, and whose icon can be read `reads` times. */
function busyPage(busyMs: readonly number[], reads = Infinity) {
  vi.useFakeTimers();
  const asked = { plans: 0, reads: 0 };
  const cdp = {
    off: () => undefined,
    on: () => undefined,
    send: async (method: string, parameters?: { readonly expression?: string }) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      const expression = parameters?.expression ?? "";
      if (expression.endsWith(".plan()")) {
        const wait = busyMs[asked.plans++] ?? 0;
        await new Promise((resolve) => setTimeout(resolve, wait));
        return { result: { value: { count: 1, key: "one" } } };
      }
      if (expression.endsWith(".read(0)"))
        return {
          result: { value: ++asked.reads > reads ? { kind: "miss" } : { icon, kind: "icon" } },
        };
      return { result: {} };
    },
  } as unknown as CdpSession;
  const shown: (string | null)[] = [];
  const favicon = new PageFavicon(cdp, "frame", (value) => shown.push(value));
  favicon.refresh("document", "https://app.example/");
  return { asked, favicon, shown };
}

// The page says nothing more by itself once it has loaded.
it.each([0, 9_000])("shows the icon of a page that answers after %i ms", async (busyMs) => {
  const { asked, favicon, shown } = busyPage([busyMs]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(shown.at(-1)).toBe(icon);
  // One that keeps its icon is left alone.
  expect(asked.plans).toBeLessThanOrEqual(2);
  await favicon.close();
});

// A try set after the late answer is due 750 ms on, before or after the newer one has its answer.
it.each([0, 800])("keeps an icon a newer question found in %i ms", async (newerMs) => {
  const { favicon, shown } = busyPage([9_000, newerMs], 1);
  await vi.advanceTimersByTimeAsync(8_500);
  favicon.refresh("document", "https://app.example/");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(shown.at(-1)).toBe(icon);
  await favicon.close();
});

it("does not read a found icon again because the page is asked twice in a row", async () => {
  const { asked, favicon, shown } = busyPage([], 1);
  await vi.advanceTimersByTimeAsync(100);
  favicon.refresh("document", "https://app.example/");
  // The pause between two questions is over, but its timer has not come round yet.
  vi.setSystemTime(Date.now() + 1_000);
  favicon.refresh("document", "https://app.example/");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(asked.reads).toBe(1);
  expect(shown).toEqual([icon]);
  await favicon.close();
});

it("skips decoding an empty opaque icon read through the page session", async () => {
  const cdp = new FakeCdpSession();
  const published = Promise.withResolvers<string | null>();
  const icon = new PageFavicon(cdp, "frame", published.resolve);
  let marker = "";
  cdp.responses.set("Page.createIsolatedWorld", { executionContextId: 1 });
  cdp.responses.set("Network.getResponseBody", { body: "", base64Encoded: true });
  cdp.responses.set("Runtime.evaluate", (params: Record<string, unknown>) => {
    const expression = String(params.expression);
    if (expression.includes("//# sourceURL=")) marker = expression.split("//# sourceURL=").at(-1)!;
    if (expression === "globalThis.iconOwner.plan()")
      return { result: { value: { key: "icon", count: 1 } } };
    if (expression === "globalThis.iconOwner.read(0)") {
      cdp.emit("Network.requestWillBeSent", {
        frameId: "frame",
        requestId: "icon",
        initiator: { stack: { callFrames: [{ url: marker }] } },
      });
      cdp.emit("Network.responseReceived", {
        requestId: "icon",
        response: { status: 200, mimeType: "image/png" },
      });
      cdp.emit("Network.loadingFinished", { requestId: "icon" });
      return { result: { value: { kind: "opaque" } } };
    }
    return {};
  });
  try {
    icon.refresh("doc", "https://example.test/");
    expect(await published.promise).toBeNull();
    expect(cdp.sent.some(({ method }) => method === "Network.getResponseBody")).toBe(true);
    expect(
      cdp.sent.some(({ parameters }) =>
        String(parameters?.expression).startsWith("globalThis.iconOwner.normalize("),
      ),
    ).toBe(false);
  } finally {
    await icon.close();
  }
});
