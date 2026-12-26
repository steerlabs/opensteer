// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { HostClient } from "../host/client.js";
import { useFileSearch, type FileSearchState } from "./use-file-search.js";

it("asks again for a search the Home was not here for, once it is, and only while one is open", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div"));
  const listeners = new Set<() => void>();
  let connection = "connecting";
  const entries = [{ kind: "file", path: "foo.ts" }];
  const searchFiles = vi.fn(async () => {
    if (connection !== "connected") throw new Error("Unreachable");
    return { status: "ok", entries, incomplete: false };
  });
  const client = {
    getSnapshot: () => ({ connection, session: "authenticated" }),
    searchFiles,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HostClient;
  const place = { threadId: "thr_1" } as never;
  let shown!: FileSearchState;
  function Picker({ query }: { readonly query: string | null }) {
    shown = useFileSearch(client, place, query);
    return null;
  }
  const type = (query: string | null) =>
    act(async () => root.render(createElement(Picker, { query })));
  const pause = () => act(async () => vi.advanceTimersByTimeAsync(150));
  const connect = async (next: string) => {
    await act(async () => {
      connection = next;
      for (const listener of listeners) listener();
    });
    await pause();
  };
  try {
    await type("foo");
    await pause();
    expect(shown.trouble).toBe("failed");
    await connect("connected");
    expect(searchFiles).toHaveBeenCalledTimes(2);
    expect(shown).toMatchObject({ entries, trouble: null });
    // Going away asks nothing and takes nothing off the screen.
    await connect("reconnecting");
    expect(searchFiles).toHaveBeenCalledTimes(2);
    expect(shown).toMatchObject({ entries, trouble: null });
    await type(null);
    await connect("connected");
    expect(searchFiles).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
