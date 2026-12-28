// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { BrowserPreferencesStorage } from "../host/browser-preferences.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { useSearchSuggestions } from "./use-search-suggestions.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function memoryStorage(): BrowserPreferencesStorage & {
  emit: (key: string | null) => void;
  raw: Map<string, string>;
} {
  const raw = new Map<string, string>();
  const listeners = new Set<(key: string | null) => void>();
  return {
    raw,
    getItem: (key) => raw.get(key) ?? null,
    setItem: (key, value) => {
      raw.set(key, value);
    },
    removeItem: (key) => {
      raw.delete(key);
    },
    keys: () => [...raw.keys()],
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit: (key) => {
      for (const listener of listeners) listener(key);
    },
  };
}

it("stops queued, open-window, and reopened-tab suggestion requests once another window turns suggestions off", async () => {
  const storage = memoryStorage();
  const client = new MockHostClient({ latencyMs: 0, browserPreferencesStorage: storage });
  await client.load();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  let root = createRoot(document.createElement("div"));
  const asked: string[] = [];
  Object.defineProperty(client.rpc, "browser.searchSuggestions.get", {
    value: async ({ query }: { query: string }) => {
      asked.push(query);
      return { ok: true, data: [] };
    },
  });
  function Probe({ typed }: { typed: string }) {
    useSearchSuggestions(client, typed, true);
    return null;
  }
  const type = (typed: string) => act(async () => root.render(createElement(Probe, { typed })));
  const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

  try {
    client.browserPreferences.showSearchSuggestions = true;
    const key = storage.keys().find((name) => name.startsWith("opensteer.search-suggestions.v1:"))!;
    expect(storage.raw.get(key)).toBe("true");
    await type("co");
    await pass(0);
    expect(asked).toEqual(["co"]);

    // While a search is mounted and another request is queued, another window turns suggestions off.
    await type("coffee");
    await act(async () => {
      storage.raw.set(key, "false");
      storage.emit(key);
    });
    await pass(200);
    await type("coffee shops");
    await pass(200);
    expect(asked).toEqual(["co"]);

    // Re-enabling, closing the last search view, turning off in another window, then opening a new search view.
    await act(async () => {
      storage.raw.set(key, "true");
      storage.emit(key);
    });
    await type("tea");
    await pass(200);
    expect(asked).toEqual(["co", "tea"]);

    act(() => root.unmount());
    storage.raw.set(key, "false");
    storage.emit(key);

    root = createRoot(document.createElement("div"));
    await type("green tea");
    await pass(200);
    expect(asked).toEqual(["co", "tea"]);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    client.dispose();
  }
});
