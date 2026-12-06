// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { usePlugin } from "./use-tabs.js";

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
