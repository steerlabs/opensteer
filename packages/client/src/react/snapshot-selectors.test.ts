// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { HostSnapshot } from "../host/client.js";
import {
  createHostSelection,
  hostSnapshotStore,
  trackSnapshot,
  type HostSnapshotSource,
} from "../host/host-snapshot-store.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { useHostSelector } from "./use-host-snapshot.js";

// Use the renderer this workspace declares for its mobile interaction tests.
const { createRoot } = await vi.importActual<{
  createRoot(container: HTMLElement): { render(node: ReactNode): void; unmount(): void };
}>("../../../../apps/mobile/node_modules/react-dom/client.js");

function snapshots() {
  const host = new MockHostClient();
  let snapshot = host.getSnapshot();
  const listeners = new Set<() => void>();
  const rawViews = new WeakMap<HostSnapshot, HostSnapshot>();
  const readerViews = new WeakMap<HostSnapshot, HostSnapshot>();
  const rawRead = vi.fn();
  const readerRead = vi.fn();
  const open = vi.fn();
  const close = vi.fn();
  const unsubscribe = vi.fn();
  const source: HostSnapshotSource = {
    getSnapshot: () => trackSnapshot(snapshot, rawViews, rawRead),
    subscribe: vi.fn((listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        unsubscribe();
      };
    }),
    snapshotReader: vi.fn(() => ({
      open,
      close,
      view: (value: HostSnapshot) => trackSnapshot(value, readerViews, readerRead),
    })),
  };
  return {
    source,
    open,
    close,
    unsubscribe,
    rawRead,
    readerRead,
    dispose: () => host.dispose(),
    publish(replaceSnapshot = true) {
      if (replaceSnapshot) snapshot = { ...snapshot, revision: snapshot.revision + 1 };
      for (const listener of listeners) listener();
    },
  };
}

describe("useHostSelector", () => {
  it("keeps a reader mounted across inline selector changes and tracks each resource field read", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const harness = snapshots();
    const root = createRoot(document.createElement("div"));
    const selections: { readonly count: number }[] = [];
    function Screen({ field }: { readonly field: "machines" | "browserProfiles" }) {
      selections.push(
        useHostSelector(
          harness.source,
          (snapshot) => ({ count: snapshot[field].length }),
          () => true,
        ),
      );
      return null;
    }
    try {
      act(() => root.render(createElement(Screen, { field: "machines" })));
      act(() => root.render(createElement(Screen, { field: "browserProfiles" })));
      expect(harness.readerRead.mock.calls).toEqual([["machines"], ["browserProfiles"]]);
      expect(harness.rawRead).not.toHaveBeenCalled();
      expect(harness.source.snapshotReader).toHaveBeenCalledOnce();
      expect(harness.source.subscribe).toHaveBeenCalledOnce();
      expect(harness.open).toHaveBeenCalledOnce();
      expect(harness.close).not.toHaveBeenCalled();
      expect(selections[1]).toBe(selections[0]);
    } finally {
      act(() => root.unmount());
      harness.dispose();
      vi.unstubAllGlobals();
    }
    expect(harness.close).toHaveBeenCalledOnce();
    expect(harness.unsubscribe).toHaveBeenCalledOnce();
  });

  it("evaluates each published snapshot once through the reader even when the selection is equal", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const harness = snapshots();
    const root = createRoot(document.createElement("div"));
    const select = vi.fn((snapshot: HostSnapshot) => snapshot.machines);
    function Screen() {
      useHostSelector(harness.source, select);
      return null;
    }
    try {
      act(() => root.render(createElement(Screen)));
      expect(select).toHaveBeenCalledOnce();
      act(() => harness.publish());
      expect(select).toHaveBeenCalledTimes(2);
      act(() => harness.publish(false));
      expect(select).toHaveBeenCalledTimes(3);
      expect(harness.readerRead.mock.calls).toEqual([["machines"], ["machines"], ["machines"]]);
      expect(harness.rawRead).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      harness.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("rechecks a nested tab update with the same Host snapshot in React and outside React", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = new MockHostClient();
    const snapshot = host.getSnapshot();
    const tabs = snapshot.tabs;
    tabs.clear();
    const select = (current: HostSnapshot) => current.tabs.complete;
    const imperativeSelector = vi.fn(select);
    const selection = createHostSelection(hostSnapshotStore(host), imperativeSelector);
    const notify = vi.fn();
    const unsubscribe = selection.subscribe(notify);
    const reactSelector = vi.fn(select);
    const container = document.createElement("div");
    const root = createRoot(container);
    function Screen() {
      return useHostSelector(host, reactSelector) ? "Ready" : "Loading";
    }
    try {
      act(() => root.render(createElement(Screen)));
      expect(container.textContent).toBe("Loading");
      expect(selection.getSnapshot()).toBe(false);

      act(() => {
        tabs.replaceCurrent({ tabs: [], layout: tabs.layout, complete: true });
      });
      expect(host.getSnapshot()).toBe(snapshot);
      expect(container.textContent).toBe("Ready");
      expect(selection.getSnapshot()).toBe(true);
      expect(notify).toHaveBeenCalledOnce();
      expect(reactSelector).toHaveBeenCalledTimes(2);
      expect(imperativeSelector).toHaveBeenCalledTimes(2);
    } finally {
      act(() => root.unmount());
      unsubscribe();
      host.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("sees a nested tab update that lands before subscription starts in imperative and React selectors", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = new MockHostClient();
    const tabs = host.getSnapshot().tabs;
    tabs.clear();
    const selection = createHostSelection(
      hostSnapshotStore(host),
      (current: HostSnapshot) => current.tabs.complete,
    );
    const container = document.createElement("div");
    const root = createRoot(container);
    function Screen() {
      const complete = useHostSelector(host, (current) => current.tabs.complete);
      useLayoutEffect(() => {
        if (!tabs.complete) {
          tabs.replaceCurrent({ tabs: [], layout: tabs.layout, complete: true });
        }
      }, []);
      return complete ? "Ready" : "Loading";
    }
    try {
      expect(selection.getSnapshot()).toBe(false);
      act(() => root.render(createElement(Screen)));
      expect(selection.getSnapshot()).toBe(true);
      expect(container.textContent).toBe("Ready");
    } finally {
      act(() => root.unmount());
      host.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("tolerates minimal stub snapshots whose tabs object omits subscribe", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const snapshot = {
      connection: "connected",
      tabs: { rows: new Map() },
    } as unknown as HostSnapshot;
    const source: HostSnapshotSource = {
      getSnapshot: () => snapshot,
      subscribe: () => () => undefined,
    };
    const container = document.createElement("div");
    const root = createRoot(container);
    function Screen() {
      return useHostSelector(source, (current) => current.connection);
    }
    try {
      act(() => root.render(createElement(Screen)));
      expect(container.textContent).toBe("connected");
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
