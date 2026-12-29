import { createBoundedResponseReader } from "@opensteer/shared/boundedJson";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installFaviconObserver } from "./favicon-dom.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  const listeners = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal("document", { ...listeners, querySelectorAll: () => [], readyState: "complete" });
  vi.stubGlobal("window", listeners);
  vi.stubGlobal("location", { href: "https://app.example/" });
  vi.stubGlobal("matchMedia", () => ({ ...listeners, matches: false }));
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
});

it("says that it has no icon when the icon's host never answers", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    (_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  );
  const observer = installFaviconObserver(vi.fn(), 1_024, createBoundedResponseReader, true);
  expect(observer.plan().count).toBe(1);
  const read = observer.read(0);
  await vi.advanceTimersByTimeAsync(1_500);
  await expect(read).resolves.toEqual({ kind: "miss" });
  observer.stop();
});

it("skips empty icons before creating a blob URL or decoding an image", async () => {
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(new Uint8Array(0)))
    .mockResolvedValueOnce(new Response("icon"));
  const blob = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:icon");
  const normalize = vi.fn(async () => "png");
  const owner = installFaviconObserver(vi.fn(), 1024, createBoundedResponseReader, true, normalize);
  try {
    expect(owner.plan().count).toBe(1);
    expect(await owner.read(0)).toEqual({ kind: "miss" });
    expect(await owner.read(0)).toEqual({ kind: "miss" });
    expect(blob).not.toHaveBeenCalled();
    expect(normalize).not.toHaveBeenCalled();
    expect(await owner.read(0)).toEqual({ kind: "icon", icon: "png" });
    expect(normalize).toHaveBeenCalledOnce();
  } finally {
    owner.stop();
  }
});
