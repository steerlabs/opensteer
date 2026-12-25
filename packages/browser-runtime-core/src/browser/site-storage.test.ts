import { expect, it, vi } from "vitest";
import { SiteStorage, type StoragePage } from "./site-storage.js";

const origin = "https://app.example.com";

/** A browser that answers as Chromium does and keeps what it was asked, in order. */
function browser(
  answers: {
    open?: () => string[];
    fails?: string;
    size?: number;
    silent?: string;
    strayLoad?: boolean;
    lands?: string;
  } = {},
) {
  const asked: string[] = [];
  const answered: string[] = [];
  const installed: string[] = [];
  const pages = { opened: 0, closed: 0 };
  const listeners = new Map<string, (parameters: Record<string, unknown>) => void>();
  const send: StoragePage["send"] = async (method, parameters) => {
    const expression = String(parameters?.["expression"] ?? "");
    const step = /^opensteerStorage\.(\w+)/u.exec(expression)?.[1] ?? method;
    asked.push(step);
    if (step === answers.silent) return new Promise(() => {});
    if (step === answers.fails) throw new Error("The connection broke.");
    if (method === "Page.navigate") {
      const request = { url: parameters!["url"] };
      if (answers.strayLoad) listeners.get("Page.loadEventFired")!({});
      setImmediate(() => listeners.get("Fetch.requestPaused")!({ requestId: "1", request }));
      return { frameId: "frame" };
    }
    if (method === "Fetch.fulfillRequest") {
      const [{ name, value }] = parameters!["responseHeaders"] as [{ name: string; value: string }];
      answered.push(`${String(parameters!["responseCode"])} ${value}`);
      const request = { url: value };
      if (name === "location") listeners.get("Fetch.requestPaused")!({ requestId: "2", request });
      else listeners.get("Page.loadEventFired")!({});
    }
    if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
    if (expression.endsWith("location.origin")) {
      installed.push(expression);
      return { result: { value: answers.lands ?? origin } };
    }
    if (step === "pack") return { result: { value: { size: answers.size ?? 3, partial: false } } };
    if (step === "part") return { result: { value: "abc" } };
    return { result: {} };
  };
  const storage = new SiteStorage({
    openStoragePage: async () => {
      pages.opened += 1;
      return {
        send,
        on: (method, listener) => listeners.set(method, listener),
        close: async () => (pages.closed += 1),
      };
    },
    openAddresses: () => answers.open?.() ?? [],
  });
  return {
    storage,
    asked,
    answered,
    installed,
    pages,
    emptied: () => asked.includes("Storage.clearDataForOrigin"),
  };
}

it("comes to the address by our own redirect, so that nobody connects to it", async () => {
  const { storage, answered } = browser();
  await storage.read(origin, 0);
  expect(answered).toEqual([`302 ${origin}/`, "200 text/html"]);
});

it("does not take the end of an earlier page for the site's", async () => {
  const { storage, asked } = browser({ strayLoad: true });
  await storage.read(origin, 0);
  const world = asked.indexOf("Page.createIsolatedWorld");
  const answers = asked.slice(0, world).filter((method) => method === "Fetch.fulfillRequest");
  expect(answers).toHaveLength(2);
});

it("brings the helper tsx writes into every function, which a page does not have", async () => {
  const { storage, installed } = browser();
  await storage.read(origin, 0);
  expect(installed[0]).toContain("const __name =");
});

it("neither reads nor writes where the page landed at another address", async () => {
  const secure = browser({ lands: "https://elsewhere.example.com" });
  await expect(secure.storage.read(origin, 0)).rejects.toThrow("another address");
  await expect(secure.storage.write(origin, { offset: 0, size: 3, part: "abc" })).rejects.toThrow();
  expect(secure.emptied()).toBe(false);
  expect(secure.asked).not.toContain("pack");
});

it("empties and writes only once every part is there", async () => {
  const { storage, asked, pages, emptied } = browser();
  expect(await storage.write(origin, { offset: 0, size: 6, part: "abc" })).toBe("more");
  expect(emptied()).toBe(false);
  expect(await storage.write(origin, { offset: 3, size: 6, part: "def" })).toBe("written");
  expect(asked.slice(-4)).toEqual(["add", "prepare", "Storage.clearDataForOrigin", "store"]);
  expect(pages).toEqual({ opened: 1, closed: 1 });
});

it("leaves the storage of a site alone that a tab is at, also by another host of it", async () => {
  const { storage, pages, emptied } = browser({ open: () => ["https://www.example.com/inbox"] });
  expect(await storage.write(origin, { offset: 0, size: 3, part: "abc" })).toBe("open");
  expect(emptied()).toBe(false);
  expect(pages.closed).toBe(1);
});

it("does not know once the site was emptied and the rest failed, or a tab came meanwhile", async () => {
  const broken = browser({ fails: "store" });
  expect(await broken.storage.write(origin, { offset: 0, size: 3, part: "abc" })).toBe("unknown");
  let looks = 0;
  const visited = browser({ open: () => (looks++ ? [origin] : []) });
  expect(await visited.storage.write(origin, { offset: 0, size: 3, part: "abc" })).toBe("unknown");
});

it("empties nothing when the parts break off, and takes no part out of order", async () => {
  const { storage, pages, emptied } = browser();
  await storage.write(origin, { offset: 0, size: 9, part: "abc" });
  await expect(storage.write(origin, { offset: 6, size: 9, part: "ghi" })).rejects.toThrow(
    "start again",
  );
  await expect(storage.write(origin, { offset: 3, size: 9, part: "def" })).rejects.toThrow();
  expect(emptied()).toBe(false);
  expect(pages).toEqual({ opened: 1, closed: 1 });
});

it("lets go of the page when nobody comes for the next part, and of one that does not answer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const left = browser({ size: 9 });
    await left.storage.read(origin, 0);
    expect(left.pages.closed).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(left.pages.closed).toBe(1);
    const stuck = browser({ silent: "pack" });
    const reading = expect(stuck.storage.read(origin, 0)).rejects.toThrow("too slow");
    await vi.advanceTimersByTimeAsync(60_000);
    await reading;
    expect(stuck.pages.closed).toBe(1);
    // Emptied already, and then no answer: nobody knows.
    const late = browser({ silent: "store" });
    const writing = late.storage.write(origin, { offset: 0, size: 3, part: "abc" });
    const unknown = expect(writing).resolves.toBe("unknown");
    while (!late.asked.includes("store")) await new Promise((next) => setImmediate(next));
    await vi.advanceTimersByTimeAsync(60_000);
    await unknown;
  } finally {
    vi.useRealTimers();
  }
});

it("does not carry a site that keeps too much", async () => {
  const { storage, pages } = browser({ size: 96_000_001 });
  await expect(storage.read(origin, 0)).rejects.toThrow("too much");
  expect(pages.closed).toBe(1);
});
