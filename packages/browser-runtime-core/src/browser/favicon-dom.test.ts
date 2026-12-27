import { createBoundedResponseReader } from "@opensteer/shared/boundedJson";
import { afterEach, expect, it, vi } from "vitest";
import { installFaviconObserver } from "./favicon-dom.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("says that it has no icon when the icon's host never answers", async () => {
  vi.useFakeTimers();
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
