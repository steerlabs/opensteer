// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { HostClient } from "../host/client.js";
import { useFollowingWork } from "./use-following-work.js";

const live = { connection: "connected", session: "authenticated" };

it("keeps work counts while refreshing the devices after a computer sleeps", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const work = { tasks: 3, automations: 2, staying: { tasks: 1, automations: 0, folders: [] } };
  const devices = [{ deviceId: "desk", state: "ready" }];
  let status = "online";
  const refresh = Promise.withResolvers<unknown>();
  const preview = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, data: { ...work, devices } })
    .mockReturnValue(refresh.promise);
  const host = {
    getSnapshot: () => ({ ...live, machines: [{ id: "desk", status }] }),
    subscribe: () => () => undefined,
    rpc: { "mainComputer.change.preview": preview },
  } as unknown as HostClient;
  let shown: ReturnType<typeof useFollowingWork> = null;
  function Panel() {
    shown = useFollowingWork(host);
    return null;
  }
  try {
    await act(async () => root.render(createElement(Panel)));
    expect(shown).toEqual({ ...work, devices });
    status = "offline";
    await act(async () => root.render(createElement(Panel)));
    expect(preview).toHaveBeenCalledTimes(2);
    expect(shown).toEqual({ ...work, devices: undefined });
    const asleep = [{ deviceId: "desk", state: "asleep" }];
    await act(async () => refresh.resolve({ ok: true, data: { ...work, devices: asleep } }));
    expect(shown).toEqual({ ...work, devices: asleep });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("counts nothing before the Home is here, and again each time it is back", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const work = { tasks: 3, automations: 0, staying: { tasks: 0, automations: 0, folders: [] } };
  const preview = vi.fn(async () => ({ ok: true, data: { ...work, devices: [] } }));
  const listeners = new Set<() => void>();
  const machines: never[] = [];
  let snapshot = { ...live, connection: "connecting", machines };
  const host = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    rpc: { "mainComputer.change.preview": preview },
  } as unknown as HostClient;
  const connection = (state: string) =>
    act(async () => {
      snapshot = { ...snapshot, connection: state };
      for (const listener of listeners) listener();
    });
  let shown: ReturnType<typeof useFollowingWork> = null;
  function Panel() {
    shown = useFollowingWork(host);
    return null;
  }
  try {
    await act(async () => root.render(createElement(Panel)));
    expect(preview).not.toHaveBeenCalled();
    await connection("connected");
    expect(preview).toHaveBeenCalledTimes(1);
    expect(shown).toMatchObject({ tasks: 3 });
    await connection("reconnecting");
    await connection("connected");
    expect(preview).toHaveBeenCalledTimes(2);
    // Another history, on the same connection: here before the screen is drawn again.
    preview.mockResolvedValueOnce({ ok: true, data: { ...work, tasks: 5, devices: [] } });
    await act(async () => {
      for (const session of ["checking", "authenticated"]) {
        snapshot = { ...snapshot, session };
        for (const listener of listeners) listener();
      }
    });
    expect(shown).toMatchObject({ tasks: 5 });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
