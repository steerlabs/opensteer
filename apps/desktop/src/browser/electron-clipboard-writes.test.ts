import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserPage, EngineClipboardItem } from "@opensteer/browser-runtime-core";
import { editingClipboardMaxBytes } from "@opensteer/protocol/editing";
import {
  ElectronClipboardWrites,
  type ElectronClipboardPort,
  type ElectronPageClipboardIdentity,
} from "./electron-clipboard-writes.js";

function fakePage(closed = false): BrowserPage {
  return { isClosed: () => closed } as unknown as BrowserPage;
}

function fakeClipboard(initial: Record<string, string | Uint8Array> = {}) {
  let state: Record<string, string | Uint8Array> = { ...initial };
  const read = vi.fn(async () => {
    const types = Object.keys(state);
    if (!types.length) return [];
    return [
      {
        types,
        getType: async (type: string) => {
          const value = state[type];
          if (value === undefined) throw new Error(`Missing type ${type}`);
          return new Blob([typeof value === "string" ? value : new Uint8Array(value)], { type });
        },
      },
    ];
  });
  const port: ElectronClipboardPort = { read };
  return {
    port,
    read,
    set(next: Record<string, string | Uint8Array>) {
      state = { ...next };
    },
  };
}

function decode(items: readonly EngineClipboardItem[]) {
  const decoder = new TextDecoder();
  return items.map((item) => ({ type: item.type, text: decoder.decode(item.bytes) }));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ElectronClipboardWrites", () => {
  it("returns undefined synchronously and never reads the clipboard during local browsing", () => {
    const clipboard = fakeClipboard({ "text/plain": "mac-secret" });
    const writes = new ElectronClipboardWrites({
      webContentsInfo: () => ({ id: 42, origin: "https://example.com" }),
      clipboard: clipboard.port,
    });
    expect(writes.prepareWriteRequest(42)).toBeUndefined();
    writes.notifyTrustedCopy(42, { defaultPrevented: false, text: "ignored" });
    expect(clipboard.read).not.toHaveBeenCalled();
    writes.close();
  });

  it("opens a scope on a remote click without reading the machine clipboard", async () => {
    const clipboard = fakeClipboard({ "text/plain": "mac-secret" });
    const writes = new ElectronClipboardWrites({
      webContentsInfo: () => ({ id: 4, origin: "https://example.com" }),
      clipboard: clipboard.port,
    });
    const published: EngineClipboardItem[][] = [];
    for (let click = 0; click < 50; click++) {
      const scope = await writes.begin(fakePage(), "viewer-1", async (items) => {
        published.push([...items]);
      });
      await scope.finish();
    }
    expect(clipboard.read).not.toHaveBeenCalled();
    expect(published).toEqual([]);
    writes.close();
  });

  it("publishes a cancelled copy's own clipboardData without reading the machine clipboard", async () => {
    const clipboard = fakeClipboard({ "text/plain": "mac-secret" });
    const writes = new ElectronClipboardWrites({
      webContentsInfo: () => ({ id: 5, origin: "https://docs.test" }),
      clipboard: clipboard.port,
    });
    const published: EngineClipboardItem[][] = [];
    const publish = async (items: readonly EngineClipboardItem[]) => {
      published.push([...items]);
    };
    try {
      // A page that cancels its copy and sets nothing writes nothing.
      const empty = await writes.begin(fakePage(), "viewer-1", publish);
      writes.notifyTrustedCopy(5, { defaultPrevented: true });
      expect(published).toEqual([]);
      await empty.finish();
      // Its own text and HTML go as the page made them.
      const scope = await writes.begin(fakePage(), "viewer-1", publish);
      writes.notifyTrustedCopy(5, {
        defaultPrevented: true,
        text: "https://docs.test/share/42",
        html: '<a href="https://docs.test/share/42">Share</a>',
      });
      await vi.waitFor(() => expect(published).toHaveLength(1));
      expect(decode(published[0]!)).toEqual([
        { type: "text/plain", text: "https://docs.test/share/42" },
        { type: "text/html", text: '<a href="https://docs.test/share/42">Share</a>' },
      ]);
      // A copy of a selection the browser made carries only its text.
      const selection = await writes.begin(fakePage(), "viewer-1", publish);
      writes.notifyTrustedCopy(5, { defaultPrevented: false, text: "plain", html: "<b>x</b>" });
      await vi.waitFor(() => expect(published).toHaveLength(2));
      expect(decode(published[1]!)).toEqual([{ type: "text/plain", text: "plain" }]);
      await scope.finish();
      await selection.finish();
      expect(clipboard.read).not.toHaveBeenCalled();
    } finally {
      writes.close();
    }
  });

  it("observes a write the page asks for within Chromium's activation window, and none after it", async () => {
    vi.useFakeTimers();
    const clipboard = fakeClipboard({ "text/plain": "before" });
    const writes = new ElectronClipboardWrites({
      webContentsInfo: () => ({ id: 6, origin: "https://app.test" }),
      clipboard: clipboard.port,
      probeDelaysMs: [10],
    });
    const published: EngineClipboardItem[][] = [];
    const publish = async (items: readonly EngineClipboardItem[]) => {
      published.push([...items]);
    };
    // A Copy button that fetches first writes 3 s after the click: still the person's gesture.
    const late = await writes.begin(fakePage(), "viewer-1", publish);
    await vi.advanceTimersByTimeAsync(3_000);
    const afterGrant = await writes.prepareWriteRequest(6);
    clipboard.set({ "text/plain": "fetched-link" });
    afterGrant!();
    await vi.advanceTimersByTimeAsync(20);
    expect(decode(published[0]!)).toEqual([{ type: "text/plain", text: "fetched-link" }]);
    await late.finish();
    // Past Chromium's 5 s of transient activation, nothing is observed.
    await writes.begin(fakePage(), "viewer-1", publish);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(writes.prepareWriteRequest(6)).toBeUndefined();
    expect(published).toHaveLength(1);
    writes.close();
  });

  it("snapshots immediately before granting writeText so an earlier Mac app copy is never leaked", async () => {
    vi.useFakeTimers();
    const clipboard = fakeClipboard({ "text/plain": "initial" });
    const writes = new ElectronClipboardWrites({
      webContentsInfo: () => ({ id: 7, origin: "https://app.test" }),
      clipboard: clipboard.port,
      probeDelaysMs: [10, 25],
      sameDigestSettleMs: 30,
    });
    const published: EngineClipboardItem[][] = [];
    const scope = await writes.begin(fakePage(), "viewer-1", async (items) => {
      published.push([...items]);
    });
    try {
      // Another Mac app copies a secret AFTER begin() and BEFORE the page calls writeText().
      clipboard.set({ "text/plain": "1password-secret" });

      // Page calls writeText() which is about to fail (clipboard stays "1password-secret").
      const afterGrant = await writes.prepareWriteRequest(7);
      expect(afterGrant).toBeTypeOf("function");
      afterGrant!();
      await vi.advanceTimersByTimeAsync(100);
      expect(published).toEqual([]);

      // Now the page actually writes text + HTML after grant; only that write is published.
      const afterGrant2 = await writes.prepareWriteRequest(7);
      clipboard.set({
        "text/plain": "copied-token",
        "text/html": "<code>copied-token</code>",
        "image/png": new Uint8Array([9, 9, 9]),
      });
      afterGrant2!();
      await vi.advanceTimersByTimeAsync(15);
      expect(published).toHaveLength(1);
      expect(decode(published[0]!)).toEqual([
        { type: "text/plain", text: "copied-token" },
        { type: "text/html", text: "<code>copied-token</code>" },
      ]);
    } finally {
      await scope.finish();
      writes.close();
    }
  });

  it("publishes trusted DOM selection copy directly without reading the machine clipboard", async () => {
    const clipboard = fakeClipboard({ "text/plain": "mac-secret" });
    const writes = new ElectronClipboardWrites({
      webContentsInfo: () => ({ id: 15, origin: "https://docs.test" }),
      clipboard: clipboard.port,
    });
    const published: EngineClipboardItem[][] = [];
    const scope = await writes.begin(fakePage(), "viewer-1", async (items) => {
      published.push([...items]);
    });
    try {
      const readsAfterBegin = clipboard.read.mock.calls.length;
      // Empty non-defaultPrevented copy does nothing and never reads clipboard.
      writes.notifyTrustedCopy(15, { defaultPrevented: false });
      expect(clipboard.read).toHaveBeenCalledTimes(readsAfterBegin);
      expect(published).toEqual([]);

      // Non-empty non-defaultPrevented copy publishes the DOM selection directly.
      writes.notifyTrustedCopy(15, { defaultPrevented: false, text: "selected-snippet" });
      await vi.waitFor(() => expect(published).toHaveLength(1));
      expect(clipboard.read).toHaveBeenCalledTimes(readsAfterBegin);
      expect(decode(published[0]!)).toEqual([{ type: "text/plain", text: "selected-snippet" }]);
    } finally {
      await scope.finish();
      writes.close();
    }
  });

  it("scopes repeated-copy re-publish strictly to the same webContentsId, origin, and viewer", async () => {
    vi.useFakeTimers();
    const clipboard = fakeClipboard({ "text/plain": "initial" });
    const identities = new Map<BrowserPage, ElectronPageClipboardIdentity>();
    const pageA = fakePage();
    const pageB = fakePage();
    identities.set(pageA, { id: 11, origin: "https://a.test" });
    identities.set(pageB, { id: 12, origin: "https://b.test" });

    const writes = new ElectronClipboardWrites({
      webContentsInfo: (page) => identities.get(page) ?? null,
      clipboard: clipboard.port,
      probeDelaysMs: [10, 30, 50],
      sameDigestSettleMs: 40,
    });
    const published: { target: string; text: string }[] = [];

    // 1. Viewer 1 on Page A copies "share-url".
    const first = await writes.begin(pageA, "viewer-1", async (items) => {
      published.push({ target: "A:viewer-1", text: decode(items)[0]!.text });
    });
    const afterFirst = await writes.prepareWriteRequest(11);
    clipboard.set({ "text/plain": "share-url" });
    afterFirst!();
    await vi.advanceTimersByTimeAsync(15);
    expect(published).toEqual([{ target: "A:viewer-1", text: "share-url" }]);
    await first.finish();

    // 2. Same Viewer 1 on same Page A & same origin clicks Copy again -> re-publishes.
    const second = await writes.begin(pageA, "viewer-1", async (items) => {
      published.push({ target: "A:viewer-1", text: decode(items)[0]!.text });
    });
    const afterSecond = await writes.prepareWriteRequest(11);
    afterSecond!();
    await vi.advanceTimersByTimeAsync(50);
    expect(published).toHaveLength(2);
    await second.finish();

    // 3. Different page B cannot read Page A's previous copy.
    const crossPage = await writes.begin(pageB, "viewer-1", async (items) => {
      published.push({ target: "B:viewer-1", text: decode(items)[0]!.text });
    });
    const afterCrossPage = await writes.prepareWriteRequest(12);
    afterCrossPage!();
    await vi.advanceTimersByTimeAsync(120);
    expect(published).toHaveLength(2);
    await crossPage.finish();

    // 4. Different viewer on Page A cannot read Viewer 1's previous copy.
    const crossViewer = await writes.begin(pageA, "viewer-2", async (items) => {
      published.push({ target: "A:viewer-2", text: decode(items)[0]!.text });
    });
    const afterCrossViewer = await writes.prepareWriteRequest(11);
    afterCrossViewer!();
    await vi.advanceTimersByTimeAsync(120);
    expect(published).toHaveLength(2);
    await crossViewer.finish();

    // 5. Same page A after navigating to another origin cannot read the previous origin's copy.
    identities.set(pageA, { id: 11, origin: "https://other.test" });
    const crossOrigin = await writes.begin(pageA, "viewer-1", async (items) => {
      published.push({ target: "A-other:viewer-1", text: decode(items)[0]!.text });
    });
    const afterCrossOrigin = await writes.prepareWriteRequest(11);
    afterCrossOrigin!();
    await vi.advanceTimersByTimeAsync(120);
    expect(published).toHaveLength(2);
    await crossOrigin.finish();

    writes.close();
  });

  it("ignores write attempts from other WebContents, stale defaultPrevented copies, and invalidated scopes", async () => {
    vi.useFakeTimers();
    const clipboard = fakeClipboard({ "text/plain": "before" });
    const writes = new ElectronClipboardWrites({
      webContentsInfo: () => ({ id: 21, origin: "https://site.test" }),
      clipboard: clipboard.port,
      probeDelaysMs: [10, 20],
      sameDigestSettleMs: 10,
    });
    const published: EngineClipboardItem[][] = [];
    const scope = await writes.begin(fakePage(), "viewer-1", async (items) => {
      published.push([...items]);
    });
    clipboard.set({ "text/plain": "from-other-tab" });
    expect(writes.prepareWriteRequest(99)).toBeUndefined();
    writes.notifyTrustedCopy(99, { defaultPrevented: true, text: "other-tab-copy" });
    await vi.advanceTimersByTimeAsync(150);
    expect(published).toEqual([]);

    // A cancelled copy that set nothing never falls back to reading the machine clipboard.
    writes.notifyTrustedCopy(21, { defaultPrevented: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(published).toEqual([]);
    expect(clipboard.read).not.toHaveBeenCalled();

    // Invalidation stops an in-flight write probe.
    const afterGrant = await writes.prepareWriteRequest(21);
    clipboard.set({ "text/plain": "after-invalidate" });
    afterGrant!();
    scope.invalidate();
    await vi.advanceTimersByTimeAsync(50);
    expect(published).toEqual([]);
    writes.close();
  });

  it("skips oversized clipboard payloads safely", async () => {
    vi.useFakeTimers();
    const clipboard = fakeClipboard({ "text/plain": "small" });
    const writes = new ElectronClipboardWrites({
      webContentsInfo: () => ({ id: 33, origin: "https://site.test" }),
      clipboard: clipboard.port,
      probeDelaysMs: [10, 20],
      sameDigestSettleMs: 10,
    });
    const published: EngineClipboardItem[][] = [];
    const scope = await writes.begin(fakePage(), "viewer-1", async (items) => {
      published.push([...items]);
    });
    try {
      const afterGrant = await writes.prepareWriteRequest(33);
      clipboard.set({ "text/plain": new Uint8Array(editingClipboardMaxBytes + 1).fill(65) });
      afterGrant!();
      await vi.advanceTimersByTimeAsync(100);
      expect(published).toEqual([]);
    } finally {
      await scope.finish();
      writes.close();
    }
  });
});
