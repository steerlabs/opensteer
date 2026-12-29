// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ViewerClipboard } from "./viewer-clipboard.js";
const text = (value: string) => ({ type: "text/plain", bytes: new TextEncoder().encode(value) });
afterEach(() => vi.unstubAllGlobals());
describe("viewer clipboard gesture ownership", () => {
  it("visibly refuses image-only copy in gesture, direct and native paths", async () => {
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(_data: unknown) {}
      },
    );
    const write = vi.fn(async () => undefined);
    const image = [{ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }];
    const errors: string[] = [];
    const clipboard = new ViewerClipboard((message) => errors.push(message), write);
    const arm = clipboard.arm("copy");
    arm.resolve(image);
    expect(await arm.done).toBe(false);
    await expect(clipboard.write(image)).rejects.toThrow("Copy Image");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Copy Image");
    expect(write).not.toHaveBeenCalled();
    clipboard.dispose();
  });
  it("arms both promised representations synchronously and resolves only after the result", async () => {
    let representations: Record<string, Promise<Blob>> = {};
    class Item {
      constructor(data: Record<string, Promise<Blob>>) {
        representations = data;
      }
    }
    const write = vi.fn(async () => {
      await Promise.all(Object.values(representations));
    });
    vi.stubGlobal("ClipboardItem", Item);
    vi.stubGlobal("navigator", { clipboard: { write } });
    const errors: string[] = [];
    const clipboard = new ViewerClipboard((message) => errors.push(message));
    const armed = clipboard.arm("copy");
    expect(write).toHaveBeenCalledTimes(1);
    expect(Object.keys(representations)).toEqual(["text/plain", "text/html"]);
    armed.resolve([text("native text")]);
    expect(await armed.done).toBe(true);
    expect(await (await representations["text/plain"]!).text()).toBe("native text");
    expect(errors).toEqual([]);
    const plainOnly = clipboard.arm("copy", false);
    expect(Object.keys(representations)).toEqual(["text/plain"]);
    plainOnly.resolve([text("plain only")]);
    expect(await plainOnly.done).toBe(true);
    expect(await (await representations["text/plain"]!).text()).toBe("plain only");
    clipboard.dispose();
  });
  it("rejects an empty result without writing clipboard data and surfaces real permission failures", async () => {
    let representations: Record<string, Promise<Blob>> = {};
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(data: Record<string, Promise<Blob>>) {
          representations = data;
        }
      },
    );
    vi.stubGlobal("navigator", {
      clipboard: {
        write: vi.fn(async () => {
          await Promise.all(Object.values(representations));
        }),
      },
    });
    const errors: string[] = [];
    const clipboard = new ViewerClipboard((message) => errors.push(message));
    const armed = clipboard.arm("copy");
    armed.reject();
    expect(await armed.done).toBe(false);
    expect(errors).toEqual([]);
    Reflect.set(navigator.clipboard, "write", async () => {
      throw new DOMException("Write permission denied.", "NotAllowedError");
    });
    const denied = clipboard.arm("copy");
    denied.resolve([text("a")]);
    expect(await denied.done).toBe(false);
    // A refused permission is said in the app's words, never the browser's.
    expect(errors).toEqual([
      "Allow clipboard access for this page in your browser, then copy again.",
    ]);
    clipboard.dispose();
  });
  it("says nothing about the clipboard for Space or Return that copied nothing, and asks once one did", async () => {
    // Headless Chromium on a real Mac app, no clipboard permission: typing letters, spaces and
    // Backspace showed "Allow clipboard access…, then copy again." once per space.
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "ClipboardItem",
        class {
          constructor(_data: unknown) {}
        },
      );
      vi.stubGlobal("navigator", {
        clipboard: {
          write: vi.fn(async () => {
            throw new DOMException("Write permission denied.", "NotAllowedError");
          }),
        },
      });
      const errors: string[] = [];
      const clipboard = new ViewerClipboard((message) => errors.push(message));
      for (let space = 0; space < 3; space++) {
        clipboard.armActivation();
        await vi.advanceTimersByTimeAsync(600);
      }
      expect(errors).toEqual([]);
      // A Return that pressed the page's own Copy button did copy: then the person is asked.
      clipboard.armActivation();
      await clipboard.written([text("copied by the page")]);
      expect(errors).toEqual([
        "Allow clipboard access for this page in your browser, then copy again.",
      ]);
      clipboard.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  it("matches the latest forwarded activation and writes later attributed data directly", async () => {
    const native = vi.fn(async () => undefined);
    const clipboard = new ViewerClipboard(() => undefined, native);
    clipboard.armActivation();
    await clipboard.written([text("a")]);
    expect(native).toHaveBeenCalledTimes(1);
    await clipboard.written([text("later")]);
    expect(native).toHaveBeenCalledTimes(2);
    clipboard.dispose();
  });
  it("keeps a copy for the person who is in another app", async () => {
    vi.useFakeTimers();
    try {
      let front = true;
      const native = vi.fn(async () => undefined);
      const offers: (string | null)[] = [];
      const clipboard = new ViewerClipboard(
        () => undefined,
        native,
        (items) => offers.push(items ? new TextDecoder().decode(items[0]!.bytes) : null),
        () => front,
      );
      clipboard.armActivation();
      front = false;
      await vi.advanceTimersByTimeAsync(500);
      await clipboard.written([text("the click they left with")]);
      expect(native).toHaveBeenCalledTimes(1);
      clipboard.armActivation();
      await vi.advanceTimersByTimeAsync(3_000);
      await clipboard.written([text("behind another app")]);
      expect(native).toHaveBeenCalledTimes(1);
      expect(offers).toEqual([null, "behind another app"]);
      front = true;
      await clipboard.written([text("in front again")]);
      expect(native).toHaveBeenCalledTimes(2);
      // One copy goes with the click they left with.
      clipboard.armActivation();
      await clipboard.written([text("one")]);
      front = false;
      await vi.advanceTimersByTimeAsync(1_000);
      await clipboard.written([text("two")]);
      expect(native).toHaveBeenCalledTimes(3);
      expect(offers.at(-1)).toBe("two");
      clipboard.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps the activation arm alive through a slow page's Copy and expires silently after 5s", async () => {
    vi.useFakeTimers();
    try {
      let representations: Record<string, Promise<Blob>> = {};
      vi.stubGlobal(
        "ClipboardItem",
        class {
          constructor(data: Record<string, Promise<Blob>>) {
            representations = data;
          }
        },
      );
      const write = vi.fn(async () => {
        await Promise.all(Object.values(representations));
      });
      vi.stubGlobal("navigator", { clipboard: { write } });
      const errors: string[] = [];
      const clipboard = new ViewerClipboard((message) => errors.push(message));

      clipboard.armActivation();
      // A Copy button that fetches its link first writes seconds after the click.
      await vi.advanceTimersByTimeAsync(3_000);
      await clipboard.written([text("delayed-copy")]);
      expect(write).toHaveBeenCalledTimes(1);
      expect(await (await representations["text/plain"]!).text()).toBe("delayed-copy");
      expect(errors).toEqual([]);

      clipboard.armActivation();
      await vi.advanceTimersByTimeAsync(5_100);
      expect(errors).toEqual([]);
      clipboard.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  it("offers what the browser refused to write without a gesture, and says nothing failed", async () => {
    vi.useFakeTimers();
    try {
      let representations: Record<string, Promise<Blob>> = {};
      vi.stubGlobal(
        "ClipboardItem",
        class {
          constructor(data: Record<string, Promise<Blob>>) {
            representations = data;
          }
        },
      );
      const write = vi.fn(async (): Promise<void> => {
        await Promise.all(Object.values(representations));
        throw new DOMException("No user gesture.", "NotAllowedError");
      });
      vi.stubGlobal("navigator", { clipboard: { write } });
      const errors: string[] = [];
      const offers: (string | null)[] = [];
      const clipboard = new ViewerClipboard(
        (message) => errors.push(message),
        undefined,
        (items) => offers.push(items ? new TextDecoder().decode(items[0]!.bytes) : null),
      );
      // Armed, but the browser refused even that write (Firefox without promised items).
      clipboard.armActivation();
      await clipboard.written([text("armed")]);
      // Past the gesture: written directly, refused.
      await vi.advanceTimersByTimeAsync(6_000);
      await clipboard.written([text("late")]);
      expect(offers).toEqual(["armed", "late"]);
      expect(errors).toEqual([]);
      // An image is no tap's to fix: it is said, never offered.
      await expect(
        clipboard.written([{ type: "image/png", bytes: new Uint8Array([1]) }]),
      ).rejects.toThrow("Copy Image");
      expect(offers).toEqual(["armed", "late"]);
      // A write that goes clears any offer.
      write.mockImplementation(async () => undefined);
      await clipboard.written([text("taken")]);
      expect(offers.at(-1)).toBeNull();
      clipboard.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
