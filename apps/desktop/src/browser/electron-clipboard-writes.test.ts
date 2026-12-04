import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserPage, EngineClipboardItem } from "@opensteer/browser-runtime-core";
import { editingClipboardMaxBytes } from "@opensteer/protocol/editing";
import {
  ElectronClipboardWrites,
  type ElectronClipboardPort,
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
  it("does nothing and never reads the clipboard during local browsing with no active scope", () => {
    const clipboard = fakeClipboard({ "text/plain": "mac-secret" });
    const writes = new ElectronClipboardWrites({
      webContentsId: () => 42,
      clipboard: clipboard.port,
    });
    writes.notifyWriteAttempt(42);
    expect(clipboard.read).not.toHaveBeenCalled();
    writes.close();
  });

  it("publishes text and HTML written by a Copy button and ignores binary image entries", async () => {
    vi.useFakeTimers();
    const clipboard = fakeClipboard({
      "text/plain": "mac-secret",
      "image/png": new Uint8Array([1, 2, 3, 4]),
    });
    const writes = new ElectronClipboardWrites({
      webContentsId: () => 7,
      clipboard: clipboard.port,
      probeDelaysMs: [10, 25],
      sameDigestSettleMs: 30,
    });
    const published: EngineClipboardItem[][] = [];
    const scope = await writes.begin(fakePage(), async (items) => {
      published.push([...items]);
    });
    try {
      clipboard.set({
        "text/plain": "copied-token",
        "text/html": "<code>copied-token</code>",
        "image/png": new Uint8Array([9, 9, 9]),
      });
      writes.notifyWriteAttempt(7);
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

  it("never leaks pre-existing Mac clipboard data when a write attempt does not change the clipboard", async () => {
    vi.useFakeTimers();
    const clipboard = fakeClipboard({ "text/plain": "1password-secret" });
    const writes = new ElectronClipboardWrites({
      webContentsId: () => 9,
      clipboard: clipboard.port,
      probeDelaysMs: [10, 20, 30],
      sameDigestSettleMs: 20,
    });
    const published: EngineClipboardItem[][] = [];
    const scope = await writes.begin(fakePage(), async (items) => {
      published.push([...items]);
    });
    try {
      // Simulates navigator.permissions.query({ name: 'clipboard-write' }) or a failed writeText().
      writes.notifyWriteAttempt(9);
      await vi.advanceTimersByTimeAsync(200);
      expect(published).toEqual([]);
    } finally {
      await scope.finish();
      writes.close();
    }
  });

  it("re-publishes repeated clicks of the same Copy button, but blocks leaks after Mac clipboard changes", async () => {
    vi.useFakeTimers();
    const clipboard = fakeClipboard({ "text/plain": "initial-mac-clipboard" });
    const writes = new ElectronClipboardWrites({
      webContentsId: () => 11,
      clipboard: clipboard.port,
      probeDelaysMs: [10, 30, 50],
      sameDigestSettleMs: 40,
    });
    const published: EngineClipboardItem[][] = [];

    // 1st click: new value written by page.
    const first = await writes.begin(fakePage(), async (items) => {
      published.push([...items]);
    });
    clipboard.set({ "text/plain": "share-url" });
    writes.notifyWriteAttempt(11);
    await vi.advanceTimersByTimeAsync(15);
    expect(published).toHaveLength(1);
    expect(decode(published[0]!)).toEqual([{ type: "text/plain", text: "share-url" }]);
    await first.finish();

    // 2nd click of the same Copy button: clipboard already holds our confirmed page write.
    const second = await writes.begin(fakePage(), async (items) => {
      published.push([...items]);
    });
    writes.notifyWriteAttempt(11);
    await vi.advanceTimersByTimeAsync(50);
    expect(published).toHaveLength(2);
    expect(decode(published[1]!)).toEqual([{ type: "text/plain", text: "share-url" }]);
    await second.finish();

    // Mac user copies a secret locally; a no-op permission check must NOT leak it.
    clipboard.set({ "text/plain": "new-mac-secret" });
    const third = await writes.begin(fakePage(), async (items) => {
      published.push([...items]);
    });
    writes.notifyWriteAttempt(11);
    await vi.advanceTimersByTimeAsync(200);
    expect(published).toHaveLength(2);
    await third.finish();
    writes.close();
  });

  it("ignores write attempts from other WebContents and stops after invalidation", async () => {
    vi.useFakeTimers();
    const clipboard = fakeClipboard({ "text/plain": "before" });
    const writes = new ElectronClipboardWrites({
      webContentsId: () => 21,
      clipboard: clipboard.port,
      probeDelaysMs: [10, 20],
      sameDigestSettleMs: 10,
    });
    const published: EngineClipboardItem[][] = [];
    const scope = await writes.begin(fakePage(), async (items) => {
      published.push([...items]);
    });
    clipboard.set({ "text/plain": "from-other-tab" });
    writes.notifyWriteAttempt(99);
    await vi.advanceTimersByTimeAsync(100);
    expect(published).toEqual([]);

    writes.notifyWriteAttempt(21);
    scope.invalidate();
    await vi.advanceTimersByTimeAsync(100);
    expect(published).toEqual([]);
    writes.close();
  });

  it("skips oversized clipboard payloads safely", async () => {
    vi.useFakeTimers();
    const clipboard = fakeClipboard({ "text/plain": "small" });
    const writes = new ElectronClipboardWrites({
      webContentsId: () => 33,
      clipboard: clipboard.port,
      probeDelaysMs: [10, 20],
      sameDigestSettleMs: 10,
    });
    const published: EngineClipboardItem[][] = [];
    const scope = await writes.begin(fakePage(), async (items) => {
      published.push([...items]);
    });
    try {
      clipboard.set({ "text/plain": new Uint8Array(editingClipboardMaxBytes + 1).fill(65) });
      writes.notifyWriteAttempt(33);
      await vi.advanceTimersByTimeAsync(100);
      expect(published).toEqual([]);
    } finally {
      await scope.finish();
      writes.close();
    }
  });
});
