// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { usePlugin, usePluginsList } from "./use-tabs.js";

it("reports a plugin read failure and retries without a Host change", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = new MockHostClient();
  const pluginId = "plg_linear";
  const rpc = host.rpc;
  const plugin = await rpc["plugins.get"]({ pluginId });
  const getPlugin = vi
    .fn<(typeof rpc)["plugins.get"]>()
    .mockResolvedValue(plugin)
    .mockRejectedValueOnce(new Error("initial read failed"));
  Object.defineProperty(host, "rpc", {
    value: new Proxy(rpc, {
      get: (target, name) => (name === "plugins.get" ? getPlugin : Reflect.get(target, name)),
    }),
  });
  let result!: ReturnType<typeof usePlugin>;
  function Reader() {
    result = usePlugin(host, pluginId);
    return null;
  }

  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Reader)));
    expect(result.plugin).toBeNull();
    expect(result.error).toMatchObject({ code: "read-failed" });

    await act(async () => result.retry());
    expect(result.plugin?.plugin.id).toBe(pluginId);
    expect(result.error).toBeNull();
    expect(getPlugin).toHaveBeenCalledTimes(2);

    getPlugin.mockRejectedValueOnce(new Error("refresh failed"));
    await act(async () => result.retry());
    expect(result.plugin?.plugin.id).toBe(pluginId);
    expect(result.error).toMatchObject({ code: "refresh-failed" });

    await act(async () => result.retry());
    expect(result.error).toBeNull();
    expect(getPlugin).toHaveBeenCalledTimes(4);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each(["plugins.get", "plugins.installed.list"] as const)(
  "asks again for a plugin and the list once a Home that was off is reached, though %s still hangs",
  async (slow) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = new MockHostClient({ latencyMs: 0 });
    const { connection } = host;
    connection.stop();
    let off = true;
    const failed = (): Promise<never> => Promise.reject(new Error("Network request failed"));
    // One fails at once; the other hangs, and fails only after the Home is back.
    let give!: () => void;
    const hung = new Promise<void>((resolve) => (give = resolve));
    for (const name of ["plugins.get", "plugins.installed.list"] as const) {
      const call = host.rpc[name] as (input: unknown) => Promise<unknown>;
      Object.defineProperty(host.rpc, name, {
        configurable: true,
        value: (input: unknown) =>
          !off ? call(input) : name === slow ? hung.then(failed) : failed(),
      });
    }
    let one!: ReturnType<typeof usePlugin>;
    let all!: ReturnType<typeof usePluginsList>;
    function Reader() {
      one = usePlugin(host, "plg_linear");
      all = usePluginsList(host);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Reader)));
      expect(one.plugin).toBeNull();
      expect(all.state.plugins).toBeNull();

      off = false;
      await act(async () => connection.start());
      await act(async () => give());
      await vi.waitFor(async () => {
        await act(async () => undefined);
        expect(one.plugin?.plugin.id).toBe("plg_linear");
        expect(all.state.plugins?.length).toBeGreaterThan(0);
      });
      expect(one.error).toBeNull();
      expect(all.state.error).toBeNull();
    } finally {
      act(() => root.unmount());
      host.dispose();
      vi.unstubAllGlobals();
    }
  },
);
